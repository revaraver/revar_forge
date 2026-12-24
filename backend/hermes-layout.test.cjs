'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { readHermesLayout } = require('./hermes-layout.cjs')

function fixture(t) {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-hermes-layout-'))
  t.after(() => fs.rmSync(appData, {recursive:true, force:true, maxRetries:4}))
  const env = {APPDATA:appData, HERMES_DATA_DIR_SUFFIX:'-test'}
  const root = path.join(appData, 'Hermes-test')
  const dir = path.join(root, 'Local Storage', 'leveldb')
  fs.mkdirSync(dir, {recursive:true})
  function put(name, bytes) { fs.writeFileSync(path.join(dir, name), bytes) }
  return {env, root, dir, put}
}

function u32(n) {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}
function u64(n) {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}
function varint(n) {
  const bytes = []
  while (n >= 128) { bytes.push(128 | (n & 127)); n >>>= 7 }
  return Buffer.from([...bytes, n])
}
const sized = b => Buffer.concat([varint(b.length), b])
const text = (value, wide = false) => Buffer.concat([Buffer.of(wide ? 0 : 1),
  Buffer.from(value, wide ? 'utf16le' : 'latin1')])
const key = (name, origin = 'file://', wide = false) => Buffer.concat([Buffer.from('_' + origin + '\0'),
  text('hermes.desktop.' + name, wide)])
const json = (value, wide) => text(JSON.stringify(value), wide)

function crc(bytes) {
  let n = 0xffffffff
  for (const byte of bytes) {
    n ^= byte
    for (let i = 0; i < 8; i++) n = n & 1 ? (n >>> 1) ^ 0x82f63b78 : n >>> 1
  }
  return u32((((~n << 17) | (~n >>> 15)) + 0xa282ead8) >>> 0)
}
function fragment(bytes, type = 1) {
  const data = Buffer.concat([Buffer.of(type), bytes])
  return Buffer.concat([crc(data), Buffer.of(bytes.length, bytes.length >> 8), data])
}
function batch(seq, rows) {
  return Buffer.concat([u64(seq), u32(rows.length), ...rows.flatMap(([k, v]) =>
    v ? [Buffer.of(1), sized(k), sized(v)] : [Buffer.of(0), sized(k)])])
}

test('only bare local Hermes sidebar preferences survive origin, scope and value filtering', t => {
  const {env, root, dir, put} = fixture(t)
  const bytes = fragment(batch(1, [
    [key('projectOrder'), json(['projet-à', null, 3, '', 'project-b'])],
    [key('pinnedSessions'), json(['local'])],
    [key('workspaceNodeOpen'), json({'目录':false, group:true, invalid:1, 'review:PRIVATE':true}, true)],
    [key('dismissedAutoProjects'), json(['D:/gone'])],
    [key('sidebarShowAllSessions'), json(true)],
    [key('sessionOrder', 'file://', true), json(['two','one'])],
    [key('sessionOrder.manual'), json(false)],
    [key('sidebarMessagingOpen'), json(['telegram', 'discord'])],
    [key('pinnedSessions.remote.gateway'), json(['PRIVATE'])],
    [key('sessionOrder.remote.gateway.default'), json(['PRIVATE'])],
    [key('sessionOrder.manual.remote.gateway.default'), json(true)],
    [key('projectOrder', 'https://example.test'), json(['PRIVATE'])],
    [key('sidebarPinsOpen'), json(false)], [key('sidebarRecentsOpen'), json(false)],
    [key('other'), json(['PRIVATE'])]
  ]))
  put('000001.log', bytes)
  const expected = {projectOrder:['projet-à','project-b'], pinnedSessions:['local'],
    workspaceNodeOpen:{'目录':false, group:true}, dismissedAutoProjects:['D:/gone'],
    sidebarShowAllSessions:true, sessionOrder:['two','one'], manual:false, messagingOpen:['telegram','discord']}
  assert.deepEqual(readHermesLayout(env), expected)
  assert.deepEqual(readHermesLayout({HERMES_DESKTOP_USER_DATA_DIR:root, HERMES_DATA_DIR_SUFFIX:'-unused'}), expected)
  assert.deepEqual(readHermesLayout({...env, HERMES_DESKTOP_USER_DATA_DIR:path.join(root, 'missing')}), {})
  assert.deepEqual(readHermesLayout({}), {})
  assert.deepEqual(fs.readdirSync(dir), ['000001.log'])
  assert.deepEqual(fs.readFileSync(path.join(dir, '000001.log')), bytes)
})

test('a fragmented write batch applies atomically and torn or corrupt updates do not leak', t => {
  const {env, put} = fixture(t)
  const long = batch(8, [[key('sessionOrder.manual'), json(true)], [key('other'), text('x'.repeat(70000))],
    [key('pinnedSessions'), json(['new'])]])
  const chunk = 32768 - 7
  const torn = fragment(batch(13, [[key('pinnedSessions')]]), 2)
  put('000002.log', Buffer.concat([fragment(long.subarray(0, chunk), 2),
    fragment(long.subarray(chunk, 2 * chunk), 3), fragment(long.subarray(2 * chunk), 4), torn]))
  const bad = fragment(batch(15, [[key('sessionOrder.manual'), json(false)]]))
  bad[0] ^= 1
  put('000003.log', bad)
  put('000004.log', fragment(batch(17, [[key('pinnedSessions')], [key('projectOrder'), json(['lost'])]]).subarray(0, -1)))
  put('000005.log', fragment(batch(21, [[key('sessionOrder.manual')]])).subarray(0, -1))
  assert.deepEqual(readHermesLayout(env), {manual:true, pinnedSessions:['new']})
})

