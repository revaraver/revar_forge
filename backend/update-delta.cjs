'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { promisify, TextDecoder } = require('node:util')
const zlib = require('node:zlib')
const deflate = promisify(zlib.deflate)
const inflate = promisify(zlib.inflate)

// RFDELTA1 (little endian): magic, u32 record count, then records in tree order.
// Each record: u16 name bytes, u8 hasSource, u32 target size, UTF-8 path,
// optional source SHA-256, one u16 packed length per target block, then payloads.
// A zero length copies bytes at the same offset. Other blocks are independent
// zlib streams with the corresponding old bytes as dictionary, also useful for
// small insertions in binaries. Even replaced and removed sources are verified.
const MAGIC = Buffer.from('RFDELTA1')
const HEADER = MAGIC.length + 4, RECORD = 7
const DIRECTORY = 0xfffffffe, REMOVED = 0xffffffff
const BLOCK = 16 * 1024, WINDOW = 1024 * 1024
const MAX_FILE = 1024 ** 3, MAX_TREE = 2 * MAX_FILE, MAX_ENTRIES = 20000
const MAX_PATH = 512
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function validPart(name) {
  return name.length > 0 && name.length <= 255 && name.isWellFormed() &&
    !/[\\/:*?"<>|~\x00-\x1f]|^ |[ .]$|\.asar$/i.test(name) &&
    !/^(?:con|conin\$|conout\$|clock\$|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name)
}

// Every parent must have been declared explicitly, with the exact same case.
function treeValidator() {
  const paths = new Map()
  let total = 0
  return (name, size) => {
    if (name.length > MAX_PATH || !name.split('/').every(validPart)) throw Error('增量包路径不合法')
    const key = name.normalize('NFC').toUpperCase()
    const slash = name.lastIndexOf('/')
    if (paths.has(key) || (slash >= 0 && paths.get(key.slice(0, key.lastIndexOf('/'))) !== name.slice(0, slash))) {
      throw Error('增量包路径重复、冲突或缺少父目录')
    }
    if (size !== DIRECTORY) total += size
    if (paths.size >= MAX_ENTRIES || total > MAX_TREE) {
      throw Error('增量包文件数量或大小超限')
    }
    paths.set(key, size === DIRECTORY ? name : null)
  }
}

async function directory(dir) {
  if (!(await fs.lstat(dir)).isDirectory() || path.relative(dir, await fs.realpath(dir))) {
    throw Error('更新目录不能包含链接或联接')
  }
}

async function outside(file, ...trees) {
  if (!validPart(path.basename(file))) throw Error('增量更新输出路径不合法')
  await directory(path.dirname(file))
  for (const tree of trees) {
    const rel = path.relative(tree, file)
    if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) throw Error('不能写入现有安装目录')
  }
}

function regular(stat, limit = MAX_TREE) {
  if (!stat.isFile() || stat.nlink !== 1n) throw Error('增量更新不允许链接或特殊文件')
  if (stat.size > limit) throw Error('增量更新文件大小超限')
  return Number(stat.size)
}

async function inventory(root, signal, managedRoots) {
  await directory(root)
  if (managedRoots !== undefined && !Array.isArray(managedRoots)) throw Error('受管路径清单不合法')
  const entries = new Map(), add = treeValidator()
  async function walk(dir, prefix, roots) {
    // A packaged baseline supplies the entire top level. Never enumerate user entries.
    const names = roots ?? await fs.readdir(dir)
    if (names.length + entries.size > MAX_ENTRIES) throw Error('增量更新文件过多')
    if (!roots) names.sort()
    for (const part of names) {
      signal?.throwIfAborted()
      if (roots && (typeof part !== 'string' || !validPart(part))) throw Error('受管路径不合法')
      const file = path.join(dir, part), name = prefix + part
      const stat = await fs.lstat(file, { bigint: true })
      const size = stat.isDirectory() ? DIRECTORY : regular(stat, MAX_FILE)
      add(name, size)
      entries.set(name, { file, stat, size })
      if (size === DIRECTORY) await walk(file, name + '/')
    }
  }
  await walk(root, '', managedRoots)
  return entries
}

async function unchanged(handle, expected) {
  const stat = await handle.stat({ bigint: true })
  regular(stat)
  if (stat.ino !== expected.ino || stat.dev !== expected.dev || stat.size !== expected.size ||
      stat.ctimeNs !== expected.ctimeNs || stat.mtimeNs !== expected.mtimeNs) throw Error('增量更新输入文件已变化')
}

