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

async function worker(t) {
  const cwd = home(t), id='a', sid='s'
  let stopping=false, kills=0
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
    'node:child_process':{
      execFile(...args){args.at(-1)(null,{stdout:'{"held":[],"unknown":[]}'})},
      spawn(){queueMicrotask(()=>frame({type:'ready'}));return child}
    },
    './scopes.cjs':{resolve:()=>({}),args:()=>[]},
    './plugins.cjs':{workerOptions:()=>({})},
    './job-bridge.cjs':()=>({close(){}})
  })({broadcast(){},dataDir:cwd,modes:new Map(),isShuttingDown:()=>stopping})
  const connect=()=>api.connect({id,sid,cwd})
  await connect()
  const expected={id,sid,pid:child.pid}
  const abort=()=>api.rpc({id,expected,cmd:{type:'abort_and_restore_queue'}})
  return {api,child,frame,connect,expected,abort,kills:()=>kills,stopping:v=>{stopping=v}}
}

test('排空接管原有 release，取消超时后不自动强杀或重连，必须等到 close', async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {api,child,connect,expected,kills,stopping}=await worker(t)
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
  const {api,child,frame,expected,abort,kills,stopping}=await worker(t)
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
