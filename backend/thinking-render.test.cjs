'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const { createElement } = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

const bundle = buildSync({
  stdin: { resolveDir: __dirname, contents: `
    export { project, displayed, sameBlockLayout } from '../src/timelineModel.js'
    export { updateTool } from '../src/timelineFrames.js'
    export { READ_MS, trackStep, trackThinking, finishSteps } from '../src/stepTiming.js'
    export { ChatMessage, publicThinking, messageText } from '../src/ChatMessage.jsx'
    export { SessionDirectory } from '../src/ReferenceLinks.jsx'
    export { toolSummary, diffStats, extractDiffHunks, buildSingleToolReview, collectTurnFileChanges, formatWorkedFor, describeTurnFocus, describeGroup } from '../src/toolSummary.js'
  ` },
  platform: 'node', format: 'cjs', bundle: true, write: false,
  loader: { '.css': 'empty', '.png': 'dataurl' }, external: ['react', 'react-dom']
})
const loaded = { exports: {} }
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(loaded, loaded.exports, require)
const { project, displayed, sameBlockLayout, updateTool, READ_MS, ChatMessage, publicThinking, messageText, trackStep, trackThinking, finishSteps, toolSummary, diffStats, extractDiffHunks, buildSingleToolReview, collectTurnFileChanges, formatWorkedFor, describeTurnFocus, describeGroup } = loaded.exports

function stream() {
  const store = { messages: [], finished: new Map(), tools: new Map(), steps: new Map([['p:0:0', Infinity]]) }
  let model
  return (block, metadata) => {
    const old = store.messages[0]
    const message = { role: 'assistant', ...metadata, content: [block] }
    store.messages[0] = message
    if (!sameBlockLayout(old?.content[0], block, old, message)) model = project(store, [], true, new Map())
    return model.rows.filter(row => !row.header).map(row => renderToStaticMarkup(createElement(ChatMessage, {
      message: displayed(message, row.split), process: row.step ? row : undefined
    }))).join('')
  }
}

test('旁白首个可见字符立即进入正文，继续更新并在隐藏后移除', () => {
  const render = stream()
  const block = { type: 'thinking', narration: true, thinking: '' }
  assert.equal(render(block), '')
  assert.equal(render({ ...block, thinking: ' \n' }), '')
  assert.match(render({ ...block, thinking: '正在' }), /oc-markdown.*正在/s)
  assert.match(render({ ...block, thinking: '正在读取' }), /正在读取/)
  assert.equal(render({ ...block, thinking: '正在读取', hidden: true }), '')
})

for (const field of ['reasoning_content','reasoning']) {
  test(`Chat Completions 的 ${field} 增量独立于模型、供应商和对话层级，隐藏和撤回即时生效`, () => {
    const render = stream()
    const meta = {api:'openai-completions'}
    const block = {type:'thinking',summary:false,thinkingSignature:field,thinking:'模拟片段',duration:32781}
    assert.equal(publicThinking(block), '')
    assert.match(render({...block,thinking:''},meta),/思考中/)
    for (const source of [{}, {model:'opencode-go/deepseek-v4.1-flash',provider:'magpie'}, {model:'future',provider:'test'}]) {
      assert.match(render(block,{...meta,...source}),/aria-expanded="true".*思考过程.*模拟片段/s)
      assert.match(render({...block,thinking:'模拟片段二'},{...meta,...source}),/模拟片段二/)
    }
    for (const flag of [{hidden:true},{redacted:true},{display:false}]) {
      assert.doesNotMatch(render(block,{...meta,...flag}),/模拟片段/)
      assert.doesNotMatch(render({...block,...flag},meta),/模拟片段/)
    }
    assert.match(render(block,{api:'openai-responses'}),/模拟片段/)
  })
}

test('Responses / Messages 流式未签名思考实时展示，空思考仅显示状态，隐藏标记即时撤回', () => {
  const render = stream()
  const empty = { type: 'thinking', thinking: '' }
  assert.match(render(empty, { api: 'openai-responses' }), /role="status".*思考中/s)
  const delta = { type: 'thinking', thinking: '流式思考增量' }
  assert.match(render(delta, { api: 'openai-responses' }), /aria-expanded="true".*流式思考增量/s)
  const summary = { ...delta, summary: true, thinking: '公开进度' }
  assert.match(render(summary), /aria-expanded="true".*公开进度/s)
  assert.doesNotMatch(render({ ...delta, redacted: true }, { api: 'openai-responses' }), /流式思考增量/)
})

