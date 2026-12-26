'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { project } = require('../src/timelineModel.js')
const { historyLookup, hitAt, matchAt, nextRange, revealMatch, searchSince, selection, timelineScanner } = require('../src/timelineSearchModel.mjs')

const day = 86400000, end = Date.UTC(2020, 8, 30)
const user = (content, timestamp = end) => ({ role: 'user', content, timestamp })
const answer = (content, timestamp = end) => ({ role: 'assistant', content, timestamp })
const text = text => ({ type: 'text', text })
const thought = { type: 'thinking', thinking: 'needle', summary: true }
const call = { type: 'toolCall', name: 'needle', id: 'tool', arguments: { file: 'needle' } }
const result = { role: 'toolResult', toolName: 'needle', toolCallId: 'tool', content: 'output needle', timestamp: end }
const stub = message => ({ role: message.role, hidden: true, deferred: true, content: 'needle preview', timestamp: message.timestamp })
const conversation = (messages, history) => ({ messages, history, steps: new Map(), tools: new Map(), finished: new Map() })
function search(store, { query = 'needle', options = {}, compactions = [], since = 0, deferred = [], scan = timelineScanner(query, options) } = {}) {
  const model = project(store, compactions, false, new Map())
  const iterator = scan({ store, model, compactions }, since, deferred)
  let step
  do { step = iterator.next() } while (!step.done)
  return { model, results: step.value }
}

test('仅用户和助手可见正文参与默认查找，保留分段和公开旁白', () => {
  const store = conversation([
    user('NEEDLE'), user('needle hidden'), { ...user('needle'), attribution: 'agent' },
    ...['custom','system','developer','compactionSummary','hookMessage'].map(role => ({ role, content: 'needle' })),
    { ...answer(''), errorMessage: 'needle' }, { ...answer('needle'), private: true },
    answer([text('needle'), thought, text('another needle'), call]), result,
    answer([{ type: 'thinking', narration: true, thinking: 'visible needle' }]),
    answer(['hidden','redacted','private','synthetic','isPrivate'].map(key => ({ ...text('needle'), [key]: true })).concat(
      { ...text('needle'), display: false }, { ...text('needle'), visibility: 'internal' }, { ...thought, hidden: true }))
  ])
  store.messages[1].hidden = true
  const compactions = [{ id: 'summary', at: 2, summary: 'needle' }]
  const { results } = search(store, { compactions })
  assert.equal(results.count, 4)
  assert.deepEqual([...results.rows.keys()], ['m:12', 'm:10:2', 'm:10', 'm:0'])
  assert.equal(search(store, { compactions, options: { summary: true } }).results.count, 5)
  assert.equal(search(store, { compactions, options: { thinking: true } }).results.count, 5)
  const tools = search(store, { compactions, options: { tools: true } }).results
  assert.equal(tools.count, 7)
  assert.equal(tools.rows.get('p:10:3').count, 3)
})

test('相对最后有效消息逐级扩展，边界、无时间、乱序和 ISO 时间均可查找', () => {
  const messages = [0, 40, 30, 7, 2].map(n => answer('needle', end - n * day))
  messages.push(user('needle', new Date(end).toISOString()), user('needle', 'invalid'), answer('needle', null))
  const store = conversation(messages)
  let days = 2
  for (const [range, count] of [[2,5],[7,6],[30,7],[0,8]]) {
    const since = searchSince(messages, days)
    assert.equal(since, range ? end - range * day : 0)
    assert.equal(search(store, { since }).results.count, count)
    days = nextRange[days]
  }
  assert.equal(searchSince([user('needle', 'invalid')], 2), 0)
})

