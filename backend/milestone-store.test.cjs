'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { saveMilestones, readMilestones } = require('./milestone-store.ts')

const sha256 = (data) => createHash('sha256').update(data).digest('hex')

function withRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'milestone-store-'))
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))
  return root
}

const sampleRows = () => [
  {id: 'P001', requirement: '保留原始要求', evidence: '已完成并验证'},
  {id: 'P002', requirement: '第二项', evidence: '证据 𠮷'},
]

test('保存并读回：文件可读 JSON，key 等于完整内容 sha256', (t) => {
  const root = withRoot(t)
  const rows = sampleRows()
  const key = saveMilestones(root, 'sess-01_A', 'entry-9', rows)
  assert.match(key, /^[0-9a-f]{64}$/)
  const file = path.join(root, 'sess-01_A', `${key}.json`)
  const text = fs.readFileSync(file, 'utf8')
  assert.equal(sha256(Buffer.from(text, 'utf8')), key)
  assert.equal(text, JSON.stringify({version: 1, sid: 'sess-01_A', entryId: 'entry-9', rows}, null, 2) + '\n')
  assert.deepEqual(readMilestones(root, 'sess-01_A', key), rows)
  assert.deepEqual(fs.readdirSync(path.join(root, 'sess-01_A')), [`${key}.json`])
})

test('相同数据重复保存幂等，不同数据生成不同文件', (t) => {
  const root = withRoot(t)
  const rows = sampleRows()
  const key1 = saveMilestones(root, 's1', 'e1', rows)
  const bytes = fs.readFileSync(path.join(root, 's1', `${key1}.json`))
  const key2 = saveMilestones(root, 's1', 'e1', rows.map((r) => ({...r})))
  assert.equal(key1, key2)
  assert.deepEqual(fs.readFileSync(path.join(root, 's1', `${key1}.json`)), bytes)
  const key3 = saveMilestones(root, 's1', 'e2', rows)
  assert.notEqual(key3, key1)
  assert.equal(fs.readdirSync(path.join(root, 's1')).length, 2)
})

test('已有目标路径内容不同时拒绝覆盖', (t) => {
  const root = withRoot(t)
  const sid = 's1'
  const rows = sampleRows()
  const content = JSON.stringify({version: 1, sid, entryId: 'e1', rows}, null, 2) + '\n'
  const key = sha256(content)
  const dir = path.join(root, sid)
  fs.mkdirSync(dir, {recursive: true})
  const target = path.join(dir, `${key}.json`)
  fs.writeFileSync(target, 'tampered')
  assert.throws(() => saveMilestones(root, sid, 'e1', rows), /拒绝覆盖/)
  assert.equal(fs.readFileSync(target, 'utf8'), 'tampered')
  assert.deepEqual(fs.readdirSync(dir), [`${key}.json`])
})

test('输入校验：标识、id、rows、key 与路径越界', (t) => {
  const root = withRoot(t)
  const rows = sampleRows()
  for (const bad of ['', 'a/b', '..', 'a b', 'a.b', 'x'.repeat(129), '中文']) {
    assert.throws(() => saveMilestones(root, bad, 'e1', rows), /sid/)
    assert.throws(() => saveMilestones(root, 's1', bad, rows), /entryId/)
  }
  assert.throws(() => saveMilestones('', 's1', 'e1', rows), /根目录/)
  assert.throws(() => saveMilestones(root, 123, 'e1', rows), /sid/)
  for (const badRows of [
    [],
    undefined,
    'x',
    [null],
    [{id: 'P01', requirement: 'r', evidence: 'e'}],
    [{id: 'P0001a', requirement: 'r', evidence: 'e'}],
    [{id: 'P001', requirement: '', evidence: 'e'}],
    [{id: 'P001', requirement: 'r', evidence: 1}],
    [{id: 'P001', requirement: 'r', evidence: 'e', extra: 1}],
    [{id: 'P001', requirement: 'r', evidence: 'e'}, {id: 'P001', requirement: 'r2', evidence: 'e2'}],
  ]) {
    assert.throws(() => saveMilestones(root, 's1', 'e1', badRows))
  }
  assert.equal(fs.existsSync(path.join(root, 's1')), false)

  const key = saveMilestones(root, 's1', 'e1', rows)
  for (const badKey of ['', '../x', key.toUpperCase(), key.slice(0, 63), `${key}0`, 'z'.repeat(64)]) {
    assert.throws(() => readMilestones(root, 's1', badKey), /key/)
  }
  assert.throws(() => readMilestones(root, '../s1', key), /sid/)
  assert.throws(() => readMilestones(root, 'other', key), {code: 'ENOENT'})
  assert.deepEqual(fs.readdirSync(root), ['s1'])
})

