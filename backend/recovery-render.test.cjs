'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const { createElement } = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

// Bundle the same JSX and Markdown renderer used by the timeline, in memory.
const bundle = buildSync({
  stdin: { resolveDir: __dirname, contents: `
    export * from '../src/timelineModel.js'
    export { restored } from '../src/Compactions.jsx'
    export { ChatMessage, messageText } from '../src/ChatMessage.jsx'
  ` },
  platform: 'node', format: 'cjs', bundle: true, write: false,
  loader: { '.css': 'empty', '.png': 'dataurl' }, external: ['react', 'react-dom']
})
const loaded = { exports: {} }
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(loaded, loaded.exports, require)
const { project, displayed, visible, human, outline, ChatMessage, messageText } = loaded.exports

const marker = '[forge-resume:v1:12345678-abcd-1234-9876-123456789abc]从上次断开处继续'
const text = text => ({ type: 'text', text })
const user = content => ({ role: 'user', content })
const request = { role: 'custom', display: false, content: [text(marker)] }
const agent = content => ({ role: 'user', attribution: 'agent', content })
const answer = content => ({ role: 'assistant', content, stopReason: 'stop' })
const interrupted = content => ({ ...answer(content), stopReason: 'error', errorMessage: 'unexpected EOF' })
function timeline(messages, cards = []) {
  const store = { messages, finished: new Map(), steps: new Map(), tools: new Map() }
  const model = project(store, cards, false, new Map())
  const read = row => displayed(messages[row.index], row.split)
  const replies = model.rows.filter(row => !row.header && row.card == null && row.step == null && messages[row.index].role === 'assistant')
  return { ...model, replies, read, at: index => read(model.byIndex.get(index)) }
}
const render = message => renderToStaticMarkup(createElement(ChatMessage, { message }))

test('同轮多次压缩各自保留入口，只有最后一段工作继续运行，最终正文只定位一次', () => {
  const tool = id => ({ role:'assistant', stopReason:'toolUse', content:[{type:'toolCall',id,name:'read',arguments:{path:id}}] })
  const result = {role:'toolResult',toolCallId:'a',content:'完成'}
  const messages = [user('检查'),tool('a'),result,tool('b'),tool('c'),answer('最后答复')]
  const store = {messages,finished:new Map(),steps:new Map(),tools:new Map()}
  const cards = [{at:2,id:'first'},{at:4,id:'second'}]
  for (const live of [true,false]) {
    const model = project(store,cards,live,new Map())
    const panels = model.rows.filter(r => r.total)
    assert.deepEqual(panels.map(r=>r.calls),[['a'],['b'],['c']])
    assert.deepEqual(panels.map(r=>r.live),[false,false,live])
    assert.equal(new Set(panels.map(r=>r.key)).size,3)
    assert.deepEqual(model.rows.filter(r=>!r.parent).map(r=>r.total?'work':r.key),['m:0','work','c:first','work','c:second','work','m:5'])
    assert.equal(model.results.get('a'),result)
    assert.deepEqual(model.rows.filter(r=>r.timing).map(r=>r.key),['m:5'])
    assert.equal(model.users.length,1)
  }
})

test('历史回填时压缩标记优先，缺少标记时按上一条消息定位，压缩上下文计数不覆盖位置', () => {
  const {restored}=loaded.exports
  const rows=[{id:'event-id',status:'done',at:1,anchor:900,ended:1100,summary:'摘要'}]
  const native=[{id:'native-1',status:'done',ended:1000,summary:'摘要'}]
  const deferred=Array.from({length:100},(_,i)=>({role:'assistant',hidden:true,deferred:true,timestamp:i+1}))
  const messages=[...deferred,{...answer('之前'),timestamp:900},{...answer('之后'),timestamp:1200}]
  const marker={role:'compactionSummary',id:'1',summary:'摘要',timestamp:1000}
  const locations=()=>restored(messages,rows,native).map(r=>[r.id,r.at,r.summary])
  assert.deepEqual(locations(),[['event-id',101,'摘要']])
  messages.splice(101,0,{role:'custom',hidden:true,timestamp:950},marker)
  assert.deepEqual(locations(),[['event-id',102,'摘要']])
  messages.splice(0,100,...deferred.map(m=>({...answer('补回'),timestamp:m.timestamp})))
  assert.deepEqual(locations(),[['event-id',102,'摘要']])
  assert.equal(restored([marker],rows,native)[0].at,0)
})