test('按最近一处开始，忽略大小写，转义正则并按不重叠位置计数，流式追加不改变选中位置', () => {
  const query = 'aa', scan = timelineScanner(query, {})
  const store = conversation([user('aA'), answer([text('aaaaa'), text('AA')])])
  const { results } = search(store, { scan })
  assert.equal(results.count, 4)
  assert.equal(hitAt(results, 0).field.ordinal, 1)
  assert.equal(hitAt(results, 1).field.offsets[hitAt(results, 1).offset], 2)
  assert.equal(hitAt(results, 3).key, 'm:0')
  store.messages[1] = answer([text('aaaaa'), text('AAaa')])
  const updated = search(store, { scan })
  assert.equal(updated.results.count, 5)
  assert.equal(selection(updated.results, updated.model, null, { results, current: 1 }), 2)
  assert.equal(search(conversation([answer('a.b A.B axb')]), { query: 'a.b' }).results.count, 2)
})

test('跨页按绝对索引合并和定位，定位后不重复检索或重复计算已加载的中间页', async () => {
  const source = [user('needle'), answer([text('needle'), thought, text('needle')]), user('needle'), answer('needle')]
  const calls = []
  const store = conversation([stub(source[0]), stub(source[1]), source[2], source[3]], {
    before: 3,
    async find(...args) { calls.push(args); return [{ index: 0, count: 1 }, { index: 1, count: 2 }, { index: 2, count: 1 }] },
    async reveal(index) { calls.push(index); store.messages[index] = source[index] }
  })
  const lookup = historyLookup(store, 'needle', {})
  const before = search(store, { deferred: await lookup(end - 2 * day) })
  assert.equal(before.results.count, 5)
  assert.equal(hitAt(before.results, 0).key, 'm:3')
  const current = selection(before.results, before.model, 1)
  assert.equal(current, 2)
  assert.equal(hitAt(before.results, current), undefined)
  await revealMatch(store.history, matchAt(before.results, current))
  const after = search(store, { deferred: await lookup(end - day) })
  assert.equal(after.results.count, 5)
  for (const [pos, key] of [[2,'m:1:2'], [3,'m:1']]) {
    const resolved = selection(after.results, after.model, 1, { results: before.results, current: pos })
    assert.equal(hitAt(after.results, resolved).key, key)
  }
  assert.deepEqual(calls, [['needle', 3, end - 2 * day], 1])
})

test('仅勾选摘要时按卡片时间查找并按需定位，历史工具或旧版接口按范围读取', async () => {
  const source = [user('needle', end - 10 * day), answer([call]), result, answer('tail')]
  const calls = []
  const store = conversation(source.map(stub), {
    before: 4,
    async find() { return [] },
    async ensure(first) {
      calls.push(first)
      for (let i = first; i < this.before; i++) store.messages[i] = source[i]
      this.before = first
    }
  })
  const compactions = [{ id: 'early', at: 1, ended: end - 10 * day, summary: 'needle' }, { id: 'late', at: 3, ended: end, summary: 'needle' }]
  const since = end - 2 * day, options = { summary: true }
  const deferred = await historyLookup(store, 'needle', options)(since)
  const { results } = search(store, { since, compactions, options, deferred })
  assert.equal(results.count, 1)
  assert.deepEqual(calls, [])
  await revealMatch(store.history, matchAt(results, 0))
  assert.equal(hitAt(search(store, { since, compactions, options }).results, 0).key, 'c:late')
  await historyLookup(store, 'needle', { tools: true })(since)
  assert.equal(search(store, { since, options: { tools: true } }).results.count, 3)
  delete store.history.find
  await historyLookup(store, 'needle', {})(0)
  assert.equal(search(store).results.count, 1)
  assert.deepEqual(calls, [3, 1, 0])
})

test('索引过期和查询失败必须可重试，不能降级为无结果或自动读取整段历史', async () => {
  const store = conversation([stub(user('needle'))], { before: 1, async find() { return { stale: true } } })
  const lookup = historyLookup(store, 'needle', {})
  await assert.rejects(lookup(0), /重试/)
  store.history.find = async () => { throw Error('历史文件不可用') }
  await assert.rejects(lookup(0), /历史文件不可用/)
  store.history.find = async () => [{ index: 0, count: 1 }]
  assert.equal(search(store, { deferred: await lookup(0) }).results.count, 1)
})
