'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { files, deliver } = require('./fuse-delivery.cjs')

function setup(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-')))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const root = path.join(base, '项目 空格')
  fs.mkdirSync(root)
  const file = path.join(root, 'a.js')
  fs.writeFileSync(file, 'original')
  const send = (request, options) => deliver(root, ['a.js'], { path: 'a.js', content: 'new', ...request }, options)
  function intact() {
    assert.equal(fs.readFileSync(file, 'utf8'), 'original')
    assert.deepEqual(fs.readdirSync(root), ['a.js'])
  }
  return { base, root, file, send, intact }
}

test('中文空格、分隔符、创建与原子替换', async t => {
  const { root, file, send } = setup(t)
  fs.mkdirSync(path.join(root, '目录 A'))
  const name = '目录 A/新 文件.txt'
  const paths = ['目录 A\\新 文件.txt', 'a.js']
  assert.deepEqual(files(root, paths), [name, 'a.js'])
  assert.deepEqual(await deliver(root, paths, { path: name, content: '你好' }), { path: name, bytes: 6, checked: null })
  assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), '你好')
  const old = fs.statSync(file, { bigint: true }).ino
  await send({ content: '' })
  assert.notEqual(fs.statSync(file, { bigint: true }).ino, old)
  assert.equal(fs.readFileSync(file, 'utf8'), '')
})

test('Node stdin 检查三种扩展名，不执行代码', async t => {
  const { root, base } = setup(t)
  const marker = path.join(base, 'ran')
  for (const name of ['a.js', 'b.cjs', 'c.mjs']) {
    const content = name.endsWith('.mjs') ? 'export default 42' : `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`
    const result = await deliver(root, [name], { path: name, content, check: 'node' })
    assert.equal(result.checked, 'node')
    assert.equal(fs.existsSync(marker), false)
    assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), content)
  }
})

test('.js 支持模块语法，.cjs 保持 CommonJS 语法', async t => {
  const { root, send } = setup(t)
  const request = { content: 'export default 1', check: 'node' }
  await send(request)
  await assert.rejects(deliver(root, ['x.cjs'], { ...request, path: 'x.cjs' }), /语法检查失败/)
  assert.equal(fs.existsSync(path.join(root, 'x.cjs')), false)
})

test('语法错误、命令、非 JS 检查、未批准均拒绝', async t => {
  const { root, send, intact } = setup(t)
  await assert.rejects(send({ check: 'node', content: 'const =' }))
  await assert.rejects(send({ check: 'node --eval' }))
  await assert.rejects(send({ command: 'echo' }))
  await assert.rejects(send({ path: 'other.js' }))
  await assert.rejects(deliver(root, ['x.txt'], { path: 'x.txt', content: '', check: 'node' }))
  intact()
})

test('绝对路径、越界、ADS、设备名、短名、重复、缺目录', async t => {
  const { root, file, intact, send } = setup(t)
  for (const name of [file, '/abs', 'C:foo', 'C:\\a', '\\\\host\\share', '../out', 'a/../b', '..\\x', 'a.js:ads', 'NUL.txt', 'com¹.log', 'aux .txt', 'lpt2', 'X~1.js', 'x.', 'x ', 'x\0', 'missing/b', '', null]) {
    assert.throws(() => files(root, [name]), String(name))
    await assert.rejects(send({ path: name }))
  }
  for (const paths of [[], null, ['a.js', 'A.JS'], ['a.js', 'a.js']]) assert.throws(() => files(root, paths))
  intact()
})

test('16 个文件和 2 MiB 按字节限额、UTF-8 文本', async t => {
  const { root, file, send, intact } = setup(t)
  const paths = Array.from({ length: 16 }, (_, i) => String(i))
  assert.deepEqual(files(root, paths), paths)
  assert.throws(() => files(root, paths.concat('17')))
  const size = 2 * 1024 * 1024
  for (const content of ['中'.repeat(Math.ceil(size / 3)), '\ud800', '\0', Buffer.from('abc')]) await assert.rejects(send({ content }))
  intact()
  assert.equal((await send({ content: 'x'.repeat(size) })).bytes, size)
  fs.appendFileSync(file, 'x')
  await assert.rejects(send({}))
  fs.writeFileSync(file, Buffer.from([255]))
  await assert.rejects(send({}))
  assert.deepEqual(fs.readFileSync(file), Buffer.from([255]))
})

test('目录、硬链接和目录联接拒绝', async t => {
  const { root, file, base } = setup(t)
  fs.linkSync(file, path.join(base, 'hard'))
  const outside = path.join(base, 'outside')
  fs.mkdirSync(outside)
  fs.symlinkSync(outside, path.join(root, 'link'), 'junction')
  fs.mkdirSync(path.join(root, 'dir'))
  for (const name of ['dir', 'a.js', 'link/x']) {
    assert.throws(() => files(root, [name]))
    await assert.rejects(deliver(root, [name], { path: name, content: 'x' }))
  }
  assert.deepEqual(fs.readdirSync(outside), [])
})

test('撤权或异步回调均保留原文件并清理临时文件', async t => {
  const { send, intact } = setup(t)
  let calls = 0
  await assert.rejects(send({ check: 'node', content: '42' }, { beforeCommit() { calls++; throw Error('revoked') } }), /revoked/)
  assert.equal(calls, 1)
  for (const beforeCommit of [() => false, async () => true]) await assert.rejects(send({}, { beforeCommit }))
  intact()
})

test('提交前目标替换时不覆盖并发修改', async t => {
  const { root, file, send } = setup(t)
  await assert.rejects(send({}, { beforeCommit() { fs.writeFileSync(file, 'concurrent edit') } }))
  assert.equal(fs.readFileSync(file, 'utf8'), 'concurrent edit')
  assert.deepEqual(fs.readdirSync(root), ['a.js'])
})