test('只识别代理和自定义消息开头的完整标记，用户粘贴示例仍按正常轮次显示', () => {
  const messages = [user('提问'), answer(marker), user(marker), answer('答复'), user([text(marker)])]
  const model = timeline(messages)
  assert.deepEqual(model.users.map(row => row.index), [0, 2, 4])
  assert.equal(model.at(1), messages[1])
  assert.equal(model.at(3), messages[3])
  assert.equal(messageText(model.at(2)), marker)
  assert.equal(human(user(marker)), true)
  assert.equal(visible(user([text(marker)])), true)
  assert.equal(visible(agent([text(marker)])), false)
  assert.equal(visible(agent(' ' + marker)), true)
  assert.equal(visible(agent(marker.replace('abcd', 'ABCD'))), true)
  assert.equal(visible({ ...request, display: true }), false)
})

test('中断后尚无续写、只收到思考块或用户另起一轮时保留原错误', () => {
  const failed = interrupted('保留截断处')
  const thought = answer([{ type: 'thinking', thinking: '不公开' }])
  for (const tail of [[], [request], [agent(marker), thought], [request, user('另外一个问题'), answer('另一答复')], [user(marker), answer('普通回复')], [answer('无标记')]]) {
    const model = timeline([user('问题'), failed, ...tail])
    assert.equal(model.at(1).errorMessage, failed.errorMessage)
    assert.match(render(model.at(1)), /保留截断处.*unexpected EOF/s)
    assert.doesNotMatch(render(model.at(1)), /已自动恢复/)
  }
})

test('合并 Markdown、目录和书签位置，动态读取流式尾段，不改写原文或公开思考', () => {
  const messages = [user('问题'), interrupted([
    { type: 'thinking', thinking: '内部推理' }, text('## 第一节\n\n```js\n  const val')
  ]), request, answer([
    { type: 'thinking', hidden: true, narration: true, thinking: '隐藏内容' }, text('ue = 1\n```\n\n## 第二节')
  ])]
  const original = structuredClone(messages)
  const model = timeline(messages)
  assert.deepEqual(model.users.map(row => row.index), [0])
  assert.equal(model.byIndex.get(1), model.byIndex.get(3))
  assert.equal(model.byIndex.has(2), false)
  assert.deepEqual(model.replies.map(row => row.index), [3])
  const merged = model.at(3)
  assert.equal(messageText(merged), '## 第一节\n\n```js\n  const value = 1\n```\n\n## 第二节')
  assert.deepEqual(outline(model.rows, messages).map(entry => entry.text), ['问题', '第一节', '第二节'])
  assert.match(render(merged), /已自动恢复/)
  const html = model.rows.filter(row => !row.header).map(row => render(model.read(row))).join('')
  assert.doesNotMatch(html, /内部推理|隐藏内容|forge-resume|unexpected EOF/)
  assert.deepEqual(messages, original)
  messages[3] = answer('ue = 2\n```')
  assert.equal(messageText(model.at(1)), '## 第一节\n\n```js\n  const value = 2\n```')
})

test('重复标记、整段重发、尾部重叠和多次重连只显示一次正文，再次失败保留错误', () => {
  const retry = { ...interrupted('第一段接着第二段'), errorMessage: 'timeout' }
  const messages = [user('问题'), interrupted('第一段'), agent(marker), agent(marker), retry]
  const failed = timeline(messages).at(1)
  assert.equal(messageText(failed), '第一段接着第二段')
  assert.match(render(failed), /unexpected EOF.*timeout/s)
  assert.doesNotMatch(render(failed), /已自动恢复/)
  const model = timeline([...messages, { ...request, display: true }, answer('接着第二段，然后结束')])
  assert.equal(messageText(model.at(1)), '第一段接着第二段，然后结束')
  assert.equal(model.at(4).errorMessage, undefined)
  assert.equal(model.byIndex.get(1), model.byIndex.get(6))
  assert.match(render(model.at(6)), /续写 2 次/)
  assert.deepEqual(model.users.map(row => row.index), [0])
})

test('工具和压缩卡片隔开时保留原文与执行顺序，工具结果仍能定位到调用', () => {
  const call = { type: 'toolCall', name: 'read', id: 'read-1', arguments: {} }
  const result = { role: 'toolResult', toolCallId: call.id, content: '工具结果' }
  const progress = { ...answer([text('正在读取'), call]), stopReason: 'toolUse' }
  const messages = [user('问题'), interrupted('前文'), request, progress, result, answer('后文')]
  const model = timeline(messages)
  assert.deepEqual(model.replies.map(row => messageText(model.read(row))), ['前文', '正在读取', '后文'])
  assert.equal(model.at(1).errorMessage, undefined)
  assert.match(render(model.at(1)), /已自动恢复/)
  assert.equal(model.byIndex.get(3).progress, true)
  assert.equal(model.byIndex.get(4).step, call.id)
  assert.equal(model.results.get(call.id), result)
  assert.deepEqual(model.rows.find(row => row.total).calls, [call.id])
  const compact = timeline([messages[0], messages[1], request, messages[5]], [{ at: 2, id: 'cut' }])
  assert.deepEqual(compact.rows.map(row => row.key), ['m:0', 'm:1', 'c:cut', 'm:3'])
})
