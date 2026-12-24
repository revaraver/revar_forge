'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')

const image = { type: 'image', mimeType: 'image/png', data: 'private-image' }
const text = '第一段\n第二段'
const question = { role: 'user', timestamp: 17, content: [{ type: 'text', text: '第一段' }, image, { type: 'text', text: '第二段' }] }
const target = { role: 'user', timestamp: 17, text }
const review = { ids: ['file'], token: 'revision' }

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
  const context = { api, entry, drafts, ui, current: () => true, messageText: m => m === question ? text : m.content }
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
  for (const pane of paints) f.entry.views.add({ repaint: () => pane.push(!!f.store.moving) })
  await Promise.all([f.run('edit', preview), f.run('retry')])
  assert.deepEqual(pages, [1])
  assert.deepEqual(paints, [[true, false], [true, false]])
  assert.deepEqual(f.calls, [['rpc', { id: 'worker', cmd: { type: 'forge_rewind', sid: 'source', action: 'edit', target } }]])
  assert.deepEqual(f.events, [{ type: 'reload', id: 'worker', rewind: true }])
  assert.deepEqual(f.drafts.get('source'), { text: '可编辑原文', images: [image] })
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
  f.context.messageText = () => ''
  f.context.current = () => !f.calls.length
  await f.run('retry', message)
  assert.deepEqual(f.calls, [['rpc', { id: 'worker', cmd: { type: 'forge_rewind', sid: 'source', action: 'retry', target: { role: 'user', timestamp: 19, text: '' }, images: [image] } }]])
  assert.deepEqual(f.drafts.get('source'), { text: '', images: [image] })
  assert.deepEqual(f.events, [])
})

test('独立分支使用返回的新会话，助手消息不写草稿，拒绝复用原会话', async () => {
  for (const message of [question, { role: 'assistant', timestamp: 18, content: '回答' }]) {
    const f = await fixture({ sessionId: 'new', sessionName: '原会话' })
    await f.run('fork', message)
    assert.deepEqual(f.forks, [{ sid: 'new', cwd: 'project', title: '原会话 · 分支' }])
    assert.equal(f.drafts.has('source'), false)
    assert.deepEqual(f.drafts.get('new'), message === question ? { text, images: [image] } : undefined)
    assert.deepEqual(f.calls.map(([, { id, cmd }]) => [id, cmd.type, cmd.action]), [
      ['worker', 'forge_rewind', 'fork'], ['new', 'set_session_name', undefined]
    ])
  }
  const f = await fixture()
  await f.run('fork')
  assert.deepEqual(f.forks, [])
  assert.equal(f.drafts.size, 0)
})

test('文件恢复失败时只重新载入已回退的会话，保留提问供编辑', async () => {
  const f = await fixture({ restoreError: '文件已变化' })
  await f.run('retry', question, review)
  assert.deepEqual(f.calls, [['applyRewind', { id: 'worker', sid: 'source', timestamp: 17, retry: true, ...review }]])
  assert.deepEqual(f.drafts.get('source'), { text, images: [image] })
  assert.equal(f.tabs[0].kind, 'changes')
  assert.deepEqual(f.events, [{ type: 'reload', id: 'worker', rewind: true }])
})
