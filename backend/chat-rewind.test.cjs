'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')

const image = { type: 'image', mimeType: 'image/png', data: 'private-image' }
const text = '第一段\n第二段'
const question = { role: 'user', timestamp: 17, content: [{ type: 'text', text: '第一段' }, image, { type: 'text', text: '第二段' }] }
const target = { role: 'user', timestamp: 17, text }
const review = { ids: ['file'], token: 'revision' }
const answer = { role: 'assistant', timestamp: 18, content: '回答', stopReason: 'stop' }
const branch = { id: 'new', sid: 'new', cwd: 'project', file: 'new.jsonl', title: '原会话 · 分支', source: 'omp', parent: 'source', projectId: 'p', updated: 42 }

async function fixture(result = { sessionId: 'source' }) {
  const { rewindChat } = await import('../src/chatRewind.mjs')
  const calls = [], events = [], notices = [], forks = [], tabs = []
  const drafts = new Map()
  const store = { messages: [question], pending: [] }
  const entry = { id: 'worker', sid: 'source', cwd: 'project', store, views: new Set() }
  const api = {
    async call(method, args) {
      calls.push([method, args])
      if (args.cmd?.type === 'prompt') return api.send?.()
      return typeof result === 'function' ? result(store) : result
    },
    emit(event) { events.push(event) }
  }
  const ui = { toast: value => notices.push(value), onFork: data => forks.push(data), openTab: tab => tabs.push(tab) }
  const context = { api, entry, drafts, ui, title: '原会话', current: () => true, messageText: m => m === question ? text : m.content }
  const run = (action, message = question, review) => rewindChat(context, message, action, review)
  return { calls, events, notices, forks, tabs, drafts, store, entry, api, context, run }
}

test('延迟提问只补到选中页，两处分屏共用一次定位，图片仅回填草稿', async () => {
  const f = await fixture({ sessionId: 'source', editorText: '可编辑原文' })
  const preview = { role: 'user', timestamp: 17, deferred: true, content: '预览' }
  f.store.messages = [null, preview]
  const pages = []
  f.store.history = { async ensure(index) { pages.push(index); f.store.messages[index] = question } }
  const paints = [[], []]
  for (const pane of paints) f.entry.views.add({ repaint: () => pane.push(f.store.moving) })
  await Promise.all([f.run('edit', preview), f.run('retry')])
  await f.run('edit') // The old pane is still visible before reload is delivered.
  assert.deepEqual(pages, [1])
  for (const pane of paints) {
    assert.match(pane[0], /读取/)
    assert.ok(pane.some(status => /回退/.test(status)))
    assert.match(pane.at(-1), /更新/)
    assert.ok(pane.every(Boolean))
  }
  assert.deepEqual(f.calls, [['rpc', { id: 'worker', cmd: { type: 'forge_rewind', sid: 'source', action: 'edit', target } }]])
  assert.deepEqual(f.events, [{ type: 'reload', id: 'worker', rewind: true }])
  assert.deepEqual(f.drafts.get('source'), { text: '可编辑原文', images: [image] })
})

test('回复后回退只发出一次导航，保留手写草稿且不提交私有内容', async () => {
  const f = await fixture({ sessionId: 'source', editorText: '不应回填' })
  const reply = { ...answer, content: [{type:'text',text:'回答'}, {type:'text',text:'隐藏',private:true}] }
  f.store.messages.push(reply, {role:'compactionSummary'}, {...question, deferred:true, hidden:true, turn:true}, answer)
  const draft = {text:'未发出'}
  f.drafts.set('source', draft)
  await f.run('after', reply)
  assert.deepEqual(f.calls, [['rpc', { id:'worker', cmd:{type:'forge_rewind',sid:'source',action:'after',
    target:{role:'assistant',timestamp:18,text:'回答'}} }]])
  assert.deepEqual(f.events, [{type:'reload',id:'worker',rewind:true}])
  assert.equal(f.drafts.get('source'), draft)
})

test('回复后回退拒绝中间回复、恢复文件、忙碌和角色错配，取消不重载', async () => {
  const f = await fixture({cancelled:true})
  f.store.messages.push(answer, {...answer,timestamp:19})
  await f.run('after', answer)
  f.store.messages.pop()
  await f.run('after', answer, review)
  await f.run('after', question)
  await f.run('retry', answer)
  f.store.busy = true
  await f.run('after', answer)
  assert.deepEqual(f.calls, [])
  f.store.busy = false
  await f.run('after', answer)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.events, [])
  assert.ok(!f.store.moving)
})