test('Responses 在首段文字时补发空思考，不闪现占位行，不产生折叠分组', () => {
  const store = { messages:[], steps:new Map(), tools:new Map(), finished:new Map(), structure:0 }
  const empty = {type:'thinking',thinking:'',summary:false,duration:0}
  const progress = {type:'text',text:'进度'}, answer = {type:'text',text:'正文'}
  function receive(type, content, event) {
    const message = {role:'assistant',api:'openai-responses',content}
    trackThinking(store,'p:0:0',{type,message,assistantMessageEvent:{type:event,contentIndex:0}},0,store.messages[0])
    store.messages[0] = message
    const { rows, thinkingLive } = project(store,[],type!=='message_end',new Map())
    assert.equal(thinkingLive,false)
    assert.equal(store.steps.size,0)
    assert.deepEqual(rows.map(row=>row.key),content.length>1?['m:0']:[])
    if (rows.length) assert.deepEqual(displayed(message,rows[0].split).content,content.slice(1))
  }
  receive('message_start',[empty])
  receive('message_update',[empty,progress],'thinking_start')
  receive('message_update',[empty,progress],'thinking_end')
  receive('message_end',[empty,progress,answer])
})

test('交错正文保留每段原位置，时间、错误和分支定位只落在末段', () => {
  const text = text => ({type:'text',text})
  const summary = thinking => ({type:'thinking',thinking,summary:true})
  const message = {role:'assistant',content:[text('一'),summary('甲'),text('二'),text('三'),summary('乙'),text('四')],stopReason:'error',errorMessage:'断开'}
  const store = {messages:[message],steps:new Map(),tools:new Map(),finished:new Map()}
  const {rows,byIndex} = project(store,[],false,new Map())
  const parts = rows.filter(r=>!r.header).map(r=>displayed(message,r.split))
  assert.deepEqual(parts.map(m=>m.content.map(b=>b.text||b.thinking).join('')),['一','甲','二三','乙','四'])
  assert.deepEqual(parts.filter(m=>m.errorMessage).map(m=>m.content[0].text),['四'])
  assert.deepEqual(rows.filter(r=>r.timing),[byIndex.get(0)])
  assert.equal(byIndex.get(0),rows.at(-1))
})
test('结束帧首次送达的摘要保留五秒，后续事件不顺延，重开历史只保留标题', t => {
  assert.equal(READ_MS, 5000)
  t.mock.timers.enable({apis:['Date'],now:10000})
  const content = [
    { type:'thinking', thinking:'  ', summary:true },
    { type:'thinking', thinking:'已完成的摘要', summary:true, duration:500 },
    { type:'text', text:'最终答复' }
  ]
  const store = { messages:[{role:'assistant',content}], finished:new Map(), tools:new Map(), steps:new Map() }
  const key = 'p:0:1'
  trackStep(store,key,false)
  t.mock.timers.tick(4999)
  trackStep(store,key,false)
  finishSteps(store)
  assert.equal(store.steps.get(key),15000)
  function render(live) {
    const { rows } = project(store, [], live, new Map())
    const outside = rows.filter(r => !r.parent && !r.header)
    assert.deepEqual(outside.map(r=>r.key),['p:0:1','m:0'])
    const html = outside.map(row=>renderToStaticMarkup(createElement(ChatMessage, {
      message: displayed(store.messages[row.index], row.split), process: row.step ? row : undefined
    }))).join('')
    assert.equal(outside[0].live,false)
    return html
  }
  for (const live of [true,false]) {
    const html = render(live)
    assert.match(html,/aria-expanded="true".*思考摘要.*已完成的摘要.*最终答复/s)
    assert.equal(html.split('已完成的摘要').length,2)
  }
  t.mock.timers.tick(1)
  assert.match(render(true), /aria-expanded="false".*思考摘要.*最终答复/s)
  assert.doesNotMatch(render(false), /已完成的摘要/)
  store.steps.clear()
  assert.match(render(false), /aria-expanded="false".*思考摘要.*最终答复/s)
})

test('工具占位不截断思考，收尾补字后保留完整五秒，重复结束不延期', t => {
  t.mock.timers.enable({apis:['Date'],now:10000})
  const store = { messages:[], steps:new Map(), tools:new Map(), finished:new Map(), structure:0 }
  const key = 'p:0:0'
  function send(type, thinking, tool) {
    const content = [{type:'thinking',summary:true,thinking}]
    if (tool) content.push({type:'toolCall',id:'call',name:'read'})
    const message = {role:'assistant',content}
    trackThinking(store,key,{type:'message_update',message,assistantMessageEvent:{type,contentIndex:0}},0,store.messages[0])
    store.messages[0] = message
  }
  send('thinking_delta','第一段',true)
  assert.equal(store.steps.get(key),Infinity)
  send('thinking_end','第一段',true)
  t.mock.timers.tick(1900)
  send('thinking_end','第一段补全',true)
  t.mock.timers.tick(4999)
  send('thinking_end','第一段补全',true)
  finishSteps(store)
  const active = () => project(store,[],false,new Map()).rows.find(r=>r.key===key).active
  assert.equal(active(),true)
  t.mock.timers.tick(1)
  assert.equal(active(),false)
})

