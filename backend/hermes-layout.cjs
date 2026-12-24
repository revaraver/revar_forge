'use strict'
const fs = require('node:fs')
const path = require('node:path')

// Packaged Hermes uses the file:// renderer. Local connections use bare keys.
// Matching the entire Chromium key also excludes .remote.<gateway>[.<profile>].
// The pins and recents section toggles are in-memory atoms, with no storage keys.
const keys = []
for (const [name, field] of Object.entries({
  projectOrder:'projectOrder', pinnedSessions:'pinnedSessions', workspaceNodeOpen:'workspaceNodeOpen',
  dismissedAutoProjects:'dismissedAutoProjects', sidebarShowAllSessions:'sidebarShowAllSessions',
  sessionOrder:'sessionOrder', 'sessionOrder.manual':'manual', sidebarMessagingOpen:'messagingOpen'
})) {
  for (const encoding of ['latin1', 'utf16le']) {
    const key = Buffer.concat([Buffer.from('_file://\0'), Buffer.of(encoding === 'latin1' ? 1 : 0),
      Buffer.from('hermes.desktop.' + name, encoding)])
    keys.push({key, field})
  }
}

function decode(field, bytes) {
  if (!bytes?.length || bytes[0] > 1 || (bytes[0] === 0 && bytes.length % 2 === 0)) return
  const text = bytes.toString(bytes[0] ? 'latin1' : 'utf16le', 1)
  if (field === 'manual' || field === 'sidebarShowAllSessions') {
    if (text === 'true' || text === 'false') return text === 'true'
    return
  }
  let value
  try { value = JSON.parse(text) } catch { return }
  if (field === 'workspaceNodeOpen') {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      // The same atom also holds file paths from the unrelated review pane.
      return Object.fromEntries(Object.entries(value).filter(([id, open]) =>
        typeof open === 'boolean' && !id.startsWith('review:') && id !== '__proto__'))
    }
  } else if (Array.isArray(value)) {
    return value.filter(id => typeof id === 'string' && id.length > 0)
  }
}

// Bound each log, block and Snappy output before allocating. Only read the SST
// footer, index and blocks whose key range could hold a layout preference.
const limit = 32 * 1024 * 1024
function check(valid) {
  if (!valid) throw new RangeError('Invalid LevelDB record')
}

function withFile(file, visit) {
  const fd = fs.openSync(file, 'r')
  try {
    const { size } = fs.fstatSync(fd)
    function read(offset = 0, length = size) {
      check(offset >= 0 && length <= limit && offset + length <= size)
      const bytes = Buffer.allocUnsafe(length)
      check(fs.readSync(fd, bytes, 0, length, offset) === length)
      return bytes
    }
    return visit(read, size)
  } finally { fs.closeSync(fd) }
}

class Reader {
  constructor(data) {
    this.data = data
    this.pos = 0
  }
  byte() { return this.data.readUInt8(this.pos++) }
  number() {
    let n = 0
    for (let scale = 1; scale <= 2 ** 49; scale *= 128) {
      const b = this.byte()
      n += (b & 127) * scale
      if (b < 128 && Number.isSafeInteger(n)) return n
    }
    throw new RangeError('Invalid LevelDB varint')
  }
  take(length = this.number()) {
    const start = this.pos
    this.pos += length
    check(this.pos <= this.data.length)
    return this.data.subarray(start, this.pos)
  }
}

const crcTable = Uint32Array.from({length:256}, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0x82f63b78 : 0)
  return n
})
function maskedCRC(bytes) {
  let crc = -1
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]
  crc = ~crc
  return (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0
}

// Both MANIFEST and the write-ahead log use 32 KiB physical blocks. Ignore
// torn batches, including a final FIRST/MIDDLE fragment from a live writer.
function* records(data) {
  let fragments
  for (let pos = 0; pos + 7 <= data.length;) {
    const left = 32768 - pos % 32768
    if (left < 7) { pos += left; continue }
    const end = pos + 7 + data.readUInt16LE(pos + 4)
    const type = data[pos + 6]
    if (!type && end === pos + 7) { pos += left; fragments = undefined; continue }
    check(end <= pos + left && end <= data.length)
    check(data.readUInt32LE(pos) === maskedCRC(data.subarray(pos + 6, end)))
    const body = data.subarray(pos + 7, end)
    if (type === 1) yield body
    else if (type === 2) fragments = [body]
    else {
      check(fragments && (type === 3 || type === 4))
      fragments.push(body)
      if (type === 4) {
        yield Buffer.concat(fragments)
        fragments = undefined
      }
    }
    pos = end
  }
}

// A compaction can leave obsolete files beside the live set. In particular, a
// deleted key's tombstone may already have disappeared from the new tables.
function liveFiles(dir, names) {
  const files = names.filter(name => /^\d+\.(log|ldb)$/.test(name))
  if (!names.includes('CURRENT')) return files
  const manifest = withFile(path.join(dir, 'CURRENT'), read => read().toString('latin1').trim())
  check(/^MANIFEST-\d+$/.test(manifest) && names.includes(manifest))
  const tables = new Set()
  let log, previousLog
  const data = withFile(path.join(dir, manifest), read => read())
  for (const record of records(data)) {
    const r = new Reader(record)
    while (r.pos < record.length) {
      switch (r.number()) {
        case 1: r.take(); break // comparator
        case 2: log = r.number(); break
        case 3: case 4: r.number(); break // next file, last sequence
        case 5: r.number(); r.take(); break // compaction pointer
        case 6: r.number(); tables.delete(r.number()); break
        case 7: // level, number, size, smallest and largest internal keys
          r.number(); tables.add(r.number()); r.number(); r.take(); r.take(); break
        case 9: previousLog = r.number(); break
        default: throw new RangeError('Unknown LevelDB version edit')
      }
    }
  }
  return files.filter(name => {
    const id = Number.parseInt(name, 10)
    return name.endsWith('.ldb') ? tables.has(id) : id >= log || id === previousLog
  })
}

