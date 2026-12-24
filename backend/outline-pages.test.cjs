'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createHistoryPages } = require('./history-pages.cjs')
const { outline, project } = require('../src/timelineModel.js')
const { attachHistory } = require('../src/historyPages.mjs')

const user = content => ({ role: 'user', content })
const answer = content => ({ role: 'assistant', content })
const deferred = message => ({ ...message, hidden: true, deferred: true })
const turn = content => deferred({ ...user(content), turn: true })
const text = text => ({ type: 'text', text })
const thought = { type: 'thinking', summary: true, thinking: '公开摘要' }
function model(messages, cards = []) {
  return project({ messages, finished: new Map(), tools: new Map(), steps: new Map() }, cards, false, new Map())
}
function entries(messages, cards) {
  return outline(model(messages, cards).rows, messages)
}

test('无需读取历史即可列出全部提问和当前标题，逐页补齐旧标题且轮次不变', async () => {
  const messages = [turn('最早'), deferred(answer('# 截断的预览')), turn('中间'), deferred(answer('预览')),
    user('最近'), answer('```md\n# 示例\n```\n## **当前标题** ##')]
  const store = { messages, structure: 0 }
  const requests = []
  const history = attachHistory({ store, views: [] }, {
    async call(method, { before }) {
      assert.equal(method, 'historyPage')
      requests.push(before)
      return before === 4 ? { from: 2, messages: [user('中间'), answer('# 中间标题')] }
        : { from: 0, messages: [user('最早的问题全文'), answer('# 最早标题')] }
    }
  }, { token: 'outline', before: 4 })
  const initial = [
    { key: 'm:0', number: 1, text: '最早' }, { key: 'm:2', number: 2, text: '中间' },
    { key: 'm:4', number: 3, text: '最近' }, { key: 'm:5', heading: 0, text: '当前标题' }
  ]
  assert.deepEqual(entries(messages), initial)
  assert.deepEqual(requests, [])
  await history.ensure()
  const partial = initial.toSpliced(2, 0, { key: 'm:3', heading: 0, text: '中间标题' })
  assert.deepEqual(entries(messages), partial)
  assert.deepEqual(requests, [4])
  await history.ensure()
  assert.deepEqual(entries(messages), [
    { key: 'm:0', number: 1, text: '最早的问题全文' }, { key: 'm:1', heading: 0, text: '最早标题' }, ...partial.slice(1)
  ])
  history.trim()
  assert.deepEqual(entries(messages), initial)
})

test('索引标题和回填正文使用相同的行键及段内序号，首段无标题也能定位后续段', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-outline-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'project', 'outline.jsonl')
  await fs.mkdir(path.dirname(file))
  const source = [user('问题'),
    answer([thought, text('# 甲\n```\n# 示例\n```\n## **乙**'), thought, text('### 丙')]),
    answer([text('说明'), thought, text('# 丁')]), answer('# 戊'),
    ...Array(100).fill(answer('正文')), user('最近'), ...Array(95).fill(answer('正文'))]
  const journal = [{ type: 'session', id: 'outline' }, ...source.map((message, i) => ({
    type: 'message', id: `m${i}`, message: { ...message, timestamp: 1700000000000 + i }
  }))]
  await fs.writeFile(file, journal.map(row => JSON.stringify(row)).join('\n'))
  const pages = createHistoryPages(root)
  t.after(() => pages.release('window'))
  const { messages, historyPage } = await pages.offline('window', { file, sid: 'outline' })
  assert.ok(messages[2].deferred)
  assert.deepEqual(messages[2].headings, [{ text: '丁', heading: 0, block: 2 }])
  const expected = [
    { key: 'm:0', number: 1, text: '问题' }, { key: 'm:1', heading: 0, text: '甲' },
    { key: 'm:1', heading: 1, text: '乙' }, { key: 'm:1:3', heading: 0, text: '丙' },
    { key: 'm:2:2', heading: 0, text: '丁' }, { key: 'm:3', heading: 0, text: '戊' },
    { key: 'm:104', number: 2, text: '最近' }
  ]
  assert.deepEqual(entries(messages), expected)
  const store = { messages, structure: 0 }
  const history = attachHistory({ store, views: [] }, { call: (_, params) => pages.page('window', params) }, historyPage)
  while (history.before) {
    await history.ensure()
    assert.deepEqual(entries(messages), expected)
  }
})