test('读取校验损坏、篡改、sid 不匹配与结构异常', (t) => {
  const root = withRoot(t)
  const sid = 's1'
  const rows = sampleRows()
  const key = saveMilestones(root, sid, 'e1', rows)
  const file = path.join(root, sid, `${key}.json`)
  const original = fs.readFileSync(file, 'utf8')

  // 内容被改动但文件名不变 → 哈希不匹配
  fs.writeFileSync(file, original.replace('已完成并验证', '被篡改'))
  assert.throws(() => readMilestones(root, sid, key), /key/)
  fs.writeFileSync(file, original)
  assert.deepEqual(readMilestones(root, sid, key), rows)

  // 截断或非 JSON
  fs.writeFileSync(file, original.slice(0, 20))
  assert.throws(() => readMilestones(root, sid, key), /key/)
  const badJson = 'not json'
  const badKey = sha256(badJson)
  fs.writeFileSync(path.join(root, sid, `${badKey}.json`), badJson)
  assert.throws(() => readMilestones(root, sid, badKey), /JSON/)

  // 哈希正确但 sid/版本/结构异常
  const writeFor = (obj) => {
    const text = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) + '\n'
    const k = sha256(text)
    fs.writeFileSync(path.join(root, sid, `${k}.json`), text)
    return k
  }
  assert.throws(() => readMilestones(root, sid, writeFor({version: 1, sid: 'other', entryId: 'e1', rows})), /sid/)
  assert.throws(() => readMilestones(root, sid, writeFor({version: 2, sid, entryId: 'e1', rows})), /版本/)
  assert.throws(() => readMilestones(root, sid, writeFor({version: 1, sid, entryId: 'bad/id', rows})), /entryId/)
  assert.throws(() => readMilestones(root, sid, writeFor({version: 1, sid, entryId: 'e1', rows: []})), /rows/)
  assert.throws(() => readMilestones(root, sid, writeFor({version: 1, sid, entryId: 'e1', rows, extra: true})), /字段/)
  assert.throws(() => readMilestones(root, sid, writeFor({version: 1, sid, entryId: 'e1', rows: [{...rows[0], id: 'P01'}]})), /id/)
  assert.throws(() => readMilestones(root, sid, writeFor({version: 1, sid, entryId: 'e1', rows: [...rows, rows[0]]})), /重复/)

  // 目录存在但缺文件
  assert.throws(() => readMilestones(root, sid, '0'.repeat(64)), {code: 'ENOENT'})
})

test('会话隔离：目录独立，不跨会话回退', (t) => {
  const root = withRoot(t)
  const rowsA = sampleRows()
  const rowsB = [{id: 'P001', requirement: 'B 的要求', evidence: 'B 的证据'}]
  const keyA = saveMilestones(root, 'session-a', 'e1', rowsA)
  const keyB = saveMilestones(root, 'session-b', 'e1', rowsB)
  assert.notEqual(keyA, keyB)
  assert.deepEqual(readMilestones(root, 'session-a', keyA), rowsA)
  assert.deepEqual(readMilestones(root, 'session-b', keyB), rowsB)
  assert.throws(() => readMilestones(root, 'session-a', keyB), {code: 'ENOENT'})
  assert.throws(() => readMilestones(root, 'session-b', keyA), {code: 'ENOENT'})
  // 即使把 B 的文件放到 A 目录，也因 sid 字段不匹配而拒绝
  fs.copyFileSync(path.join(root, 'session-b', `${keyB}.json`), path.join(root, 'session-a', `${keyB}.json`))
  assert.throws(() => readMilestones(root, 'session-a', keyB), /sid/)
  assert.deepEqual(fs.readdirSync(root).sort(), ['session-a', 'session-b'])
})