function readLog(data, remember) {
  for (const record of records(data)) {
    const r = new Reader(record)
    const sequence = record.readBigUInt64LE(0)
    const count = record.readUInt32LE(8)
    check(sequence + BigInt(count) <= 1n << 56n)
    r.pos = 12
    const pending = []
    for (let i = 0; i < count; i++) {
      const type = r.byte()
      check(type <= 1)
      const key = r.take()
      const target = keys.find(item => item.key.equals(key))
      const value = type ? r.take() : undefined
      if (target) pending.push({field:target.field, sequence:sequence + BigInt(i), value})
    }
    check(r.pos === record.length)
    for (const entry of pending) remember(entry)
  }
}

function unsnappy(bytes) {
  const r = new Reader(bytes)
  const length = r.number()
  check(length <= limit)
  const result = Buffer.allocUnsafe(length)
  let pos = 0
  while (r.pos < bytes.length) {
    const tag = r.byte()
    const kind = tag & 3
    const code = tag >>> 2
    if (kind === 0) {
      const n = 1 + (code < 60 ? code : r.take(code - 59).readUIntLE(0, code - 59))
      check(pos + n <= length)
      r.take(n).copy(result, pos)
      pos += n
    } else {
      const n = kind === 1 ? 4 + (code & 7) : 1 + code
      const distance = kind === 1 ? ((tag & 224) << 3) + r.byte() :
        kind === 2 ? r.take(2).readUInt16LE() : r.take(4).readUInt32LE()
      check(distance > 0 && distance <= pos && pos + n <= length)
      // Snappy allows the source and destination to overlap.
      for (let i = 0; i < n; i++, pos++) result[pos] = result[pos - distance]
    }
  }
  check(pos === length)
  return result
}

function* entries(block) {
  const restarts = block.readUInt32LE(block.length - 4)
  const end = block.length - 4 * (restarts + 1)
  check(restarts && end >= 0 && block.readUInt32LE(end) === 0)
  const r = new Reader(block.subarray(0, end))
  let key = Buffer.alloc(0)
  while (r.pos < end) {
    const shared = r.number(), extra = r.number(), length = r.number()
    check(shared <= key.length && shared + extra >= 8 && shared + extra <= 65536)
    const suffix = r.take(extra)
    key = shared ? Buffer.concat([key.subarray(0, shared), suffix]) : suffix
    yield {key, value:r.take(length)}
  }
}

function readTable(read, size, remember) {
  const footer = read(size - 48, 48)
  check(footer.readBigUInt64LE(40) === 0xdb4775248b80fb57n)
  function block(handle) {
    const offset = handle.number(), length = handle.number()
    check(offset + length + 5 <= size - 48)
    const bytes = read(offset, length + 5)
    check(bytes.readUInt32LE(length + 1) === maskedCRC(bytes.subarray(0, length + 1)))
    const payload = bytes.subarray(0, length)
    check(bytes[length] <= 1)
    return bytes[length] ? unsnappy(payload) : payload
  }
  const handles = new Reader(footer.subarray(0, 40))
  handles.number(); handles.number() // skip metaindex handle
  let lower
  for (const index of entries(block(handles))) {
    const upper = index.key.subarray(0, -8)
    const wanted = keys.some(({key}) => (!lower || key.compare(lower) >= 0) && key.compare(upper) <= 0)
    lower = upper
    if (!wanted) continue
    for (const {key, value} of entries(block(new Reader(index.value)))) {
      const userKey = key.subarray(0, -8)
      const target = keys.find(item => item.key.equals(userKey))
      if (!target) continue
      const type = key[key.length - 8]
      check(type <= 1)
      const sequence = key.readBigUInt64LE(key.length - 8) >> 8n
      remember({field:target.field, sequence, value:type ? value : undefined})
    }
  }
}

function readHermesLayout(env = process.env) {
  const latest = new Map()
  function remember(entry) {
    const old = latest.get(entry.field)
    if (!old || entry.sequence > old.sequence) latest.set(entry.field, entry)
  }
  try {
    if (!env.HERMES_DESKTOP_USER_DATA_DIR && !env.APPDATA) return {}
    const root = env.HERMES_DESKTOP_USER_DATA_DIR ? path.resolve(env.HERMES_DESKTOP_USER_DATA_DIR) :
      path.join(env.APPDATA, 'Hermes') + (env.HERMES_DATA_DIR_SUFFIX || '')
    const dir = path.join(root, 'Local Storage', 'leveldb')
    const names = fs.readdirSync(dir, {withFileTypes:true}).filter(entry => entry.isFile()).map(entry => entry.name)
    for (const name of liveFiles(dir, names)) {
      try {
        withFile(path.join(dir, name), (read, size) => {
          if (name.endsWith('.log')) readLog(read(), remember)
          else readTable(read, size, remember)
        })
      } catch { /* A live database can rotate files or end mid-record. */ }
    }
  } catch { return {} }
  const layout = {}
  for (const {field, value} of latest.values()) {
    const decoded = decode(field, value)
    if (decoded !== undefined) layout[field] = decoded
  }
  return layout
}

module.exports = {readHermesLayout}