test('重新生成先回退再发送一次原提问和图片，成功时不动已有草稿，发送失败则回填', async () => {
  for (const failure of [false, true]) {
    const f = await fixture(store => {
      store.busy = true // The rewind busy notification is still visible on receipt.
      return {sessionId:'source', ...(failure ? {retryError:'拒绝接收'} : {resubmitted:true})}
    })
    const previous = { text: '另一个草稿' }
    f.drafts.set('source', previous)
    await f.run('retry')
    assert.deepEqual(f.calls, [
      ['rpc', { id: 'worker', cmd: { type: 'forge_rewind', sid: 'source', action: 'retry', target, images: [image] } }]
    ])
    assert.deepEqual(f.events, [{ type: 'reload', id: 'worker', rewind: true }])
    assert.deepEqual(f.drafts.get('source'), failure ? { text, images: [image] } : previous)
    if (failure) assert.match(f.notices[0], /重新生成失败.*拒绝接收/)
    else assert.deepEqual(f.notices, [])
  }
})

test('旧后台拒绝新操作时不退回编辑，也不重放无确认的请求', async () => {
  const old = await fixture(() => { throw Error('无效的回退目标') })
  await old.run('retry')
  assert.match(old.notices[0], /完整重启/)
  assert.equal(old.calls.length, 1)
  assert.equal(old.drafts.size, 0)
  assert.deepEqual(old.events, [])
  const missing = await fixture()
  await missing.run('retry')
  assert.equal(missing.calls.length, 1)
  assert.match(missing.notices[0], /未收到重新发送的确认/)
})

test('文件恢复成功后只向原进程和原轮次重新发送一次', async () => {
  const expected = {id:'worker',sid:'source',pid:42,turn:9}
  const f = await fixture(store => {
    store.busy = true
    return {sessionId:'source', restored:1, expected}
  })
  f.api.send = () => { assert.match(f.store.moving, /重新发送/) }
  await f.run('retry', question, review)
  assert.deepEqual(f.calls, [
    ['applyRewind', {id:'worker',sid:'source',timestamp:17,retry:true,...review}],
    ['rpc', {id:'worker',expected,cmd:{type:'prompt',message:text,images:[image]}}]
  ])
  assert.equal(f.drafts.size, 0)
})

test('取消、定位失败或会话不符都不重发、不覆盖草稿、不切换窗口', async () => {
  for (const result of [{ cancelled: true }, { sessionId: 'other' }, {}, Error('找不到提问')]) {
    const f = await fixture(result)
    if (result instanceof Error) f.api.call = async () => { throw result }
    await f.run('retry')
    assert.equal(f.calls.some(([, arg]) => arg.cmd.type === 'prompt'), false)
    assert.equal(f.notices.length, 1)
    assert.equal(f.drafts.size, 0)
    assert.deepEqual(f.events, [])
    assert.ok(!f.store.moving)
  }
})

test('连接在回退后已更换时不向新会话发送或重载，原会话可取回纯图片提问', async () => {
  const f = await fixture({sessionId:'source',retryError:'进程已变化'})
  const message = { role: 'user', timestamp: 19, content: [image] }
  f.store.messages = [message]
  f.context.messageText = () => ''
  f.context.current = () => !f.calls.length
  await f.run('retry', message)
  assert.deepEqual(f.calls, [['rpc', { id: 'worker', cmd: { type: 'forge_rewind', sid: 'source', action: 'retry', target: { role: 'user', timestamp: 19, text: '' }, images: [image] } }]])
  assert.deepEqual(f.drafts.get('source'), { text: '', images: [image] })
  assert.deepEqual(f.events, [])
})

test('忙时从已保存的提问和完整回复独立分支，流式消息与原草稿不变，重复点击只建一份', async () => {
  for (const message of [question, answer, { ...answer, stopReason: 'end_turn' }]) {
    const f = await fixture(branch)
    const next = { ...question, timestamp: 19 }, partial = { ...answer, timestamp: 20 }
    const messages = [question, message === question ? answer : message, next, partial]
    const streaming = new Map([['partial', 3]])
    Object.assign(f.store, { messages, streaming, busy: true, pending: [{ id: 'dialog' }] })
    const original = { text: '手写草稿' }
    f.drafts.set('source', original)
    const first = f.run('fork', message)
    assert.ok(f.store.forking && !f.store.moving)
    await Promise.all([first, f.run('fork', message), f.run('edit'), f.run('retry')])
    assert.deepEqual(f.calls, [['forkConversation', { id: 'worker', sid: 'source', title: branch.title,
      target: message === question ? target : { role: 'assistant', timestamp: 18, text: '回答' } }]])
    assert.deepEqual(f.forks, [branch])
    assert.equal(f.drafts.get('source'), original)
    assert.deepEqual(f.drafts.get('new'), message === question ? { text, images: [image] } : undefined)
    assert.equal(f.store.messages.at(-1), partial)
    assert.equal(f.store.streaming.get('partial'), 3)
    assert.ok(f.store.busy && !f.store.forking)
    assert.deepEqual(f.events, [])
  }
})

