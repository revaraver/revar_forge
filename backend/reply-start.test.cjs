'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { project } = require('../src/timelineModel.js')
const { attachHistory } = require('../src/historyPages.mjs')
const { replyStart } = require('../src/replyStart.mjs')

const answer = content => ({ role: 'assistant', content })
const user = content => ({ role: 'user', content })
const text = text => ({ type: 'text', text })
const thought = { type: 'thinking', summary: true, thinking: '公开思考摘要' }
const work = answer([text('正在读取'), { type: 'toolCall', name: 'read', id: 't' }])
const contact = { role: 'custom', customType: 'forge-contact', attribution: 'agent', content: '跨对话来信' }
function timeline(messages, live = false) {
  return project({ messages, finished: new Map(), tools: new Map(), steps: new Map() }, [], live, new Map())
}
function locate(messages, before, live) {
  return replyStart(timeline(messages, live).rows, messages, before)
}

test('单轮、无提问、跨对话来信开场均可定位，来信仍正常展示', () => {
  for (const prefix of [[], [user('提问')], [contact]]) {
    const messages = [...prefix, answer('回复')]
    assert.equal(locate(messages).key, `m:${prefix.length}`)
    assert.equal(timeline(messages).rows.length, messages.length)
  }
  assert.equal(locate([user('尚未回复')]), null)
})

test('跳过工具进度、思考、代理通知、跨聊来信和无正文错误，保留上次最终正文', () => {
  const tail = [user('下一轮'), work, { role: 'toolResult', toolCallId: 't', content: '输出' },
    { ...answer('正在调用'), stopReason: 'toolUse' }, answer([thought]), answer('  '),
    { ...answer('隐藏'), hidden: true }, { ...answer(''), stopReason: 'error', errorMessage: '中断' },
    { ...user('<system-notice>结果</system-notice>'), attribution: 'agent' },
    { role: 'custom', customType: 'async-result', content: '任务通知' }, contact,
    { ...contact, customType: 'forge-contact-reply' }]
  assert.equal(locate(tail), null)
  assert.equal(locate([user('问题'), answer('答复'), ...tail], 0, true).key, 'm:1')
})

test('流式首个正文字符出现后切换到末段的精确行键，长回复增长时保持顶部偏移', () => {
  const messages = [user('一'), answer('旧答复'), user('二'), answer([thought, text('')])]
  assert.equal(locate(messages, 0, true).key, 'm:1')
  messages[3] = answer([thought, text('新')])
  assert.equal(locate(messages, 0, true).key, 'm:3')
  for (const body of ['第', '第一段\n'.repeat(10000)]) {
    messages[3] = answer([thought, text('说明'), thought, text(body)])
    assert.deepEqual(locate(messages, 0, true), { key: 'm:3:3', offset: 14, replyStart: true })
  }
})

test('合并续写使用实际展示行，目标在虚拟列表窗口外也能找到', () => {
  const messages = [{ ...answer('开头'), stopReason: 'error' },
    { ...user('[forge-resume:v1:12345678-abcd-1234-9876-123456789abc]'), attribution: 'agent' },
    answer('续写'), ...Array(150).fill(contact)]
  const model = timeline(messages)
  assert.equal(model.byIndex.get(0), model.byIndex.get(2))
  assert.equal(replyStart(model.rows, messages).key, 'm:2')
})

test('按需向前加载，预览含工具文字时继续，找到真实正文即停止', async () => {
  const source = [answer('更早'), answer([text('说明'), thought, text('答案')]), work, contact]
  const messages = source.map(m => ({ role: m.role, hidden: true, deferred: true, content: '预览' }))
  const store = { messages, structure: 0 }
  const pages = []
  const history = attachHistory({ store, views: [] }, {
    async call(method, { before }) {
      assert.equal(method, 'historyPage')
      pages.push(before)
      return { from: before - 1, messages: [source[before - 1]] }
    }
  }, { before: 4 })
  assert.deepEqual(locate(messages, history.before), { load: 2 })
  await history.ensure(2)
  assert.deepEqual(locate(messages, history.before), { load: 1 })
  await history.ensure(1)
  assert.equal(locate(messages, history.before).key, 'm:1:2')
  assert.deepEqual(pages, [4, 3, 2])
  assert.equal(locate([{ ...contact, deferred: true, hidden: true }], 1), null)
})
