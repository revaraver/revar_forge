'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createHash } = require('node:crypto')
const { deflateSync } = require('node:zlib')
const { createDelta, applyDelta } = require('./update-delta.cjs')

function fixture(t) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "Forge's 增量 [1] "))
  t.after(() => fs.promises.rm(work, { recursive: true, force: true, maxRetries: 3 }))
  const base = path.join(work, '旧版本'), target = path.join(work, '新版本')
  fs.mkdirSync(base)
  fs.mkdirSync(target)
  return { work, base, target, dest: path.join(work, '更新 1.delta'), root: path.join(work, '还原 1') }
}

function put(dir, name, bytes) {
  const file = path.join(dir, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, bytes)
  return file
}

function tree(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).map(entry => {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) return [entry.name, tree(file)]
    assert.ok(entry.isFile())
    assert.equal(fs.lstatSync(file).nlink, 1)
    return [entry.name, fs.readFileSync(file)]
  }).sort(([a], [b]) => a < b ? -1 : 1)
}

test('增删改、空文件、目录互换和大小写改名往返，忽略本地额外文件', async t => {
  const args = fixture(t), { base, target, root } = args
  for (const dir of [base, target]) {
    put(dir, '.forge-standalone', 'same')
    put(dir, '中文 路径/不变.txt', '原始数据')
  }
  put(base, '过期/待删除', 'unused')
  put(base, '改为目录', 'old')
  put(base, '改为文件/旧文件', '')
  put(base, 'README', '文档')
  put(base, '清空', 'not empty')
  put(base, '填充', '')
  put(base, '缩短', '123456')
  put(target, '改为目录/新增', 'new')
  put(target, '改为文件', 'file')
  put(target, 'Readme', '文档')
  put(target, '清空', '')
  put(target, '填充', '新内容')
  put(target, '缩短', '123')
  fs.mkdirSync(path.join(target, '空目录'))
  await createDelta(args)
  put(base, '用户额外文件', 'local only')
  const original = tree(base)
  await applyDelta(args)
  assert.deepEqual(tree(root), tree(target))
  put(root, '.forge-standalone', 'staged edit')
  assert.deepEqual(tree(base), original)
})

