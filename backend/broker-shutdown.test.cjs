'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')

// Use a private module instance so no other test can see the process substitutes.
function load(file, deps) {
  const filename = require.resolve(file)
  const instance = new Module(filename, module)
  instance.require = name => Object.hasOwn(deps,name) ? deps[name] : require(name)
  instance.load(filename)
  return instance.exports
}

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'forge-shutdown-'))
  for (const key of ['HOME','USERPROFILE']) {
    const old = process.env[key]
    process.env[key] = dir
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old})
  }
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('网页服务拒绝退出时保留后台，变更和搜索并行收尾且都结束后才按顺序报告错误',async t=>{
  let ctx,refuse=true,waiting=0
  t.after(()=>ctx?.storage.close())
  const dataDir=home(t),sessions=path.join(dataDir,'sessions')
  t.mock.timers.enable({apis:['setInterval','setTimeout']})
  const changes=Promise.withResolvers(),search=Promise.withResolvers()
  const closing=job=>async()=>{waiting++;await job.promise}
  // Keep the real storage and broker dispatch, with no listening socket or child process.
  const inactive=()=>({})
  load('./daemon.cjs',{
    'node:net':{createServer:()=>({listen(){}})},'./locations.cjs':{dataDir,sessions,standalone:true},
    './workspace.cjs':context=>{ctx=context;return {liveTerminals:()=>0}},
    './omp.cjs':()=>({drain:async()=>{}}),
    './mcp-services.cjs':{createManager:()=>({async close(){if(refuse)throw Error('网页服务正在切换')}})},
    './changes.cjs':()=>({close:closing(changes)}),
    './conversation-search.cjs':{createConversationSearch:()=>({close:closing(search)})},
    './compactions.cjs':inactive,'./history.cjs':inactive,'./services.cjs':inactive,'./agy.cjs':{},
    './memo.cjs':inactive,'./scopes.cjs':inactive,'./plugins.cjs':inactive,'./sidecars.cjs':inactive
  })
  await ctx.storage.ready
  await assert.rejects(ctx.call('shutdown'),/网页服务正在切换/)
  assert.equal(waiting,0)
  assert.equal(ctx.isShuttingDown(),false)
  refuse=false
  const result=assert.rejects(ctx.call('shutdown'),/变更记录关闭失败/)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(waiting,2)
  search.reject(Error('搜索关闭失败'))
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(ctx.isShuttingDown(),true)
  changes.reject(Error('变更记录关闭失败'))
  await result
  assert.equal(ctx.isShuttingDown(),false)
  assert.equal((await ctx.call('refreshConversationStorage')).mode,'sqlite')
})

test('原生终端只停止匹配的 PTY，收到 exit 后才释放终端和原生模式', async t=>{
  const mode = {id:'a',key:'mode-1',cwd:home(t)}
  const modes = new Map([[mode.id,mode]])
  let exit, kills=0
  const pty = {pid:17,onExit(fn){exit=fn},onData(){},kill(){kills++}}
  const ws = load('./workspace.cjs',{'node-pty':{spawn:()=>pty}})({broadcast(){},modes})
  ws.termOpen(mode,{})
  assert.throws(()=>ws.termClose({...mode,expectedPid:18}),/变化/)
  assert.equal(kills,0)
  const closing = ws.termClose({...mode,expectedPid:17})
  const repeated = ws.termClose(mode)
  assert.equal(kills,1)
  assert.equal(await Promise.race([closing,Promise.resolve('waiting')]),'waiting')
  assert.deepEqual(ws.terminals(),[{id:'a',key:'mode-1',pid:17}])
  assert.equal(ws.liveTerminals(),1)
  assert.equal(modes.size,1)
  assert.throws(()=>ws.termOpen(mode),/正在关闭/)
  exit({exitCode:0})
  await Promise.all([closing,repeated])
  assert.equal(ws.liveTerminals(),0)
  assert.equal(modes.size,0)
})

async function worker(cwd, {platform='win32', startupExit}={}) {
  const id='a', sid='s'
  let stopping=false, kills=0, closed
  const child=Object.assign(new EventEmitter(),{
    pid:33,stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),
    kill(){kills++;this.killed=true;return true}
  })
  const frame = value=>child.stdout.write(JSON.stringify(value)+'\n')
  child.stdin.on('data',chunk=>{
    const {id,type:command}=JSON.parse(chunk)
    const data=command==='get_state'?{sessionId:sid,isSettled:true}:command==='get_messages'?{messages:[]}:{}
    queueMicrotask(()=>frame({type:'response',id,command,success:true,data}))
  })
  const api=load('./omp.cjs',{
    'node:process':{platform},
    'node:child_process':{
      execFile(...args){args.at(-1)(null,{stdout:'{"held":[],"unknown":[]}'})},
      spawn(){queueMicrotask(()=>startupExit ? child.emit('close',startupExit) : frame({type:'ready'}));return child}
    },
    './scopes.cjs':{resolve:()=>({}),args:()=>[]},
    './plugins.cjs':{workerOptions:()=>({args:[],env:{}})},
    './job-bridge.cjs':()=>({close(){}})
  })({broadcast(event){if(event.type==='worker' && event.closed)closed=event},dataDir:cwd,modes:new Map(),isShuttingDown:()=>stopping})
  const connect=()=>api.connect({id,sid,cwd})
  await connect()
  const expected={id,sid,pid:child.pid}
  const abort=()=>api.rpc({id,expected,cmd:{type:'abort_and_restore_queue'}})
  const close=(code,signal)=>{child.emit('close',code,signal);return closed}
  return {api,child,frame,connect,expected,abort,close,kills:()=>kills,stopping:v=>{stopping=v}}
}

