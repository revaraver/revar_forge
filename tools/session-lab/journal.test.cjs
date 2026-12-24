'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { inspectJournal } = require('./journal.cjs')

const id = '019c625b-b900-7000-8000-000000000001'
const parent = 'bc17d0a2-6c03-4ccf-abce-64df515deec5'
const header = { type: 'session', version: 3, id, cwd: '/项目' }
const journal = (...rows) => Buffer.from(rows.map(row => JSON.stringify(row)).join('\n'))
const message = (id, parentId, role, content, extra) => ({
  type: 'message', id, parentId, message: { role, content, ...extra },
})
const root = message('a', null, 'user', '问题')

test('BOM, title slot, CRLF and unterminated final JSON preserve exact byte ranges', () => {
  const rows = [
    { type: 'title', title: '标题', pad: '    ' },
    { ...header, title: 'old', forkTrigger: 'task', parentSession: `C:\\sessions\\date_${parent}.jsonl` },
    { ...root, unknown: { raw: '原文\n二' } },
    message('b', 'a', 'assistant', [{ type: 'text', text: '回答' }]),
  ]
  const lines = rows.map(row => JSON.stringify(row))
  const bytes = Buffer.from('xx\ufeff' + lines.join('\r\n')).subarray(2)
  const original = Buffer.from(bytes)
  const result = inspectJournal(bytes)
  const { events, ...meta } = result
  assert.deepEqual(meta, { id, cwd: header.cwd, title: '标题', parentId: parent, kind: 'task' })
  assert.equal(events.length, 2)
  for (const [i, event] of events.entries()) {
    const raw = bytes.subarray(event.offset, event.offset + event.length)
    assert.deepEqual(JSON.parse(raw), rows[i + 2])
    assert.equal(raw.toString(), lines[i + 2])
  }
  assert.deepEqual(inspectJournal(bytes), result)
  assert.deepEqual(bytes, original)
})

test('parent references are restricted to known forms and do not imply task', () => {
  assert.deepEqual(inspectJournal(journal(header)), {
    id, cwd: header.cwd, title: '', parentId: null, kind: 'session', events: [],
  })
  for (const parentSession of [parent, { sessionId: parent }, `/dir/${parent}.jsonl`]) {
    const result = inspectJournal(journal({ ...header, title: 'title', parentSession }))
    assert.equal(result.parentId, parent)
    assert.equal(result.title, 'title')
    assert.equal(result.kind, 'session')
  }
  for (const parentSession of [null, {}, 'unknown', `/${parent}/other.jsonl`, `x_${parent}.jsonl.bak`]) {
    assert.equal(inspectJournal(journal({ ...header, parentSession, branchOf: parent })).parentId, null)
  }
})

test('all event IDs survive, only ancestry is active, ID-less metadata does not select a leaf', () => {
  const bytes = journal(header, root, message('old', 'a', 'assistant', 'old branch'),
    { type: 'branch_summary', id: 'b', parentId: 'a', summary: 'private' },
    { type: 'compaction', id: 'c', parentId: 'b', summary: 'private' },
    { type: 'custom', id: 'd', parentId: 'c', display: false },
    { type: 'title_change', title: 'new' },
    { type: 'future', id: 'e', parentId: 'd', text: 'private' },
    { type: 'model_change', model: 'm' })
  const { title, events } = inspectJournal(Buffer.concat([bytes, Buffer.from('\n')]))
  assert.equal(title, 'new')
  assert.deepEqual(events.map(({ id, parentId, role, text, active }) => [id, parentId, role, text, active]), [
    ['a', null, 'user', '问题', true], ['old', 'a', 'assistant', 'old branch', false],
    ['b', 'a', null, '', true], ['c', 'b', null, '', true],
    ['d', 'c', null, '', true], ['e', 'd', null, '', true],
  ])
})

test('late usage restores the captured leaf or falls back after rollback', () => {
  for (const [activeLeafId, expected] of [['a', ['a']], [null, []], ['removed', ['b']]]) {
    const { events } = inspectJournal(journal(header, root, message('b', null, 'user', 'new root'),
      { type: 'model_usage', id: 'u', parentId: 'a', activeLeafId }))
    assert.deepEqual(events.filter(e => e.active).map(e => e.id), expected)
  }
})

test('search text comes only from public user and assistant content', () => {
  const flags = [{ hidden: true }, { display: false }, { redacted: true }, { private: true },
    { visibility: 'private' }, { attribution: 'agent' }, { synthetic: true }]
  const records = []
  for (const flag of flags) {
    records.push({ ...message(String(records.length), null, 'assistant', 'secret'), ...flag })
    records.push(message(String(records.length), null, 'user', 'secret', flag))
  }
  for (const role of ['toolResult', 'system', 'custom', 'thinking']) {
    records.push(message(role, null, role, 'secret'))
  }
  records.push({ type: 'custom_message', id: 'custom2', parentId: null, content: 'secret', display: true })
  const blocks = [{ type: 'text', text: 'one' },
    ...flags.map(flag => ({ type: 'text', text: 'secret', ...flag })),
    ...['thinking', 'redactedThinking', 'toolCall', 'image', 'private'].map(type => ({ type, text: 'secret' })),
    { type: 'text', text: 'two' }]
  const { events } = inspectJournal(journal(header, ...records, message('last', null, 'assistant', blocks)))
  assert.deepEqual(events.map(e => e.text).filter(Boolean), ['one\ntwo'])
})

test('rejects malformed headers, invalid bytes and damaged lines anywhere', () => {
  for (const patch of [{ type: 'other' }, { version: 2 }, { version: undefined }, { cwd: ' ' },
    { id: undefined }, { id: '-'.repeat(36) }, { id: id.slice(1) }, { id: 'g' + id.slice(1) }, { id: id + '0' }]) {
    assert.throws(() => inspectJournal(journal({ ...header, ...patch })))
  }
  const invalid = journal(header, root)
  invalid[invalid.indexOf('问题')] = 0xff
  for (const bytes of [undefined, '', Buffer.alloc(0), invalid, journal({ type: 'title', title: 'x' }),
    journal(header, header), journal(header, null), journal(header, []), journal(header, {}),
    journal(header, { type: 'title', title: 'late' }), journal(header, root).subarray(0, -1),
    Buffer.from(`${journal(header)}\n\n${journal(root)}`), Buffer.from(`${journal(header)}\n{bad}\n${journal(root)}`)]) {
    assert.throws(() => inspectJournal(bytes))
  }
})

test('rejects missing IDs, invalid messages, duplicates, dangling parents and cycles off the selected path', () => {
  for (const patch of [{ id: undefined }, { id: ' ' }, { id: 1 }, { parentId: undefined },
    { parentId: 'missing' }, { parentId: 'a' }, { message: {} }, { message: null },
    { message: { role: 'user', content: [{}] } }]) {
    assert.throws(() => inspectJournal(journal(header, { ...root, ...patch })))
  }
  assert.throws(() => inspectJournal(journal(header, root, { type: 'custom', id: 'a', parentId: null })))
  assert.throws(() => inspectJournal(journal(header, { ...root, parentId: 'b' },
    message('b', 'a', 'user', 'cycle'), message('c', null, 'user', 'other'))))
})