test('离线分支只读取源历史，纯图片与私有内容分开处理', async () => {
  const f = await fixture(branch)
  const preview = { role: 'user', timestamp: 17, turn: true, hidden: true, deferred: true, content: '预览' }
  f.entry.offline = true
  f.context.activate = () => assert.fail('不应启动源会话')
  f.store.messages = [preview]
  f.store.history = { async ensure(i) {
    f.store.messages[i] = { role: 'user', timestamp: 17, content: [image, { ...image, private: true }, { type: 'text', hidden: true, text: '私有' }] }
  } }
  await f.run('fork', preview)
  assert.deepEqual(f.calls, [['forkConversation', { id: 'worker', sid: 'source', title: branch.title, target: { ...target, text: '' } }]])
  assert.deepEqual(f.forks, [branch])
  assert.deepEqual(f.drafts.get('new'), { text: '', images: [image] })
  assert.deepEqual(f.events, [])
})

test('未完成、工具、评论、无效和非本历史目标均不能分支', async () => {
  for (const message of [
    { ...answer, stopReason: undefined }, { ...answer, stopReason: 'aborted' }, { ...answer, stopReason: 'error' },
    { ...answer, errorMessage: '网络错误' }, { ...answer, phase: 'commentary' },
    { ...answer, content: [{ type: 'text', text: '说明', textSignature: '{"phase":"commentary"}' }] },
    { ...answer, content: [{ type: 'text', text: '说明' }, { type: 'toolCall' }] },
    { ...question, timestamp: NaN }, { ...question, attribution: 'agent' }, { ...question, hidden: true },
    { ...question, content: '' }, { ...question, role: 'custom' }
  ]) {
    const f = await fixture(branch)
    f.store.messages = [message]
    await f.run('fork', message)
    assert.deepEqual(f.calls, [])
    assert.equal(f.drafts.size, 0)
  }
  const f = await fixture(branch)
  f.store.messages = [question, answer]
  f.store.streaming = new Map([['partial', 1]])
  await f.run('fork', answer)
  await f.run('fork', { ...question })
  f.store.streaming.clear()
  f.store.messages.push({ ...answer, timestamp: 19 })
  await f.run('fork', answer)
  assert.deepEqual(f.calls, [])
})

test('分支接口不可用或复用原标识时不切换、不回退到源进程命令', async () => {
  for (const row of [{ ...branch, sid: 'source' }, { ...branch, id: 'worker' }, { ...branch, file: '' }, null]) {
    const f = await fixture(row || (() => { throw Error('未知操作 forkConversation') }))
    await f.run('fork')
    assert.deepEqual(f.forks, [])
    assert.equal(f.drafts.size, 0)
    assert.deepEqual(f.calls.map(([method]) => method), ['forkConversation'])
    assert.deepEqual(f.events, [])
    assert.ok(!f.store.forking)
    if (!row) assert.match(f.notices[0], /完整重启/)
  }
})

test('离线回退在连接前锁住分屏，接入已忙进程时不发送且解除原锁', async () => {
  for (const busy of [true, false]) {
    const f = await fixture()
    f.entry.offline = true
    const live = { ...f.entry, offline: false, store: { pending: [], messages: [question], busy }, views: new Set() }
    let activations = 0
    f.context.activate = async () => { activations++; return live }
    f.context.current = entry => entry === live
    const first = f.run('edit')
    assert.match(f.store.moving, /连接/)
    await Promise.all([first, f.run('retry'), f.run('fork')])
    assert.equal(activations, 1)
    assert.equal(f.calls.length, busy ? 0 : 1)
    assert.equal(f.events.length, busy ? 0 : 1)
    assert.equal(!!f.store.moving, !busy)
    assert.equal(!!live.store.moving, !busy)
  }
})

test('任务运行、等待回复、恢复和排队时不允许原地回退或重发', async () => {
  for (const state of [{ busy: true }, { awaiting: true }, { recovery: { busy: true } }, { queue: { followUp: ['下一条'] } }]) {
    const f = await fixture()
    Object.assign(f.store, state)
    await f.run('edit')
    await f.run('retry')
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.events, [])
  }
})

test('文件恢复失败时只重新载入已回退的会话，保留提问供编辑', async () => {
  const f = await fixture({ restoreError: '文件已变化' })
  await f.run('retry', question, review)
  assert.deepEqual(f.calls, [['applyRewind', { id: 'worker', sid: 'source', timestamp: 17, retry: true, ...review }]])
  assert.deepEqual(f.drafts.get('source'), { text, images: [image] })
  assert.equal(f.tabs[0].kind, 'changes')
  assert.deepEqual(f.events, [{ type: 'reload', id: 'worker', rewind: true }])
})