async function withInput(entry, use) {
  if (!entry) return use(null)
  const handle = await fs.open(entry.file, 'r')
  try {
    await unchanged(handle, entry.stat)
    const result = await use(handle)
    await unchanged(handle, entry.stat)
    return result
  } finally { await handle.close() }
}

async function read(handle, buffer, position) {
  for (let offset = 0; offset < buffer.length;) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset)
    if (!bytesRead) throw Error('增量更新输入意外结束')
    offset += bytesRead
  }
  return buffer
}

async function write(handle, buffer, position) {
  if (position + buffer.length > MAX_TREE) throw Error('增量包大小超限')
  for (let offset = 0; offset < buffer.length;) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, position + offset)
    if (!bytesWritten) throw Error('增量更新写入失败')
    offset += bytesWritten
  }
}

const fileSize = size => size === DIRECTORY || size === REMOVED ? 0 : size
const recordSize = (bytes, source, size) => RECORD + bytes + (source ? 32 : 0) + 2 * Math.ceil(fileSize(size) / BLOCK)

// Only these two windows and a compressed block are needed regardless of file size.
// Source reads also cover truncated tails, deleted files and replaced blocks.
async function transfer(source, size, work, processWindow) {
  const oldSize = source?.size ?? 0
  const hash = source && createHash('sha256')
  await withInput(source, async handle => {
    for (let pos = 0; pos < Math.max(oldSize, size); pos += WINDOW) {
      work.signal?.throwIfAborted()
      const before = work.before.subarray(0, Math.max(0, oldSize - pos))
      if (before.length) hash.update(await read(handle, before, pos))
      if (pos < size) await processWindow(before, work.after.subarray(0, size - pos), pos)
    }
  })
  return hash?.digest()
}

async function encode(delta, work, name, source, target) {
  const size = target?.size ?? REMOVED
  const bytes = Buffer.byteLength(name)
  const record = Buffer.alloc(recordSize(bytes, source, size))
  record.writeUInt16LE(bytes)
  record[2] = source ? 1 : 0
  record.writeUInt32LE(size, 3)
  record.write(name, RECORD)
  const start = work.pos
  work.pos += record.length
  let lengthAt = RECORD + bytes + (source ? 32 : 0)
  const digest = await withInput(fileSize(size) ? target : null, input =>
    transfer(source, fileSize(size), work, async (before, after, pos) => {
      await read(input, after, pos)
      for (let i = 0; i < after.length; i += BLOCK, lengthAt += 2) {
        const block = after.subarray(i, i + BLOCK)
        const old = before.subarray(i, i + BLOCK)
        if (old.subarray(0, block.length).equals(block)) continue
        const packed = await deflate(block, old.length ? { dictionary: old } : {})
        record.writeUInt16LE(packed.length, lengthAt)
        await write(delta, packed, work.pos)
        work.pos += packed.length
      }
    }))
  if (source) digest.copy(record, RECORD + bytes)
  await write(delta, record, start)
}

async function createDelta({ base, target, dest }) {
  base = path.resolve(base)
  target = path.resolve(target)
  dest = path.resolve(dest)
  await outside(dest, base, target)
  const previous = await inventory(base), next = await inventory(target)
  for (const [name, entry] of previous) if (entry.size === DIRECTORY) previous.delete(name)
  for (const name of previous.keys()) if (!next.has(name)) next.set(name, null)
  const delta = await fs.open(dest, 'wx')
  try {
    try {
      const header = Buffer.alloc(HEADER)
      MAGIC.copy(header)
      header.writeUInt32LE(next.size, MAGIC.length)
      await write(delta, header, 0)
      const work = { pos: HEADER, before: Buffer.allocUnsafe(WINDOW), after: Buffer.allocUnsafe(WINDOW) }
      for (const [name, entry] of next) await encode(delta, work, name, previous.get(name), entry)
    } finally { await delta.close() }
  } catch (error) {
    await fs.unlink(dest)
    throw error
  }
}