test('跳过非轮次占位、代理、隐藏消息、压缩卡和工具进度，空预览仍占一轮', () => {
  const messages = [deferred(user('隐藏提问')), turn(''), deferred({ ...answer('# 预览'), headings: [] }),
    { ...user('代理通知'), attribution: 'agent' }, { ...user('隐藏'), hidden: true },
    answer([text('# 进度'), { type: 'toolCall', id: 'read', name: 'read' }]), user('第二问')]
  assert.deepEqual(entries(messages, [{ id: 'compact', at: 1 }]), [
    { key: 'm:1', number: 1, text: '提问' }, { key: 'm:6', number: 2, text: '第二问' }
  ])
})

test('分页切在长工具轮中间时，已隐藏的压缩不占行，补入前文后执行区标识不变', () => {
  const card = { id:'anchor', at:3 }
  const full = [user('第一问'), answer('第一答'), user('第二问'), {role:'compactionSummary'},
    ...Array.from({length:220}, (_,i) => answer([{type:'toolCall', id:String(i), name:'read'}])), answer('长轮完成')]
  const keys = before => {
    const messages = full.map((m,i) => i>=before || i===3 ? m : deferred({...m,turn:m.role==='user'}))
    const store = {messages,history:{before},finished:new Map(),tools:new Map(),steps:new Map()}
    const {rows} = project(store,[card],false,new Map())
    return rows.filter(r => !r.parent).map(r => r.key)
  }
  const tail = ['work:3:c:anchor','m:224']
  assert.deepEqual(keys(180),tail)
  assert.deepEqual(keys(50),tail)
  assert.deepEqual(keys(3),['c:anchor',...tail])
  assert.deepEqual(keys(0),['m:0','m:1','m:2','c:anchor',...tail])
})

// Render the real directory in memory and retain button handlers for interaction checks.
test('历史失败时保留目录、显示原始错误并可重试，选中标题先关闭再交给 show', async () => {
  const { buildSync } = require('esbuild')
  const { createElement } = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const bundle = buildSync({ entryPoints: [require.resolve('../src/TimelineNavigation.jsx')],
    platform: 'node', format: 'cjs', bundle: true, packages: 'external', write: false, jsxFactory: 'element' })
  const buttons = new Map()
  function element(type, props, ...children) {
    if (type === 'button') buttons.set(props.title || children[0], props.onClick)
    return createElement(type, props, ...children)
  }
  const loaded = { exports: {} }
  new Function('module', 'exports', 'require', 'element', bundle.outputFiles[0].text)(loaded, loaded.exports, require, element)
  const messages = [turn('历史问题'), deferred({ ...answer(''), headings: [{ text: '历史标题', heading: 1, block: 3 }] })]
  const store = { messages, structure: 0 }
  const error = 'Error invoking remote method: 历史读取失败 (EIO)'
  let attempts = 0
  const history = attachHistory({ store, views: [] }, {
    async call() {
      if (++attempts === 1) throw Error(error)
      return { from: 0, messages: [user('历史问题'), answer('# 完整标题')] }
    }
  }, { before: 2 })
  const events = []
  function render(mode) {
    buttons.clear()
    const timeline = { store, model: model(messages), navigation: { marks: [], current: new Map() }, show: target => events.push(target) }
    return renderToStaticMarkup(createElement(loaded.exports.Directory, { timeline, mode, close: () => events.push('close') }))
  }
  const pending = history.ensure()
  assert.match(render('outline'), /历史问题.*历史标题/s)
  buttons.get('历史标题')()
  assert.deepEqual(events, ['close', { key: 'm:1:3', heading: 1 }])
  await assert.rejects(pending, /EIO/)
  assert.doesNotMatch(render('marks'), /EIO|重试/)
  const html = render('outline')
  assert.ok(html.includes(error))
  assert.match(html, /重试.*历史问题.*历史标题/s)
  assert.equal(attempts, 1)
  await buttons.get('重试')()
  assert.equal(attempts, 2)
  const recovered = render('outline')
  assert.match(recovered, /完整标题/)
  assert.doesNotMatch(recovered, /EIO|重试|历史标题/)
})