test('Windows 在排空之前终止空闲进程时正常关闭，排空中收到关机状态也可完成', async t=>{
  const cwd=home(t)
  const idle=await worker(cwd)
  const event=idle.close(1073807364)
  assert.equal(event.error,undefined)
  assert.deepEqual(idle.api.shutdownWorkers(),[])
  for(const code of [0xc00002eb | 0,0xc00002fe]) {
    const {api,close,stopping}=await worker(cwd)
    stopping(true)
    const drained=api.drain()
    assert.equal(close(code).error,undefined)
    await drained
  }
})

test('Windows 终止忙态进程或打断尚未响应的只读 RPC 时保留中断错误', async t=>{
  const cwd=home(t)
  const busy=await worker(cwd)
  busy.frame({type:'agent_start'})
  const event=busy.close(1073807364)
  assert.equal(event.failureKind,'interrupted')
  assert.equal(event.error,'OMP 进程已退出 (1073807364)')

  const admitting=await worker(cwd)
  const prompt=admitting.api.rpc({id:admitting.expected.id,cmd:{type:'prompt',message:'new'}})
  assert.equal(admitting.close(1073807364).failureKind,'interrupted')
  await assert.rejects(prompt,/1073807364/)

  const {api,child,expected,close}=await worker(cwd)
  child.stdin.removeAllListeners('data')
  child.stdin.once('data',()=>assert.equal(close(1073807364).failureKind,'interrupted'))
  await assert.rejects(api.rpc({id:expected.id,cmd:{type:'get_state'}}),/1073807364/)
})

test('空闲进程的 Windows 终止码不能掩盖传输错误、持久化错误、标准错误或残帧', async t=>{
  const cwd=home(t)
  const transport=await worker(cwd)
  transport.child.stdout.emit('error',Error('读取失败'))
  assert.equal(transport.close(1073807364).error,'读取失败')
  const persistence=await worker(cwd)
  persistence.frame({type:'notice',source:'session-persistence',level:'error',message:'保存失败'})
  assert.equal(persistence.close(1073807364).error,'保存失败')
  const diagnostic=await worker(cwd)
  diagnostic.child.stderr.write('异常退出\n')
  assert.equal(diagnostic.close(1073807364).error,'异常退出')
  const partial=await worker(cwd)
  partial.child.stdout.write('{')
  assert.equal(partial.close(1073807364).error,'OMP RPC 帧传输未完成')
})

test('保留启动失败、非 Windows 退出、崩溃、Ctrl+C 和信号错误', async t=>{
  const cwd=home(t)
  await assert.rejects(worker(cwd,{startupExit:1073807364}),/1073807364/)
  const other=await worker(cwd,{platform:'linux'})
  assert.match(other.close(1073807364).error,/1073807364/)
  for(const [code,signal] of [[1],[0xc0000005],[0xc000013a],[null,'SIGKILL']]) {
    const {close}=await worker(cwd)
    const event=close(code,signal)
    assert.equal(event.failureKind,'execution')
    assert.equal(event.error,`OMP 进程已退出 (${signal || code})`)
  }
})

test('排空接管原有 release，取消超时后不自动强杀或重连，必须等到 close', async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {api,child,connect,expected,kills,stopping}=await worker(home(t))
  const release=api.release(expected)
  const reconnect=assert.rejects(connect(),/关闭/)
  stopping(true)
  const drain=api.drain()
  stopping(false)
  t.mock.timers.tick(36000)
  assert.equal(kills(),0)
  const [closing]=api.shutdownWorkers()
  assert.equal(closing.closing,true)
  assert.equal(closing.forceable,true)
  await assert.rejects(api.forceWorker({...expected,pid:34}),/变化/)
  assert.equal(kills(),0)
  child.exitCode=0
  child.emit('exit',0)
  assert.equal(api.shutdownWorkers()[0].forceable,false)
  assert.equal(await Promise.race([drain,Promise.resolve('waiting')]),'waiting')
  child.emit('close',0)
  await Promise.all([release,reconnect,drain])
  assert.deepEqual(api.shutdownWorkers(),[])
})

test('忙时拒绝退出，确认中断后出现新工作则旧强关授权失效', async t=>{
  const {api,child,frame,expected,abort,kills,stopping}=await worker(home(t))
  frame({type:'agent_start'})
  stopping(true)
  await assert.rejects(api.drain(),/任务/)
  stopping(false)
  await assert.rejects(api.forceWorker(expected),/变化/)
  await abort()
  assert.equal(api.shutdownWorkers()[0].forceable,true)
  const [preview]=api.shutdownWorkers()
  const prompt=api.rpc({id:expected.id,cmd:{type:'prompt',message:'new'}})
  await assert.rejects(api.forceWorker(expected),/变化/)
  await prompt
  await assert.rejects(api.rpc({id:expected.id,expected:preview,cmd:{type:'abort_and_restore_queue'}}),/变化/)
  assert.equal(kills(),0)
  await abort()
  await assert.rejects(api.forceWorker(preview),/变化/)
  await assert.rejects(api.forceWorker({...expected,sid:'other'}),/变化/)
  const forced=api.forceWorker(expected)
  assert.equal(kills(),1)
  assert.equal(api.shutdownWorkers()[0].closing,true)
  assert.equal(await Promise.race([forced,Promise.resolve('waiting')]),'waiting')
  child.emit('close',null,'SIGKILL')
  await forced
  assert.deepEqual(api.shutdownWorkers(),[])
})
