'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')

async function fixture(t, options = {}, messages = []) {
  const { createChatCache } = await import('../src/chatCache.mjs')
  let send, count = 0
  const api = {
    on(fn) { send = fn },
    async call(method, {sid}) { assert.equal(method, 'connect'); count++; return {sid,messages} }
  }
  const cache = createChatCache(api, () => ({messages:[]}), ({store}, e) => {
    if (e.type === 'rpc') store.messages.push(e.frame)
  }, options)
  t.after(() => send({type:'disconnect'}))
  const params = id => ({id, sid:id, cwd:'C:/test'})
  return { cache, send, count:()=>count, params }
}

test('同一窗口共享连接，离开后持续接收消息，后台压缩丢弃旧记录', async t => {
  const {cache, send, count, params} = await fixture(t)
  const a = params('a'), b = params('b')
  const [left, right] = await Promise.all([cache.connect(a),cache.connect(a)])
  assert.equal(count(),1)
  assert.equal(left,right)
  const close = cache.attach(left,{repaint(){}})
  const other = await cache.connect(b)
  close()
  left.store.compactionHistory = other.store.compactionHistory = {rows:[]}
  send({id:'a',type:'rpc',frame:'one'})
  send({sid:'a',type:'compaction'})
  assert.equal(left.store.compactionHistory,null)
  assert(other.store.compactionHistory)
  assert.deepEqual(other.store.messages,[])
  assert.deepEqual(cache.peek(a).store.messages,['one'])
  assert.equal(count(),2)
})

test('只淘汰最久未查看的后台会话，切换目录或 SID 不继承旧数据', async t => {
  const {cache, params} = await fixture(t,{limit:2})
  const [a,b,c,d] = ['a','b','c','d'].map(params)
  const first = await cache.connect(a)
  const close = cache.attach(first,{repaint(){}})
  await cache.connect(b); await cache.connect(c)
  cache.attach(cache.peek(b),{repaint(){}})()
  await cache.connect(d)
  assert.equal(cache.peek(a),first)
  assert(cache.peek(b));assert(!cache.peek(c))
  assert(!cache.peek({...a,cwd:'D:/other'}))
  assert(!cache.peek({...a,sid:'fork'}))
  close()
  assert(!cache.peek(b));assert(cache.peek(d))
})

test('默认保留最近使用的八个闲置会话一小时，后台消息不续期', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const {cache, params, send} = await fixture(t)
  const sessions = Array.from({length:9}, (_,i) => params(String(i)))
  const [a,b,c] = sessions
  for (const session of sessions.slice(0,8)) await cache.connect(session)
  t.mock.timers.tick(30 * 60_000)
  const first = cache.peek(a)
  assert(first)
  assert.equal(await cache.connect(a),first)
  await cache.connect(sessions[8])
  assert.equal(cache.peek(b),null)
  send({id:c.id,type:'rpc',frame:'background'})
  t.mock.timers.tick(30 * 60_000 - 1)
  assert.deepEqual(cache.peek(c).store.messages,['background'])
  t.mock.timers.tick(1)
  assert.equal(cache.peek(c),null)
  assert.equal(cache.peek(a),first)
  t.mock.timers.tick(30 * 60_000)
  assert.equal(cache.peek(a),null)
})

test('仅最后一个视图离开后开始自定义闲置期限', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const {cache, params} = await fixture(t,{ttl:100})
  const a = params('a'), entry = await cache.connect(a)
  const close = cache.attach(entry,{repaint(){}})
  const closeOther = cache.attach(entry,{repaint(){}})
  close()
  t.mock.timers.tick(200)
  assert.equal(cache.peek(a),entry)
  closeOther()
  t.mock.timers.tick(99)
  assert.equal(cache.peek(a),entry)
  t.mock.timers.tick(1)
  assert.equal(cache.peek(a),null)
})

test('后台消息增长超过文本预算时按查看顺序淘汰，挂载的大会话仍可接收事件', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const {cache, params, send} = await fixture(t,{maxBytes:100})
  const [a,b,c] = ['a','b','c'].map(params)
  const active = await cache.connect(a)
  const close = cache.attach(active,{repaint(){}})
  const append = (id, text) => send({id,type:'rpc',frame:{content:[{text}]}})
  append('a','大'.repeat(100))
  await cache.connect(b)
  await cache.connect(c)
  append('b','旧'.repeat(20))
  append('c','新'.repeat(20))
  t.mock.timers.tick(10_000)
  assert(cache.peek(b)); assert(cache.peek(c))
  append('b','增'.repeat(15))
  t.mock.timers.tick(10_000)
  assert.equal(cache.peek(b),null)
  assert(cache.peek(c))
  append('a','尾')
  assert.equal(active.store.messages.at(-1).content[0].text,'尾')
  close()
  t.mock.timers.tick(10_000)
  assert.equal(cache.peek(a),null)
  assert(cache.peek(c))
})