test('流式和完成后均归档较早摘要，保留顺序、独立入口和原定位', () => {
  const thought = thinking => ({type:'thinking',summary:true,thinking})
  const messages = [
    {role:'user',content:'问题'},
    {role:'assistant',content:[thought('首条'),{type:'toolCall',name:'read',id:'demo'}]},
    {role:'toolResult',toolCallId:'demo',content:'ok'},
    {role:'assistant',content:[thought('第二条'),thought('最后一条'),{type:'text',text:'答复'}]}
  ]
  const store = { messages, finished:new Map(), tools:new Map(), steps:new Map() }
  const folded = new Map([['work:0',{open:false}]])
  for (const live of [true,false]) {
    const {rows,byIndex} = project(store,[],live,folded)
    const summaries = rows.filter(r=>r.publicSummary)
    assert.deepEqual(summaries.map(r=>r.key),['p:1:0','p:3:0','p:3:1'])
    assert.equal(summaries.filter(r=>!r.parent).length,1)
    assert.equal(rows.find(r=>r.total).summaryCount,2)
    assert.ok(summaries.every(r=>!r.group))
    assert.equal(summaries.at(-1).active,false)
    assert.equal(byIndex.get(3).key,'m:3')
  }
  trackStep(store,'p:3:1',true)
  finishSteps(store)
  trackStep(store,'p:3:0',false)
  const reading = project(store,[],false,folded).rows.filter(row=>row.publicSummary && row.active)
  assert.deepEqual(reading.map(row=>row.key),['p:3:0','p:3:1'])
  assert(reading.every(row=>!row.parent && !row.live))
})

test('脱敏、隐藏或禁用展示的思考即使标为摘要或旁白也不产生可见内容', () => {
  const render = stream()
  for (const flag of [{ redacted: true }, { hidden: true }, { display: false }]) {
    for (const narration of [false, true]) {
      const block = { type: 'thinking', thinking: '不可显示', summary: true, narration, ...flag }
      assert.equal(publicThinking(block), '')
      assert.equal(render(block), '')
    }
  }
})

