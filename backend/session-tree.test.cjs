'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { journalTree } = require('./history-pages.cjs')

function journal(t, entries) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-tree-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const sessionId = 'tree', sessionFile = path.join(root, 'project', 'tree.jsonl')
  fs.mkdirSync(path.dirname(sessionFile))
  fs.writeFileSync(sessionFile, [{ type: 'session', id: sessionId, version: 3 }, ...entries].map(e => JSON.stringify(e)).join('\n'))
  return getEntries => journalTree(root, { sessionId, sessionFile }, getEntries)
}

const message = (id, parentId, role, content) => ({ type: 'message', id, parentId, message: { role, content } })

test('深链仅传输可克隆的短预览，活跃分支以实时叶节点为准', async t => {
  const entries = [message('root', null, 'user', '文'.repeat(239) + '𠮷' + '长正文'.repeat(5000))]
  for (let i = 0; i < 10000; i++) entries.push(message(String(i), entries.at(-1).id, 'assistant', '回复'))
  entries.push(message('other', 'root', 'user', [{ type: 'image', data: 'raw-image'.repeat(130000) }]))
  const read = journal(t, entries)
  const { rows, leafId } = structuredClone(await read(since => {
    assert.equal(since, 'other')
    return { entries: [], leafId: '9999' }
  }))
  assert.equal(leafId, '9999')
  assert.equal(rows[0].title, '文'.repeat(239))
  assert.equal(rows[1].branch, true)
  assert.equal(rows.at(-2).id, leafId)
  assert.equal(rows.at(-2).depth, 1)
  assert.equal(rows.at(-1).title, '［图片］')
  assert.equal(rows.at(-1).ancestor, false)
  assert.ok(rows.slice(0, -1).every(row => row.ancestor))
  assert.doesNotMatch(JSON.stringify(rows), /长正文|raw-image|"children"|"content"/)
})

test('增量节点按父级排序，保留标签、工具和摘要预览', async t => {
  const read = journal(t, [message('u', null, 'user', '问题'), message('tool', 'u', 'toolResult', '输出'),
    { type: 'compaction', id: 'summary', parentId: 'tool', summary: '压缩内容' }])
  const { rows } = await read(() => ({ leafId: 'call', entries: [
    { type: 'label', id: 'tag', parentId: 'summary', targetId: 'tool', label: '收藏' },
    message('call', 'summary', 'assistant', [{ type: 'thinking', thinking: '隐藏' }, { type: 'toolCall', name: 'read', arguments: { path: '隐藏' } }])
  ] }))
  assert.deepEqual(rows.map(row => row.title), ['问题', '收藏', '压缩内容', '', 'read'])
  assert.equal(rows[1].important, true)
  assert.equal(rows[3].ancestor, false)
  assert.equal(rows[4].branch, true)
  assert.doesNotMatch(JSON.stringify(rows), /隐藏/)
})

test('未落盘会话支持空树并拒绝异常父链', async () => {
  const read = entries => journalTree('', {}, () => ({ entries, leafId: entries[0]?.id ?? null }))
  assert.deepEqual(await read([]), { rows: [], leafId: null })
  await assert.rejects(read([message('x', 'x', 'user', '')]), /无法确认当前分支/)
})