// LevelDB prefix-compressed data and index blocks, with restart at entry zero.
function block(entries) {
  let previous = Buffer.alloc(0)
  const rows = entries.flatMap(([k, v]) => {
    let shared = 0
    while (shared < previous.length && previous[shared] === k[shared]) shared++
    previous = k
    return [varint(shared), varint(k.length - shared), varint(v.length), k.subarray(shared), v]
  })
  return Buffer.concat([...rows, u32(0), u32(1)])
}
function literal(bytes) {
  const n = bytes.length - 1
  return Buffer.concat([n < 60 ? Buffer.of(n << 2) : Buffer.of(240, n), bytes])
}
function sstBlock(payload, packed) {
  const bytes = Buffer.concat([payload, Buffer.of(packed ? 1 : 0)])
  return Buffer.concat([bytes, crc(bytes)])
}
function table(rows, pack) {
  const data = rows.map(([name, seq, value]) => [Buffer.concat([key(name), u64((BigInt(seq) << 8n) + (value ? 1n : 0n))]),
    value || Buffer.alloc(0)])
  const raw = block(data)
  const content = sstBlock(pack ? pack(raw) : raw, !!pack)
  const meta = sstBlock(block([]), false)
  const index = block([[data.at(-1)[0], Buffer.concat([varint(0), varint(content.length - 5)])]])
  const indexBlock = sstBlock(Buffer.concat([varint(index.length), literal(index)]), true)
  const footer = Buffer.alloc(40)
  Buffer.concat([varint(content.length), varint(meta.length - 5), varint(content.length + meta.length),
    varint(indexBlock.length - 5)]).copy(footer)
  return Buffer.concat([content, meta, indexBlock, footer, u64(0xdb4775248b80fb57n)])
}

test('SST and WAL use 56-bit sequence order, tombstones and overlapping Snappy copies', t => {
  const {env, put} = fixture(t)
  const n = 2n ** 54n
  const repeated = 'x'.repeat(21)
  put('000005.ldb', table([
    ['pinnedSessions', n + 4n], ['pinnedSessions', n + 2n, json(['old'])],
    ['projectOrder', n + 3n, json([repeated])], ['sessionOrder', n + 2n, json(['old'])]
  ], raw => {
    const start = raw.indexOf(repeated) + 1
    return Buffer.concat([varint(raw.length), literal(raw.subarray(0, start)),
      Buffer.of(1, 1, 26, 1, 0, 35, 1, 0, 0, 0), literal(raw.subarray(start + 20))])
  }))
  put('000006.ldb', table([['projectOrder', n + 2n, json(['stale'])], ['sessionOrder.manual', n, json(true)]]))
  put('000007.log', fragment(batch(n + 2n, [[key('pinnedSessions'), json(['stale'])], [key('sessionOrder')],
    [key('sidebarShowAllSessions'), json(false)], [key('sidebarShowAllSessions'), json(true)]])))
  assert.deepEqual(readHermesLayout(env), {projectOrder:[repeated], manual:true, sidebarShowAllSessions:true})
})

test('version edits hide compacted files and obsolete logs even when a tombstone is gone', t => {
  const {env, put} = fixture(t)
  put('CURRENT', 'MANIFEST-000001\n')
  put('MANIFEST-000001', Buffer.concat([
    fragment(Buffer.of(2, 6, 9, 4, 7, 0, 2, 10, 0, 0)),
    fragment(Buffer.of(6, 0, 2, 7, 0, 3, 10, 0, 0))
  ]))
  put('000002.ldb', table([['pinnedSessions', 3, json(['obsolete'])]]))
  put('000003.ldb', table([['projectOrder', 5, json(['active'])]]))
  put('000004.log', fragment(batch(6, [[key('sessionOrder.manual'), json(true)]])))
  put('000005.log', fragment(batch(8, [[key('sessionOrder'), json(['obsolete'])]])))
  put('000006.log', fragment(batch(11, [[key('sidebarShowAllSessions'), json(true)]])))
  assert.deepEqual(readHermesLayout(env), {projectOrder:['active'], manual:true, sidebarShowAllSessions:true})
})

test('bad checksums, compression, typed values and malformed files degrade independently', t => {
  const {env, put} = fixture(t)
  const rows = [['projectOrder', 42, json(['bad'])]]
  const bad = table(rows)
  bad[5] ^= 1
  put('000001.ldb', bad)
  put('000002.ldb', table(rows, () => Buffer.of(8, 1, 0)))
  put('000003.ldb', table(rows, () => varint(0x7fffffff)))
  put('000004.ldb', 'incomplete')
  put('000005.log', fragment(batch(43, [[key('pinnedSessions'), json(['stale'])],
    [key('pinnedSessions'), text('[')], [key('workspaceNodeOpen'), json([])],
    [key('sessionOrder'), Buffer.of(2, 91, 93)], [key('sidebarShowAllSessions'), text('"true"')],
    [key('sessionOrder.manual'), json(false)]])))
  assert.deepEqual(readHermesLayout(env), {manual:false})
})