async function decode(delta, work, record, source, output, size) {
  const hashAt = RECORD + record.readUInt16LE()
  let lengthAt = hashAt + (source ? 32 : 0)
  const handle = output && await fs.open(output, 'wx')
  try {
    const digest = await transfer(source, fileSize(size), work, async (before, after, pos) => {
      for (let i = 0; i < after.length; i += BLOCK, lengthAt += 2) {
        const length = record.readUInt16LE(lengthAt)
        const block = after.subarray(i, i + BLOCK)
        const old = before.subarray(i, i + BLOCK)
        if (!length) {
          if (old.length < block.length) throw Error('增量包复制范围越界')
          old.copy(block)
          continue
        }
        work.signal?.throwIfAborted()
        if (length > block.length + 64 || work.pos + length > work.end) throw Error('增量包数据范围越界')
        const packed = await read(delta, work.packed.subarray(0, length), work.pos)
        work.pos += length
        const options = { info: true, maxOutputLength: block.length }
        if (old.length) options.dictionary = old
        const { buffer, engine } = await inflate(packed, options)
        if (buffer.length !== block.length || engine.bytesWritten !== length) throw Error('增量包解压长度不符')
        buffer.copy(block)
      }
      await write(handle, after, pos)
    })
    if (source && !digest.equals(record.subarray(hashAt, hashAt + 32))) throw Error('原安装文件校验失败')
    if (handle && regular(await handle.stat({ bigint: true })) !== size) throw Error('增量更新输出文件已变化')
  } finally { await handle?.close() }
}

async function restore(delta, work, previous, root) {
  const add = treeValidator(), seen = new Set()
  const header = await read(delta, Buffer.allocUnsafe(HEADER), 0)
  const count = header.readUInt32LE(MAGIC.length)
  if (!header.subarray(0, MAGIC.length).equals(MAGIC) || count > 2 * MAX_ENTRIES) throw Error('增量包头无效')
  const prefix = Buffer.allocUnsafe(RECORD)
  for (let index = 0; index < count; index++) {
    work.signal?.throwIfAborted()
    await read(delta, prefix, work.pos)
    const bytes = prefix.readUInt16LE(), hasSource = prefix[2], size = prefix.readUInt32LE(3)
    if (!bytes || bytes > MAX_PATH * 3 || hasSource > 1 || fileSize(size) > MAX_FILE || (size === REMOVED && !hasSource)) {
      throw Error('增量包记录无效')
    }
    const length = recordSize(bytes, hasSource, size)
    if (work.pos + length > work.end) throw Error('增量包记录越界')
    const record = Buffer.allocUnsafe(length)
    prefix.copy(record)
    await read(delta, record.subarray(RECORD), work.pos + RECORD)
    work.pos += length
    const name = utf8.decode(record.subarray(RECORD, RECORD + bytes))
    if (seen.has(name)) throw Error('增量包记录重复')
    seen.add(name)
    const source = hasSource && previous.get(name)
    if (hasSource && (!source || source.size === DIRECTORY)) throw Error('原安装文件缺失')
    // Only the validated inventory supplies source paths, including deletions.
    let output = null
    if (size !== REMOVED) {
      add(name, size)
      const file = path.join(root, name)
      await directory(path.dirname(file))
      if (size === DIRECTORY) await fs.mkdir(file)
      else output = file
    }
    await decode(delta, work, record, source || null, output, size)
  }
  if (work.pos !== work.end) throw Error('增量包包含多余数据')
  work.signal?.throwIfAborted()
}

async function applyDelta({ base, dest, root, signal, managedRoots }) {
  signal?.throwIfAborted()
  base = path.resolve(base)
  dest = path.resolve(dest)
  root = path.resolve(root)
  await outside(root, base)
  if (!validPart(path.basename(dest))) throw Error('增量包文件名不合法')
  await directory(path.dirname(dest))
  const stat = await fs.lstat(dest, { bigint: true })
  const end = regular(stat)
  if (end < HEADER) throw Error('增量包大小无效')
  const previous = await inventory(base, signal, managedRoots)
  signal?.throwIfAborted()
  await fs.mkdir(root, { mode: 0o700 })
  try {
    const work = { pos: HEADER, end, signal, before: Buffer.allocUnsafe(WINDOW), after: Buffer.allocUnsafe(WINDOW),
      packed: Buffer.allocUnsafe(BLOCK + 64) }
    await withInput({ file: dest, stat }, delta => restore(delta, work, previous, root))
    signal?.throwIfAborted()
  } catch (error) {
    await fs.rm(root, { recursive: true, force: true })
    throw error
  }
}

// The Nightly runtime inventory follows the same Windows path, file and size rules.
module.exports = { createDelta, applyDelta, inventory, directory, outside, regular, withInput, treeValidator, DIRECTORY }