test('正文流中误吞为无摘要思考块的片段自动恢复为连续正文，不拆碎回复也不影响私密思考', () => {
  const sig = '{"v":1,"id":"msg_f267378c","phase":"final_answer"}'
  const message = {
    role: 'assistant',
    api: 'openai-responses',
    stopReason: 'stop',
    content: [
      { type: 'thinking', thinking: '先核对日志再总结', summary: true, duration: 1200 },
      { type: 'text', text: '## 2. 思考是咋回事\n\n模型先输出 ', textSignature: sig },
      { type: 'thinking', thinking: '...', duration: 0 },
      { type: 'text', text: ' 的标签，历史里留下空 ', textSignature: sig },
      { type: 'thinking', thinking: '块。\n\n## 3. 4-5 秒延迟的真正来源\n\n判官超时 4 秒。', duration: 900 },
      { type: 'text', text: '完。', textSignature: sig },
    ]
  }
  const store = { messages: [message], steps: new Map(), tools: new Map(), finished: new Map() }
  const { rows } = project(store, [], false, new Map())
  const visibleRows = rows.filter(r => !r.header)
  assert.deepEqual(visibleRows.map(r => r.key), ['p:0:0', 'm:0'])
  const answer = displayed(message, visibleRows[1].split)
  const text = messageText(answer)
  assert.match(text, /## 2\. 思考是咋回事.*## 3\. 4-5 秒延迟的真正来源.*判官超时 4 秒。完。/s)
  const html = renderToStaticMarkup(createElement(ChatMessage, { message: answer }))
  assert.match(html, /<h2>3\. 4-5 秒延迟的真正来源<\/h2>/)
  assert.doesNotMatch(html, /已思考/)
  assert.equal((html.match(/class="oc-markdown"/g) || []).length, 1)

  // Real private thinking without prior text or native-thinking signal stays hidden.
  const privateOnly = { role: 'assistant', api: 'openai-responses', content: [{ type: 'thinking', thinking: '私密内容' }, { type: 'text', text: '公开回复' }] }
  const privHtml = renderToStaticMarkup(createElement(ChatMessage, { message: privateOnly }))
  assert.doesNotMatch(privHtml, /私密内容/)
})

test('跨对话回执优先显示侧栏标题，悬停保留会话 ID、状态，只有已订阅的回执提示回送', () => {
  const sessionId = '01abcdef-1111-2222-3333-123456abcdef'
  const ticket = '01abcdef-4444-5555-6666-0123456789ab'
  const directory = new Map([[sessionId, {source:'omp', title:'侧栏新标题'}]])
  function render(args, details) {
    const call = {type:'toolCall', name:'forge_chat', id:'send', arguments:args}
    const message = {role:'assistant', content:[call]}
    const resultMap = new Map([['send', {role:'toolResult', toolName:call.name, details}]])
    return renderToStaticMarkup(createElement(loaded.exports.SessionDirectory.Provider, {value:directory},
      createElement(ChatMessage, {message, resultMap})))
  }
  const args = {action:'send', title:'派发时标题', sessionId}
  const receipt = {sessionId, ticket, status:'queued'}
  const card = render(args, {...receipt, subscribed:true})
  assert.match(card, new RegExp(`data-forge-ref="session://${sessionId}" title="[^"]*侧栏新标题[^"]*${sessionId}[^"]*排队中[^"]*">侧栏新标题</a>`))
  const visible = card.replace(/<[^>]+>/g, '')
  assert.match(visible, /已发送消息.*排队中.*完成后自动回送/)
  assert.doesNotMatch(visible, /派发时标题|查看对话|01abcdef/)
  assert.doesNotMatch(render(args, receipt), /自动回送/)
  assert.doesNotMatch(render(args, {...receipt, status:'completed'}), /自动回送/)
  const history = {action:'history', sessionId}
  assert.doesNotMatch(render(history), /data-forge-ref/)
  const archive = render(history, {source:'agy', sessionId:`agy:${sessionId}`})
  assert.match(archive, /Antigravity 只读/)
  assert.doesNotMatch(archive, /data-forge-ref|侧栏新标题/)
})

test('派发卡区分任务接收者和最终汇报对象，按回执中的实际会话展示可跳转标题', () => {
  const sourceSid = '11111111-1111-2222-3333-123456abcdef'
  const worker = '22222222-1111-2222-3333-123456abcdef'
  const owner = '33333333-1111-2222-3333-123456abcdef'
  const directory = new Map([[sourceSid,{title:'发起方'}],[worker,{title:'执行方'}],[owner,{title:'组长'}]])
  function render(action, options, details) {
    const message = {role:'assistant',content:[{type:'toolCall',name:'forge_chat',id:'assign',arguments:{action,...options}}]}
    const resultMap = details && new Map([['assign',{role:'toolResult',details:{sessionId:worker,status:'queued',...details}}]])
    return renderToStaticMarkup(createElement(loaded.exports.SessionDirectory.Provider,{value:directory},
      createElement(ChatMessage,{message,resultMap,sourceSid})))
  }
  const requested = {reportTo:['self','owner','parent','组长岗',owner]}
  const pending = render('create',requested)
  assert.match(pending.replace(/<[^>]+>/g,''),/拟汇报给.*发起方.*负责人.*直属上级.*组长岗/)
  for (const action of ['send','steer','create','dispatch']) {
    const html = render(action,requested,{reportTo:[sourceSid,owner],subscribed:true})
    assert.match(html.replace(/<[^>]+>/g,''),/执行方.*最终汇报给.*发起方.*组长/)
    assert.deepEqual([...html.matchAll(/data-forge-ref="session:\/\/([^"]+)"/g)].map(m=>m[1]),[worker,sourceSid,owner])
    assert.doesNotMatch(html,/组长岗|直属上级|完成后自动回送/)
  }
  const others = render('send',{reportTo:['owner']},{reportTo:[owner],subscribed:false})
  assert.match(others,/最终汇报给.*组长/s)
  assert.doesNotMatch(others,/发起方|不监听回复/)
  assert.match(render('steer',{notice:true},{reportTo:[],status:'sent'}),/仅告知负责人，不回送/)
  assert.match(render('dispatch',{reportTo:[]},{reportTo:[]}),/不回送最终汇报/)
  assert.doesNotMatch(render('send',requested,{status:'review_required'}),/汇报给/)
  assert.doesNotMatch(render('send',requested,{status:'failed'}),/汇报给/)
  assert.doesNotMatch(render('send',{},{}),/汇报给|不回送/)
})

test('等待和查询只配对本时间线的对话回执，兼容旧工具与尚未写入消息的执行结果', () => {
  const sessionId = '12345678-1111-2222-3333-123456789abc'
  const ticket = '87654321-4444-5555-6666-123456789abc'
  const send = {role:'assistant',content:[{type:'toolCall', name:'functions.orbit_chat', id:'send', arguments:{action:'create', title:'派发任务'}}]}
  const receipt = {role:'toolResult', toolName:'functions.orbit_chat', toolCallId:'send', details:{sessionId, ticket, status:'running'}}
  function render(action, messages, tools = new Map()) {
    const message = {role:'assistant',content:[{type:'toolCall', name:'forge_chat', id:'query', arguments:{action, ticket}}]}
    const store = {messages:[...messages, message], steps:new Map([['query', Infinity]]), tools, finished:new Map()}
    const {results, rows} = project(store, [], true, new Map())
    const row = rows.find(row => row.step === 'query')
    return renderToStaticMarkup(createElement(ChatMessage, {message, process:{live:row.live, inTray:true}, resultMap:results}))
  }
  for (const [action, label] of [['wait','正在等待回复'], ['status','正在查询回复']]) {
    const html = render(action, [send, receipt])
    assert.match(html, new RegExp(`data-forge-ref="session://${sessionId}" title="[^"]*${label}[^"]*">派发任务</a>`))
    assert.ok(!html.includes(ticket))
    assert.match(render(action, [send], new Map([['send', {result:{details:receipt.details}}]])), />派发任务<\/a>/)
    assert.match(render(action, [receipt]), new RegExp(`>${sessionId}</a>`))
    assert.doesNotMatch(render(action, []), /data-forge-ref|87654321/)
    assert.doesNotMatch(render(action, [{...receipt, toolName:'orbit_chat_extra'}]), /data-forge-ref/)
  }
  assert.doesNotMatch(render('context', [send, receipt]), /data-forge-ref/)
})

test('文件创建与编辑统计绿红增减行，并按轮次聚合更改文件汇总', () => {
  const writeInfo = toolSummary('write', { path: 'src/streamReveal.jsx', content: 'a\nb\nc\n' })
  assert.deepEqual(writeInfo.diff, { additions: 3, deletions: 0 })

  const editRes = { details: { diff: ' 1|const a = 1\n-2|const b = 2\n+2|const b = 3\n+3|const c = 4', path: 'D:/work/sample/src/Chat.jsx' } }
  const editInfo = toolSummary('edit', { input: '@@:open src/Chat.jsx\n@@:find\nconst b = 2\n@@:rep\nconst b = 3\nconst c = 4' }, editRes)
  assert.deepEqual(editInfo.diff, { additions: 2, deletions: 1 })
  assert.deepEqual(diffStats('edit', { old_text: 'x\ny', new_text: 'z' }, null), { additions: 1, deletions: 2 })

  const messages = [
    { role: 'user', content: '改一下' },
    { role: 'assistant', content: [
      { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'src/a.jsx', content: '1\n2\n3\n4' } },
      { type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'src/a.jsx', old_text: '1', new_text: '10\n11' } }
    ] },
    { role: 'toolResult', toolCallId: 'c1', content: 'ok' },
    { role: 'toolResult', toolCallId: 'c2', content: 'ok', details: { diff: '-1|1\n+1|10\n+2|11' } }
  ]
  const store = { messages, steps: new Map(), tools: new Map(), finished: new Map() }
  const model = project(store, [], false, new Map())
  const total = model.rows.find(r => r.total)
  const summary = collectTurnFileChanges(total, store, model.results)
  assert.equal(summary.files.length, 1)
  assert.equal(summary.additions, 6)
  assert.equal(summary.deletions, 1)

  const toolHtml = renderToStaticMarkup(createElement(ChatMessage, { message: messages[1], resultMap: model.results }))
  assert.match(toolHtml, /or-add">\+4<\/span><span class="or-del">-0<\/span>/)
  assert.match(toolHtml, /data-badge="⚛" data-ext="jsx"[^>]*>a\.jsx/)
})

test('用户内联图和文件引用只显示一次，保留失败卡片、原文和独立附件定位', () => {
  const image = { type:'image', mimeType:'image/png', data:'iVBORw0KGgo=' }
  const raw = '检查 @"D:/a.png" 的原图\n\n@"D:/a.png"\n@"D:/missing.png"'
  const user = { role:'user', content:[{ type:'text', text:raw }, image] }
  const mixed = { role:'fileMention', files:[{ path:'D:/a.png', image }, { path:'D:/missing.png', skippedReason:'tooLarge' }] }
  const legacy = { role:'custom', customType:'image-attachment', details:{ ...image, sourcePath:'D:/b.png' } }
  const messages = [user, mixed, legacy, { role:'assistant', content:'已检查' }, mixed]
  const store = { messages, finished:new Map(), steps:new Map() }
  const model = project(store, [], false, new Map())
  const render = row => renderToStaticMarkup(createElement(ChatMessage, { message:displayed(messages[row.index], row.split) }))
  const html = render(model.users[0])
  assert.equal((html.match(/class="oc-image"/g) || []).length, 3)
  assert.match(html, /title="D:\/b.png"/)
  assert.match(html, /检查 @&quot;/)
  assert.equal((html.match(/@&quot;/g) || []).length, 2)
  assert.equal(messageText(displayed(user, model.users[0].split)), '检查 @"D:/a.png" 的原图\n\n@"D:/missing.png"')
  assert.equal(messageText(user), raw)
  assert.equal(mixed.files.length, 2)
  assert.equal(model.byIndex.get(2), model.users[0])
  assert.match(render(model.byIndex.get(1)), /文件过大/)
  assert.doesNotMatch(render(model.byIndex.get(1)), /class="oc-image"/)
  assert.match(render(model.byIndex.get(4)), /class="oc-image"/)
  const cut = project(store, [{ at:1, id:'cut' }], false, new Map())
  assert.equal((render(cut.users[0]).match(/class="oc-image"/g) || []).length, 1)
  assert.match(render(cut.byIndex.get(1)), /class="oc-image"/)
})

test('用户图片渲染在文本气泡上方，且流式渐隐仅作用于实时回复', () => {
  const userMsg = {
    role: 'user',
    content: [
      { type: 'text', text: '看看这三张图' },
      { type: 'image', mimeType: 'image/webp', data: 'UklGRg==' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }
    ]
  }
  const userHtml = renderToStaticMarkup(createElement(ChatMessage, { message: userMsg }))
  const mediaIdx = userHtml.indexOf('oc-user-media')
  assert.equal((userHtml.match(/class="oc-image"/g) || []).length, 3)
  assert.match(userHtml, /class="oc-user-media oc-user-media-scroll"/)
  const manyImages = Array.from({ length: 20 }, (_, i) => ({ type: 'image', mimeType: 'image/png', data: `image-${i}` }))
  const manyImagesHtml = renderToStaticMarkup(createElement(ChatMessage, {
    message: { role: 'user', content: [{ type: 'text', text: '看看二十张图' }, ...manyImages] }
  }))
  assert.equal((manyImagesHtml.match(/class="oc-image"/g) || []).length, 20)
  assert.match(manyImagesHtml, /class="oc-user-media oc-user-media-scroll"/)
  const bodyIdx = userHtml.indexOf('class="oc-body"')
  assert.ok(mediaIdx > 0 && bodyIdx > mediaIdx, 'expected user media strip above oc-body')
  assert.doesNotMatch(userHtml.slice(bodyIdx), /oc-image/)

  const assistantMsg = { role: 'assistant', content: [{ type: 'text', text: '你好世界 hello world' }] }
  const staticHtml = renderToStaticMarkup(createElement(ChatMessage, { message: assistantMsg, animate: false }))
  assert.doesNotMatch(staticHtml, /oc-fade-in/)
  assert.match(staticHtml, /<p>你好世界 hello world<\/p>/)
  const liveHtml = renderToStaticMarkup(createElement(ChatMessage, { message: assistantMsg, animate: true }))
  const paragraph = liveHtml.match(/<p>(.*?)<\/p>/)[1]
  assert.equal(paragraph.replace(/<\/?span>/g, ''), assistantMsg.content[0].text)
})

test('音频工具在同一行保留可见文件名、试听区间和省略提示', () => {
  const call={type:'toolCall',id:'listen',name:'forge_audio_read',arguments:{action:'read',path:'D:/samples/tone.ogg',start_seconds:20,end_seconds:40}}
  const message={role:'assistant',content:[call]}
  const html=renderToStaticMarkup(createElement(ChatMessage,{message}))
  assert.match(html,/<span>音频 · 20–40 秒<\/span>/)
  assert.match(html,/tone\.ogg/)
  const attachment={role:'fileMention',files:[{path:'tone.wav',audio:{omitted:'本批音频已超出合计限制'}}]}
  assert.match(renderToStaticMarkup(createElement(ChatMessage,{message:attachment})),/本批音频已超出合计限制/)
})

test('read 路径中的行号后缀拆分、工具 intent 标题优先及总耗时格式化', () => {
  const readInfo = toolSummary('read', { path: 'D:/work/sample/web/app.js:975-1000' })
  assert.deepEqual(readInfo.files, ['D:/work/sample/web/app.js'])
  assert.equal(readInfo.range, '#L975-1000')

  const bashInfo = toolSummary('bash', { i: '检查网页默认配置', command: 'grep -n DEFAULTS app.js' })
  assert.equal(bashInfo.detail, '检查网页默认配置')

  assert.equal(formatWorkedFor(454), '454ms')
  assert.equal(formatWorkedFor(8400), '8s')
  assert.equal(formatWorkedFor(120000), '2m')
  assert.equal(formatWorkedFor(83000), '1m 23s')
})

test('含阶段文字与纯 todo 调用的回合结束时 describeTurnFocus / describeGroup 不崩溃', () => {
  const messages = [
    { role: 'user', content: '加个 todo' },
    { role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'thinking', summary: true, thinking: '先说明再加待办', duration: 100 },
      { type: 'text', text: '这些只是样式演示项，现在清理：' },
      { type: 'toolCall', id: 'td1', name: 'todo', arguments: { op: 'done' } }
    ] },
    { role: 'toolResult', toolCallId: 'td1', toolName: 'todo', content: 'Remaining items: none.' },
    { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '全部完成了。' }] }
  ]
  const store = { messages, steps: new Map(), tools: new Map(), finished: new Map() }
  for (const live of [true, false]) {
    const model = project(store, [], live, new Map())
    const total = model.rows.find(r => r.total)
    assert.ok(total)
    assert.doesNotThrow(() => describeTurnFocus(total, store, model.results))
    assert.doesNotThrow(() => describeGroup(total, store, model.results))
    assert.doesNotThrow(() => collectTurnFileChanges(total, store, model.results))
  }
})