test('重启、分支回退、原生接管、关闭进程和断开连接后禁止复用', async t => {
  const {cache, send, params} = await fixture(t)
  const a = params('a')
  for (const event of [{type:'reload'}, {type:'nativeMode'}, {type:'workerDetached'},
    {type:'worker',closed:true}, {type:'worker',sid:'fork'}, {type:'worker',pid:2}, {type:'disconnect'}]) {
    const entry = await cache.connect(a)
    send({id:a.id,type:'worker',pid:1})
    send({id:a.id,...event})
    assert.equal(cache.peek(a),null)
    assert.notEqual(await cache.connect(a),entry)
  }
})

test('读历史期间保留流式尾段，去掉快照已包含的消息和中间增量', async t => {
  const user = {role:'user',timestamp:10}
  const {cache,send,params} = await fixture(t,{},[user])
  const pending = cache.connect(params('a'))
  const emit = (messageId,type,message) => send({type:'rpc',id:'a',frame:{messageId,type,message}})
  emit(1,'message_end',user)
  emit(2,'message_start',{role:'assistant',timestamp:11,content:''})
  emit(2,'message_update',{role:'assistant',timestamp:11,content:'first'})
  emit(2,'message_update',{role:'assistant',timestamp:11,content:'first and second'})
  const entry = await pending
  assert.deepEqual(entry.store.messages.map(f=>f.message.content),['first and second'])
})

test('重新生成的提问已在快照末尾，迟到的起止事件不重复显示，下一次相同提问仍显示', async t => {
  const user = {role:'user',timestamp:10,content:'再试一次'}
  const {cache,send,params} = await fixture(t,{},[user])
  const entry = await cache.connect(params('a'))
  const emit = (messageId,type,message) => send({type:'rpc',id:'a',frame:{messageId,type,message}})
  emit(1,'message_start',user)
  emit(1,'message_end',user)
  emit(2,'message_start',{...user,timestamp:11})
  assert.deepEqual(entry.store.messages.map(f=>f.message.timestamp),[11])
})

test('回退后分屏共享快照，补齐同一回复的末帧、工具输出与结束状态', async t => {
  const partial = {role:'assistant',timestamp:11,content:'开头',stopReason:'stop'}
  const {cache,send,params,count} = await fixture(t,{},[partial])
  const a = params('a'), old = await cache.connect(a)
  const close = cache.attach(old,{repaint(){}})
  send({type:'reload',id:a.id,rewind:true})
  const left = cache.connect({...a,existingOnly:true}), right = cache.connect({...a,existingOnly:true})
  const emit = frame => send({type:'rpc',id:a.id,frame})
  emit({type:'message_update',messageId:1,message:{...partial,content:'开头和中间'}})
  emit({type:'message_end',messageId:1,message:{...partial,content:'完整回复',stopReason:'toolUse'}})
  emit({type:'tool_stream_update',toolCallId:'call',delta:'一'})
  emit({type:'tool_stream_update',toolCallId:'call',delta:'二'})
  emit({type:'session_settled'})
  const next = await left
  assert.equal(await right,next)
  assert.equal(count(),2)
  assert.deepEqual(old.store.messages,[])
  assert.deepEqual(next.store.messages.map(f=>f.message?.content || f.delta || f.type),['完整回复','一','二','session_settled'])
  assert.equal(next.store.messages[0].type,'message_end')
  close()
  assert.equal(cache.peek(a),next)
})

test('失效前发出的慢请求不可覆盖新进程', async t => {
  const {cache, send, params} = await fixture(t)
  const a = params('a')
  const stale = cache.connect(a)
  send({id:a.id,type:'reload'})
  const next = cache.connect(a)
  await assert.rejects(stale,/会话进程已变化/)
  assert.equal(cache.peek(a),await next)
})

test('历史页复用、文件更新后重读，发送失败仍保留已打开的分页直到最后一个视图离开',async t=>{
  const {createChatCache}=await import('../src/chatCache.mjs')
  const calls=[]
  let emit
  const api={on:fn=>{emit=fn},async call(method){
    calls.push(method)
    if(method==='connect')throw Error('缺少模型')
    return {messages:[]}
  }}
  const cache=createChatCache(api,s=>s,()=>assert.fail('不应将流式消息写入历史'))
  t.after(()=>emit({type:'disconnect'}))
  const params={id:'A',sid:'A',cwd:'C:/test'},old={...params,historyFile:'journal',revision:1}
  const first=await cache.connect(old)
  assert.equal(await cache.connect(old),first)
  const entry=await cache.connect({...old,revision:2})
  assert.notEqual(entry,first)
  assert.deepEqual(calls,['offlineHistory','offlineHistory'])
  const left=cache.attach(entry,{}),right=cache.attach(entry,{})
  let released=0
  entry.store.history={release(){released++}}
  await assert.rejects(cache.connect(params),/缺少模型/)
  left();assert.equal(released,0)
  right();assert.equal(released,1)
})