test('仅清点旧包列出的顶层项，跳过用户硬链接、额外目录及其内部联接', async t => {
  const args = fixture(t), { base, target, root, work } = args
  const managedRoots = Object.freeze(['runtime', 'app.exe'])
  put(base, 'runtime/lock.json', JSON.stringify({ managedRoots }))
  put(base, 'app.exe', 'old')
  put(target, 'app.exe', 'new')
  put(target, '新增/文件', 'new')
  await createDelta(args)

  const userFile = put(base, 'data/用户文件', 'keep')
  fs.linkSync(userFile, path.join(base, '副本'))
  fs.symlinkSync(work, path.join(base, 'data', 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(applyDelta(args), /链接/)
  await applyDelta({ ...args, managedRoots })
  assert.deepEqual(tree(root), tree(target))
  assert.equal(fs.readFileSync(userFile, 'utf8'), 'keep')
})

test('清单外的文件不能作为差分来源，清单内仍检查链接和原文件摘要', async t => {
  const args = fixture(t), { base, target, root, work } = args
  const file = put(base, 'runtime/app', 'old')
  put(target, 'runtime/app', 'old')
  await createDelta(args)
  await assert.rejects(applyDelta({ ...args, managedRoots: [] }), /缺失/)
  const managedRoots = ['runtime']
  const link = path.join(work, 'linked')
  fs.linkSync(file, link)
  await assert.rejects(applyDelta({ ...args, managedRoots }), /链接/)
  fs.unlinkSync(link)
  fs.writeFileSync(file, 'bad')
  await assert.rejects(applyDelta({ ...args, managedRoots }), /校验/)
  assert.equal(fs.existsSync(root), false)
})

test('受管清单只能包含合法的顶层名，拒绝穿越和嵌套路径', async t => {
  const args = fixture(t), { base, root } = args
  put(base, 'runtime/app', 'old')
  await createDelta(args)
  for (const managedRoots of ['runtime', [null], ['..'], ['../outside'], ['runtime/app'], ['runtime\\app'], ['NUL']]) {
    await assert.rejects(applyDelta({ ...args, managedRoots }), /路径/)
    assert.equal(fs.existsSync(root), false)
  }
})

test('大文件跨窗口复制，二进制插入与版本改动仍能复用旧块并压缩新增内容', async t => {
  const args = fixture(t), { base, target, root, dest } = args
  const window = 1024 * 1024
  const binary = createHash('shake256', { outputLength: 2 * window + 17 }).update('fixture').digest()
  for (const dir of [base, target]) {
    put(dir, 'runtime/omp/fomp.exe', binary.subarray(0, window))
    put(dir, 'runtime/node/node.exe', binary.subarray(window))
  }
  put(base, 'revar_forge.exe', binary)
  const changed = Buffer.concat([binary.subarray(0, window - 1), Buffer.from('0.3.2'), binary.subarray(window - 1)])
  changed[0] ^= 255
  changed[changed.length - 1] ^= 255
  put(target, 'revar_forge.exe', changed)
  put(target, 'dist-v2/assets/new.js', 'const text="新增内容"\n'.repeat(12000))
  await createDelta(args)
  assert.ok(fs.statSync(dest).size < 128 * 1024)
  await applyDelta(args)
  assert.deepEqual(tree(root), tree(target))
})

test('原文件缺失、复制越界、同长度损坏及被截尾或删除的旧内容损坏均中止并清理', async t => {
  const args = fixture(t), { base, target, root } = args
  const old = put(base, 'main', 'abcdef'), removed = put(base, 'remove', 'old')
  put(target, 'main', 'abc')
  await createDelta(args)
  for (const [data, pattern] of [['xbcdef', /校验/], ['abcdeg', /校验/], ['ab', /越界/], [null, /缺失/]]) {
    if (data === null) fs.unlinkSync(old)
    else fs.writeFileSync(old, data)
    await assert.rejects(applyDelta(args), pattern)
    assert.equal(fs.existsSync(root), false)
  }
  fs.writeFileSync(old, 'abcdef')
  fs.writeFileSync(removed, 'bad')
  await assert.rejects(applyDelta(args), /校验/)
  assert.equal(fs.existsSync(root), false)
})

test('输出排他创建，禁止写进原树或覆盖已有文件，支持取消', async t => {
  const args = fixture(t), { base, target, dest, root } = args
  put(target, 'new', 'new')
  for (const dir of [base, target]) {
    await assert.rejects(createDelta({ ...args, dest: path.join(dir, 'unsafe') }), /安装目录/)
    assert.equal(fs.existsSync(path.join(dir, 'unsafe')), false)
  }
  await createDelta(args)
  await assert.rejects(createDelta(args), { code: 'EEXIST' })
  await assert.rejects(applyDelta({ ...args, root: path.join(base, 'nested') }), /安装目录/)
  const controller = new AbortController()
  const applying = applyDelta({ ...args, signal: controller.signal })
  controller.abort()
  await assert.rejects(applying, { name: 'AbortError' })
  assert.equal(fs.existsSync(root), false)
  put(root, 'existing', 'keep')
  await assert.rejects(applyDelta(args), { code: 'EEXIST' })
  assert.equal(fs.readFileSync(path.join(root, 'existing'), 'utf8'), 'keep')
  assert.ok(fs.statSync(dest).isFile())
})

test('拒绝基线文件、发布输入、差分文件的硬链接', async t => {
  const args = fixture(t), { base, target, work, dest, root } = args
  const old = put(base, 'app', 'same'), next = put(target, 'app', 'same')
  const link = path.join(work, 'linked')
  for (const file of [old, next]) {
    fs.linkSync(file, link)
    await assert.rejects(createDelta(args), /链接/)
    assert.equal(fs.existsSync(dest), false)
    fs.unlinkSync(link)
  }
  await createDelta(args)
  for (const file of [old, dest]) {
    fs.linkSync(file, link)
    await assert.rejects(applyDelta(args), /链接/)
    assert.equal(fs.existsSync(root), false)
    fs.unlinkSync(link)
  }
})

test('拒绝树中链接及临时目录联接，不改动链接目标', async t => {
  const args = fixture(t), { base, target, root, work } = args
  const outside = path.join(work, '外部')
  put(outside, 'private', 'untouched')
  const original = tree(outside)
  const link = file => fs.symlinkSync(outside, file, process.platform === 'win32' ? 'junction' : 'dir')
  const targetLink = path.join(target, 'link')
  link(targetLink)
  await assert.rejects(createDelta(args), /链接/)
  fs.unlinkSync(targetLink)
  put(base, 'app', 'data')
  put(target, 'app', 'data')
  await createDelta(args)
  const sourceLink = path.join(base, 'link')
  link(sourceLink)
  await assert.rejects(applyDelta(args), /链接/)
  fs.unlinkSync(sourceLink)
  link(root)
  await assert.rejects(applyDelta(args), { code: 'EEXIST' })
  await assert.rejects(applyDelta({ ...args, root: path.join(root, 'nested') }), /链接/)
  assert.deepEqual(tree(outside), original)
})

// Independent RFDELTA1 fixtures cover names and malformed blocks impossible to
// create using the publishing API (especially on Windows).
function archive(...records) {
  const header = Buffer.alloc(12)
  header.write('RFDELTA1')
  header.writeUInt32LE(records.length, 8)
  return Buffer.concat([header, ...records])
}
function record(name, size = 0, payload, source) {
  name = Buffer.from(name)
  const head = Buffer.alloc(7)
  head.writeUInt16LE(name.length)
  head[2] = source === undefined ? 0 : 1
  head.writeUInt32LE(size, 3)
  const parts = [head, name]
  if (source !== undefined) parts.push(createHash('sha256').update(source).digest())
  if (payload) {
    const length = Buffer.alloc(2)
    length.writeUInt16LE(payload.length)
    parts.push(length, payload)
  }
  return Buffer.concat(parts)
}

test('读取独立编码的差分，支持复制指令、压缩字面量及显式目录', async t => {
  const args = fixture(t), { base, dest, root } = args
  put(base, 'app', 'old')
  fs.writeFileSync(dest, archive(record('app', 3, Buffer.alloc(0), 'old'), record('新增', 0xfffffffe),
    record('新增/文件', 3, deflateSync('abc'))))
  await applyDelta(args)
  assert.equal(fs.readFileSync(path.join(root, 'app'), 'utf8'), 'old')
  assert.equal(fs.readFileSync(path.join(root, '新增/文件'), 'utf8'), 'abc')
})

test('拒绝穿越、盘符与 ADS、设备、短名、大小写和文件目录冲突', async t => {
  const args = fixture(t), { dest, root, work } = args
  const names = ['', '.', '..', '../escape', '/outside', 'C:/outside', 'x\\..\\escape', 'fd:stream',
    'x//y', 'x/', 'x/./y', 'COM1.cjs', 'Lpt².txt', 'cOn .cmd', 'conout$', 'Aux', 'NUL', 'PrN',
    'SHORT~1.TXT', 'end.', 'end ', ' lead', 'a\0b', 'a?b', 'a*b', 'a'.repeat(256), Buffer.from([0xff])]
  const dir = record('Dir', 0xfffffffe)
  const cases = [...names.map(name => [record(name)]), [record('A'), record('a')], [record('a'), record('a')],
    [dir, record('dir/a')], [dir, record('DIR')], [record('file'), record('file/item')], [record('missing/item')]]
  for (const records of cases) {
    fs.writeFileSync(dest, archive(record('first'), ...records))
    await assert.rejects(applyDelta(args))
    assert.equal(fs.existsSync(root), false)
  }
  assert.equal(fs.existsSync(path.join(work, 'escape')), false)
})

test('拒绝畸形头、截断、越界与尾随数据，限制每个块的实际解压输出', async t => {
  const args = fixture(t), { dest, root } = args
  const packed = deflateSync('abc')
  const valid = archive(record('file', 3, packed))
  const tooMany = archive(), badFlag = record('file')
  tooMany.writeUInt32LE(40001, 8)
  badFlag[2] = 2
  const cases = [Buffer.alloc(12), tooMany, archive(badFlag), valid.subarray(0, 11), valid.subarray(0, 18),
    valid.subarray(0, -1), Buffer.concat([valid, Buffer.from([1])]), archive(record('file', 0xffffffff)),
    archive(record('file', 1024 ** 3 + 1)), archive(record('file', 1, Buffer.alloc(0))),
    archive(record('file', 1, Buffer.alloc(100))), archive(record('file', 3, Buffer.from('bad'))),
    archive(record('file', 4, packed)), archive(record('file', 3, Buffer.concat([packed, Buffer.from([1])]))),
    archive(record('file', 16384, deflateSync(Buffer.alloc(1024 * 1024))))]
  for (const bytes of cases) {
    fs.writeFileSync(dest, bytes)
    await assert.rejects(applyDelta(args))
    assert.equal(fs.existsSync(root), false)
  }
})