test('OMP tool_execution_start 剥离 args.i 后仍保留 intent 标题，且无 intent 的长变量赋值命令自动提取主体', () => {
  const store = { messages: [], steps: new Map(), tools: new Map(), finished: new Map(), structure: 0 }
  updateTool(store, {
    type: 'tool_execution_start',
    toolCallId: 'call_bash_1',
    toolName: 'bash',
    args: { command: 'ls -la /tmp/test.txt' },
    intent: '验证新建测试文件'
  })
  const exec = store.tools.get('call_bash_1')
  assert.equal(exec.intent, '验证新建测试文件')
  assert.equal(exec.args.i, '验证新建测试文件')

  const msg = {
    role: 'assistant',
    content: [{
      type: 'toolCall',
      id: 'call_bash_1',
      name: 'bash',
      arguments: { command: 'ls -la /tmp/test.txt' }
    }]
  }
  const html = renderToStaticMarkup(createElement(ChatMessage, {
    message: msg,
    active: new Map([['call_bash_1', exec]])
  }))
  assert.match(html, /正在运行.*验证新建测试文件/)

  const fallback = toolSummary('bash', {
    command: 'f="C:/Users/example/.config/provider/history/2026-01-01/turns.jsonl"; python -c "print(1)"'
  })
  assert.equal(fallback.detail, 'python -c "print(1)"')
})

