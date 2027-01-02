'use strict'
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {once} = require('node:events')
const {Worker, isMainThread, parentPort} = require('node:worker_threads')
const {registerTopicAccess} = require('./forge-topic-access.mjs')

function session(request) {
  const hooks = {}, ctx = {agent:{kind:request?'main':'sub'},sid:randomUUID()}
  ctx.sessionManager = {getSessionId:()=>ctx.sid}
  registerTopicAccess({on(event,fn){hooks[event]=fn}},request)
  hooks.session_start({},ctx)
  return {ctx,call:(toolName,input)=>hooks.tool_call({toolName,input},ctx),spawn:()=>hooks.before_subagent_spawn({},ctx),
    switch(){ctx.sid=randomUUID();hooks.session_switch({},ctx)}, close(){hooks.session_shutdown({},ctx)}}
}

if (!isMainThread) {
  const child = session()
  parentPort.on('message',async tool=>parentPort.postMessage(await child.call(tool)))
} else {
  const test = require('node:test')
  test('工程只读在执行前拦截命令、未知插件和子代理，查阅和话题操作无需权限往返',async t=>{
    let calls = 0
    const main = session(async (ctx,payload)=>{
      calls++
      assert.equal(ctx,main.ctx)
      assert.deepEqual(payload,{action:'topic',topic:{op:'access'}})
      return {grouped:true,write:false,profile:'advisor'}
    })
    t.after(main.close)
    for (const tool of ['read','glob','grep','web_search','wait','forge_audio_read','forge_video_read','video_read','forge_workspace','forge_skill_status','forge_recall'])
      assert.equal(await main.call(tool),undefined)
    for (const topicOp of ['get','permissions','history','note','respond'])
      assert.equal(await main.call('forge_chat',{action:'topic',topicOp}),undefined)
    assert.equal(calls,0)
    for (const tool of ['write','edit','apply_patch','bash','shell','eval','lsp','task','fuse_dispatch','fuse_deliver','mcp__vault__write','mcp__media__video_read','other_plugin']) {
      const decision = await main.call(tool,{path:'agent://Worker'})
      assert.equal(decision.block,true)
      assert.match(decision.reason,/工程只读/)
    }
    assert.equal((await main.spawn()).block,true)
  })

  test('已有子代理随父对话入组、授权、收回及离组，无权或断线时不沿用上次放行',async t=>{
    let access = {grouped:false,write:true}, calls = 0
    const main = session(async ctx=>{
      calls++
      assert.equal(ctx,main.ctx)
      if (!access) throw Error('offline')
      return access
    })
    const child = session()
    t.after(()=>{child.close();main.close()})
    assert.deepEqual(await Promise.all([main.call('bash'),child.call('edit')]),[undefined,undefined])
    assert.equal(calls,1)
    access = {grouped:true,write:false}
    assert.equal((await child.call('eval')).block,true)
    access = {grouped:true,write:true}
    assert.equal(await child.call('write'),undefined)
    for (access of [{grouped:true,write:false},null,{write:true},{grouped:true,write:'true'}]) {
      assert.equal((await child.call('edit')).block,true)
      assert.equal(await child.call('read'),undefined)
    }
    access = {grouped:false,write:true}
    assert.equal(await child.call('bash'),undefined)
    main.close()
    assert.equal((await child.call('write')).block,true)
  })

  test('切换时丢弃未完成的放行，旧子代理不能借用新会话的权限',async t=>{
    const pending = Promise.withResolvers()
    let answer = pending.promise
    const main = session(async()=>answer), child = session()
    t.after(()=>{child.close();main.close()})
    const old = main.call('edit')
    main.switch()
    answer = {grouped:true,write:true}
    pending.resolve(answer)
    assert.equal((await old).block,true)
    assert.equal((await child.call('write')).block,true)
    assert.equal(await main.call('bash'),undefined)
  })

  test('独立线程子代理只通过原父会话检查，换会话不能继续写', {timeout:7000},async t=>{
    let write = false
    const main = session(async()=>({grouped:true,write}))
    const thread = new Worker(__filename)
    t.after(async()=>{await thread.terminate();main.close()})
    const call = async()=>{
      const response = once(thread,'message')
      thread.postMessage('bash')
      return (await response)[0]
    }
    assert.match((await call()).reason,/工程只读/)
    write = true
    assert.equal(await call(),undefined)
    main.switch()
    assert.equal((await call()).block,true)
  })

  test('旧后台不拦截普通会话，新后台通过私有管道阻止只读目标接收直派', {timeout:7000},async t=>{
    const sid = randomUUID(), connected = Promise.withResolvers(), requests = []
    const host = {sid,fuseRequest:async()=>({enabled:false}),chatRequest(payload,id){
      requests.push({payload,id})
      return {grouped:true,write:false}
    }}
    const jobs = await require('./job-bridge.cjs')(host,event=>{
      if (event.type==='jobs') connected.resolve()
    })
    const keys = ['FORGE_JOB_PIPE','FORGE_TOPIC_ACCESS','FORGE_FUSE_HOST','FORGE_DEFAULT_EFFORT']
    const previous = keys.map(key=>process.env[key])
    t.after(()=>{
      jobs.close()
      keys.forEach((key,i)=>{if (previous[i]===undefined) delete process.env[key];else process.env[key]=previous[i]})
    })
    for (const key of keys) delete process.env[key]
    process.env.FORGE_JOB_PIPE = jobs.pipe
    // Use the native-mode path without chat/Fuse tools. Node lacks FOMP's
    // virtual registry, but the job pipe and its dispatch handler are real.
    const registry = require('node:module').registerHooks({resolve(specifier,context,next){
      if (specifier !== '@oh-my-pi/pi-coding-agent/tools/registry') return next(specifier,context)
      return {shortCircuit:true,url:'data:text/javascript,export const BUILTIN_TOOLS={},HIDDEN_TOOLS={}'}
    }})
    let register
    try { register = require('./forge-jobs.ts').default } finally { registry.deregister() }
    const field = {}
    for (const key of ['object','array','enum','string','number','int','positive','nonnegative','optional','min']) field[key] = ()=>field
    const ctx = {agent:{kind:'main'},sessionManager:{getSessionId:()=>sid},
      getAsyncJobSnapshot:()=>({recent:[],running:[]}),setInterval(){},setTimeout,clearTimer:clearTimeout}
    function worker() {
      const hooks = {}
      register({zod:field,registerTool(){},registerCommand(){},on(event,fn){(hooks[event]??=[]).push(fn)}})
      return async (event,input={})=>{
        for (const hook of hooks[event]) {
          const result = await hook(input,ctx)
          if (result?.block) return result
        }
      }
    }
    const old = worker()
    assert.equal(await old('tool_call',{toolName:'bash'}),undefined)
    process.env.FORGE_TOPIC_ACCESS = '1'
    const run = worker()
    t.after(()=>run('session_shutdown'))
    await run('session_start')
    await connected.promise
    assert.equal((await run('tool_call',{toolName:'bash'})).block,true)
    await assert.rejects(jobs.chatTask({ticket:randomUUID()}),/工程只读/)
    assert.deepEqual(requests,Array(2).fill({payload:{action:'topic',topic:{op:'access'}},id:sid}))
  })
}