test('原 OMP 无文件参数时仍只按带前缀的 ID 读取，和同 UUID 的实时会话隔离', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const {createChatCache} = await import('../src/chatCache.mjs')
  const uuid = 'baf18d71-d64e-4dc2-9ea4-317f81d14520'
  const current = {id:uuid, sid:uuid, cwd:'C:/test'}
  const legacy = {id:`legacy:${uuid}`, cwd:current.cwd}
  const calls = []
  let emit
  const cache = createChatCache({
    on(fn) { emit = fn },
    async call(method, args) {
      calls.push([method, args])
      return {sid:args.sid, messages:[method]}
    }
  }, snapshot => snapshot, (entry, event) => entry.store.messages.push(event.type))
  const live = await cache.connect(current)
  const old = await cache.connect({...legacy, existingOnly:true})
  assert.equal(old.sid, legacy.id)
  assert.equal(old.offline, true)
  assert.equal(await cache.connect({...legacy, sid:legacy.id, historyFile:'ignored'}), old)
  for (const params of [{...legacy, sid:uuid}, {...current, sid:legacy.id}, {...current, source:'omp-legacy'}]) {
    assert.equal(cache.peek(params), null)
    await assert.rejects(cache.connect(params), /标识不匹配/)
  }
  assert.deepEqual(calls, [['connect', {...current, pageHistory:true}], ['offlineHistory', {sid:legacy.id}]])
  emit({type:'rpc', id:uuid})
  emit({type:'worker', id:uuid, sid:legacy.id})
  for (const type of ['rpc','worker','workerDetached','nativeMode','reload']) emit({type, id:legacy.id})
  assert.deepEqual(live.store.messages, ['connect','rpc'])
  assert.deepEqual(old.store.messages, ['offlineHistory'])
  assert.equal(cache.peek(current), live)
  emit({type:'sessionDeleted', id:uuid})
  emit({type:'disconnect'})
  assert.equal(cache.peek(current), null)
  assert.equal(cache.peek(legacy), old)
  assert.ok(!old.store.failed)
})

test('旧历史恢复独立滚动位置，翻页和释放保留桌面令牌，过期请求不覆盖新版本', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const {createChatCache} = await import('../src/chatCache.mjs')
  const id = 'legacy:shared', params = {id, sid:id, cwd:'C:/test', historyFile:'ignored'}
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {configurable:true, value:{getItem(key) {
    assert.equal(key, `forge.chat.scroll.${id}`)
    return JSON.stringify({key:'m:1'})
  }}})
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'localStorage', saved)
    else delete globalThis.localStorage
  })
  const calls = [], releases = []
  let serial = 0
  const cache = createChatCache({
    on() {},
    async call(method, args) {
      if (method === 'releaseHistory') { releases.push(args.token); return }
      if (method === 'historyPage') {
        calls.push(args)
        return {from:args.before-1, messages:[`消息 ${args.before-1}`]}
      }
      assert.equal(method, 'offlineHistory')
      assert.deepEqual(args, {sid:id})
      const token = `legacy:page-${++serial}`
      const sessionId = serial === 3 ? 'shared' : id
      return {sid:id, state:{sessionId}, messages:[null, null, '消息 2'], structure:0, historyPage:{token, before:2}}
    }
  }, snapshot => snapshot, () => assert.fail('旧历史不应接收实时事件'), {ttl:100})
  const stale = cache.connect({...params, revision:1})
  const fresh = cache.connect({...params, revision:2})
  await assert.rejects(stale, /会话进程已变化/)
  const entry = await fresh
  const close = cache.attach(entry, {repaint(){}})
  assert.deepEqual(entry.store.messages, [null, '消息 1', '消息 2'])
  await Promise.all([entry.store.history.ensure(0), entry.store.history.ensure(0)])
  assert.deepEqual(entry.store.messages, ['消息 0', '消息 1', '消息 2'])
  assert.deepEqual(calls, [{token:'legacy:page-2', before:2}, {token:'legacy:page-2', before:1}])
  assert.deepEqual(releases, ['legacy:page-1'])
  close()
  t.mock.timers.tick(100)
  assert.deepEqual(releases, ['legacy:page-1', 'legacy:page-2'])
  await assert.rejects(cache.connect({...params, revision:3}), /标识不匹配/)
  assert.equal(cache.peek(params), null)
  assert.deepEqual(releases, ['legacy:page-1', 'legacy:page-2', 'legacy:page-3'])
})