test('可点击 +N -M 按钮支持选中态高亮，并生成内置浏览器审查器所需的红绿增删行', () => {
  const review = buildSingleToolReview('write', { path: 'D:/work/随手写的.txt', content: '第一行\n第二行\n第三行\n' }, null, 'step:c1')
  assert.equal(review.additions, 3)
  assert.equal(review.deletions, 0)
  assert.equal(review.files[0].isNew, true)
  assert.equal(review.files[0].hunks[0].lines.length, 3)
  assert.deepEqual(review.files[0].hunks[0].lines.map(l => [l.type, l.newNo, l.text]), [
    ['add', 1, '第一行'],
    ['add', 2, '第二行'],
    ['add', 3, '第三行']
  ])

  const editHunks = extractDiffHunks('edit', {}, { details: { diff: ' 1|alpha\n-2|beta\n+2|gamma\n+3|delta' } })
  assert.deepEqual(editHunks.hunks[0].lines.map(l => [l.type, l.oldNo, l.newNo, l.text]), [
    ['ctx', 1, 1, 'alpha'],
    ['del', 2, null, 'beta'],
    ['add', null, 2, 'gamma'],
    ['add', null, 3, 'delta']
  ])

  const writeMsg = {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'c_sel', name: 'write', arguments: { path: 'src/demo.ts', content: 'const x = 1\n' } }]
  }
  const selectedHtml = renderToStaticMarkup(createElement(ChatMessage, {
    message: writeMsg,
    selectedDiffKey: 'step:c_sel',
    onOpenDiffReview: () => {}
  }))
  assert.match(selectedHtml, /or-diff-btn is-selected"[^>]*aria-pressed="true"/)

  const multiPatch = '*** Begin Patch\n*** Update File: D:/work/sample/src/ChatMessage.jsx\n@@\n-const a = 1\n+const a = 2\n*** Update File: D:/work/sample/src/chat.css\n@@\n-.foo { color: red; }\n+.foo { color: green; }\n*** End Patch'
  const patchMsgs = [
    { role: 'user', content: '同时改两个文件' },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'ap1', name: 'apply_patch', arguments: { input: multiPatch } }] },
    { role: 'toolResult', toolCallId: 'ap1', toolName: 'apply_patch', content: 'Applied patch' }
  ]
  const patchStore = { messages: patchMsgs, steps: new Map(), tools: new Map(), finished: new Map() }
  const patchModel = project(patchStore, [], false, new Map())
  const patchTotal = patchModel.rows.find(r => r.total)
  const patchSummary = collectTurnFileChanges(patchTotal, patchStore, patchModel.results)
  assert.equal(patchSummary.files.length, 2)
  assert.equal(patchSummary.additions, 2)
  assert.equal(patchSummary.deletions, 2)
  assert.deepEqual(patchSummary.files.map(f => [f.name, f.additions, f.deletions]), [
    ['ChatMessage.jsx', 1, 1],
    ['chat.css', 1, 1]
  ])
})

test('glob 多路径分号参数不误判 #L1-limit 行号、过滤通配符路径，且子代理 task 默认展开显示发配提示词', () => {
  const globArgs = {
    gitignore: false,
    hidden: true,
    i: '查找仓库说明文件',
    limit: 100,
    path: 'D:/work/sample/README*;D:/work/sample/docs/;D:/work/sample/repo/README*;D:/work/sample/repo/docs/'
  }
  const globInfo = toolSummary('glob', globArgs, { details: { count: 100 } })
  assert.equal(globInfo.range, '')
  assert.equal(globInfo.intent, '查找仓库说明文件')
  assert.deepEqual(globInfo.files, [
    'D:/work/sample/docs',
    'D:/work/sample/repo/docs'
  ])
  assert.equal(globInfo.matches, 100)

  const globMsg = { role: 'assistant', content: [{ type: 'toolCall', id: 'g1', name: 'glob', arguments: globArgs }] }
  const globRes = new Map([['g1', { role: 'toolResult', toolCallId: 'g1', toolName: 'glob', details: { count: 100 }, content: 'ok' }]])
  const globHtml = renderToStaticMarkup(createElement(ChatMessage, { message: globMsg, resultMap: globRes }))
  assert.doesNotMatch(globHtml, /#L1-100/)
  assert.match(globHtml, /查找仓库说明文件/)
  assert.match(globHtml, /等 2 处/)
  assert.match(globHtml, /100 项结果/)

  const taskCall = {
    type: 'toolCall',
    id: 'task_1',
    name: 'task',
    arguments: {
      context: 'Explain how the sample app caches responses in the browser and on the server.',
      tasks: [
        { i: '检查浏览器缓存', name: 'BrowserCache', agent: 'scout', task: '# Target\nD:/work/sample/web/\n# Change\nIdentify the cache expiration rules.' },
        { i: '检查服务端缓存', name: 'ServerCache', agent: 'scout', task: '# Target\nD:/work/sample/server/app.py' }
      ]
    }
  }
  const taskRes = new Map([['task_1', {
    role: 'toolResult',
    toolCallId: 'task_1',
    toolName: 'task',
    content: [{ type: 'text', text: 'Spawned agent `BrowserCache` (job `BrowserCache`)\nSpawned agent `ServerCache` (job `ServerCache`)' }],
    details: { progress: [{ id: 'BrowserCache', agent: 'scout' }, { id: 'ServerCache', agent: 'scout' }] }
  }]])
  const taskHtml = renderToStaticMarkup(createElement(ChatMessage, {
    message: { role: 'assistant', content: [taskCall] },
    resultMap: taskRes,
    openTab: () => {}
  }))
  assert.match(taskHtml, /已启动 2 个子代理/)
  assert.match(taskHtml, /BrowserCache（检查浏览器缓存）/)
  assert.match(taskHtml, /共享背景提示词/)
  assert.match(taskHtml, /Identify the cache expiration rules/)
  assert.match(taskHtml, /查看子代理/)
})

test('多行公式在逐字输出和历史回复中都只在闭合后排版', () => {
  const formulas = [String.raw`\frac{330}{2918.64}=\boxed{0.1131}`,
    String.raw`2918.64+114\times7.18=3737.16`, String.raw`\frac{330}{3737.16}=\boxed{0.0883}`]
  const content = formulas.map(tex => `\\[\n${tex}\n\\]`).join('\n\n')
  const render = stream()
  for (let i = 1; i <= content.length; i++) {
    const text = content.slice(0, i)
    const html = render({type:'text',text})
    assert.equal((html.match(/class="katex-display"/g) || []).length, text.split('\\]').length - 1, text)
  }
  const html = renderToStaticMarkup(createElement(ChatMessage, {message:{role:'assistant',content}}))
  assert.deepEqual(Array.from(html.matchAll(/<annotation encoding="application\/x-tex">(.*?)<\/annotation>/g), m => m[1]), formulas)
  assert.equal(html.match(/class="mfrac"/g).length, 2)
  assert.equal(html.match(/class="katex-stretchy fbox"/g).length, 2)
})

test('四种定界符支持上下标、引用、多行、表格和不完整输入', () => {
  const render = stream()
  const source = '行内 $a_i*b_i$ 和 \\(x^2\\)\r\n\r\n> $$\r\n> x+y\r\n> $$\r\n\r\n\\[z\\]'
  const html = render({type:'text',text:source})
  assert.equal(html.match(/class="math-inline"/g).length, 2)
  assert.equal(html.match(/class="math-display"/g).length, 2)
  assert.match(html, /<blockquote>.*katex-display/s)
  assert.match(render({type:'text',text:'| 公式 |\n|---|\n| $x$ |'}), /<td>.*math-inline/s)
  for (const text of ['\\[\n\\frac{a_i}{', '\\(x_1 + x_2', '$$\nx^2\n$', '$$\nx^2', '$x^2']) {
    const partial = render({type:'text',text})
    assert.doesNotMatch(partial, /class="katex"/)
    assert.ok(partial.includes(text), text)
  }
})

test('金额、转义、代码、未知命令和不受信任的 HTML 保持安全', () => {
  const render = stream()
  const text = '报价 $33 到 $100、$20.50，$x$。\\$y\\$。`$z$`\n\n```latex\n\\[\\frac{1}{2}\\]\n```'
  const html = render({type:'text',text})
  assert.match(html, /报价 \$33 到 \$100、\$20.50，<span class="math-in-text" data-math-source="\$x\$">/)
  assert.match(html, /title="复制公式（LaTeX）"/)
  assert.equal(html.match(/class="katex"/g).length, 1)
  assert.match(html, /\$y\$。<code>\$z\$<\/code>/)
  assert.ok(html.includes('\\[\\frac{1}{2}\\]'))
  const invalid = render({type:'text',text:String.raw`\[\unknown{<script>}\] $\href{https://example.org}{link}$ $\includegraphics{x}$`})
  assert.ok(invalid.includes('\\[\\unknown{&lt;script&gt;}\\]'))
  assert.doesNotMatch(invalid, /<script|<a |<img /)
})
