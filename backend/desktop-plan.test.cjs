'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {setImmediate:flush}=require('node:timers/promises')
const createDesktopPlan=require('./desktop-plan.cjs')

const identity={id:'chat',sid:'session',pid:41}
const worker={...identity,busy:true,forceable:true}
const term={id:'chat',key:'shell',pid:51}
const native={id:'chat',key:'native',pid:52}

function scenario(choices,initial={},updateTarget){
  const state={version:1,workers:[worker],terminals:[],native:[],...initial}
  const writes=[],dialogs=[],stages=[],errors=[]
  const f={state,writes,dialogs,stages,errors,status:()=>({...state})}
  f.plan=createDesktopPlan({
    interval:10,grace:0,closeGrace:0,locked:()=>false,updateTarget,
    notify:plan=>stages.push(plan?.stage??null),report:error=>errors.push(error),
    ask:dialog=>{dialogs.push(dialog);return choices.shift()},
    prepare:queues=>writes.push(['prepare',queues]),
    finish:action=>{writes.push(['finish',action]);return f.finish?.()},
    async call(method,p){
      if(method==='shutdownStatus')return f.status()
      if(method==='rpc'&&p.cmd.type==='get_subagents')return [{status:'running'},{status:'completed'}]
      writes.push([method,p])
      if(method==='rpc'&&p.cmd.type==='abort_and_restore_queue')return f.abort?.()
      if(method==='termClose')return f.close?.(p)
      if(method==='forceWorker'){state.workers=[];return}
      assert.fail(`意外调用 ${method}`)
    }
  })
  return f
}

test('更新只能等待空闲，终端退出后才保存草稿并安装',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=scenario([1],{terminals:[term],native:[native],nativeClients:1})
  await f.plan.request('update')
  assert.deepEqual(f.dialogs[0].buttons,['取消','等待空闲后安装'])
  f.state.workers=[]
  t.mock.timers.tick(10);await flush()
  f.state.terminals=[]
  t.mock.timers.tick(10);await flush()
  assert.deepEqual(f.writes,[])
  f.state.native=[]
  t.mock.timers.tick(10);await flush()
  assert.deepEqual(f.writes,[])
  f.state.nativeClients=0
  t.mock.timers.tick(10);await flush()
  assert.deepEqual(f.writes,[['prepare',[]],['finish','update']])
})

test('升级确认说明提权时机和重启权限，取消不启动安装',async()=>{
  const f=scenario([0],{workers:[]},()=>({current:'0.4.0',version:'0.4.1',downgrade:false}))
  await f.plan.request('update')
  const [dialog]=f.dialogs
  assert.match(dialog.message,/v0\.4\.0.*升级到 v0\.4\.1/)
  assert.deepEqual(dialog.buttons,['取消','安装并重启'])
  assert.match(dialog.detail,/检查和下载无需提权.*仅在.*切换版本.*UAC/)
  assert.match(dialog.detail,/取消授权.*保留当前版本/)
  assert.match(dialog.detail,/安装后仍以普通权限启动.*管理员模式.*仍为管理员/)
  assert.deepEqual(f.writes,[])
  assert.equal(f.plan.state,null)
})

test('忙时降级只确认一次，同时提示目标版本、备份和数据兼容风险',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=scenario([1],{},()=>({current:'0.4.1',version:'0.4.0',downgrade:true}))
  await f.plan.request('update')
  const [dialog]=f.dialogs
  assert.match(dialog.message,/v0\.4\.1.*降级到 v0\.4\.0/)
  assert.deepEqual(dialog.buttons,['取消','等待空闲后降级'])
  assert.match(dialog.detail,/备份.*不会回退数据.*旧版可能无法读取新版/)
  assert.match(dialog.detail,/运行中会话 1 个/)
  assert.match(dialog.detail,/UAC/)
  assert.deepEqual(f.writes,[])
  f.state.workers=[]
  t.mock.timers.tick(10);await flush()
  assert.equal(f.dialogs.length,1)
  assert.deepEqual(f.writes,[['prepare',[]],['finish','update']])
})

test('降级到 v0.3.8 时明确要求管理员运行',async()=>{
  const f=scenario([0],{workers:[]},()=>({current:'0.4.0',version:'0.3.8',downgrade:true}))
  await f.plan.request('update')
  const [dialog]=f.dialogs
  assert.deepEqual(dialog.buttons,['取消','降级并重启'])
  assert.match(dialog.detail,/备份/)
  assert.match(dialog.detail,/v0\.3\.8 无法以普通权限运行.*管理员身份启动/)
  assert.doesNotMatch(dialog.detail,/仍以普通权限启动/)
  assert.deepEqual(f.writes,[])
})

test('安装期间新增任务或关闭超时，均不强制停止',async()=>{
  const f=scenario([1],{workers:[]})
  f.status=()=>({...f.state,workers:f.dialogs.length?[worker]:[]})
  await assert.rejects(f.plan.request('update'),/重新确认/)
  assert.deepEqual(f.writes,[['prepare',[]]])
  const g=scenario([1],{workers:[]})
  g.finish=()=>{g.state.workers=[{...worker,closing:true}];throw Error('关闭超时')}
  await assert.rejects(g.plan.request('update'),/关闭超时/)
  assert.equal(g.dialogs.length,1)
  assert.deepEqual(g.writes,[['prepare',[]],['finish','update']])
})

test('忙时确认列出任务、子代理和终端，取消不影响工作',async()=>{
  const f=scenario([0],{terminals:[term,native],native:[native]})
  await f.plan.request('restartAll')
  assert.deepEqual(f.dialogs[0].buttons,['取消','等待空闲后重启','立即中断并重启'])
  assert.match(f.dialogs[0].detail,/运行中会话 1 个，子代理 1 个/)
  assert.match(f.dialogs[0].detail,/活动终端 1 个，原生会话 1 个/)
  assert.deepEqual(f.writes,[])
  assert.equal(f.plan.state,null)
})

test('取消等待后，已在途的空闲结果不能执行旧计划或替换新计划',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=scenario([1,1])
  await f.plan.request('quitAll')
  let respond
  const status=f.status
  f.status=()=>new Promise(resolve=>{respond=resolve})
  t.mock.timers.tick(10)
  assert.equal(f.plan.cancel(),true)
  f.status=status
  await f.plan.request('restartAll')
  respond({...f.state,workers:[]})
  await flush()
  assert.deepEqual(f.plan.state,{action:'restartAll',stage:'waiting'})
  assert.deepEqual(f.writes,[])
  assert.deepEqual(f.errors,[])
  assert.equal(f.plan.cancel(),true)
})

test('等待计划在任务完成且终端退出后自动执行一次',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=scenario([1],{terminals:[term]})
  await f.plan.request('restartAll')
  f.state.workers=[]
  t.mock.timers.tick(10);await flush()
  assert.deepEqual(f.writes,[])
  f.state.terminals=[]
  t.mock.timers.tick(10);await flush()
  t.mock.timers.tick(10);await flush()
  assert.deepEqual(f.writes,[['prepare',[]],['finish','restartAll']])
  assert.equal(f.dialogs.length,1)
  assert.deepEqual(f.errors,[])
  assert.equal(f.plan.state,null)
})

test('立即中断按会话退回两类队列，再按身份关闭普通终端和原生会话',async()=>{
  const f=scenario([2],{terminals:[term,native],native:[native]})
  const queue={steering:['调整方向'],followUp:['后续任务']}
  f.abort=()=>{f.state.workers=[{...worker,busy:false}];return queue}
  f.close=({key})=>{
    f.state.terminals=f.state.terminals.filter(t=>t.key!==key)
    f.state.native=f.state.native.filter(t=>t.key!==key)
  }
  await f.plan.request('quitAll')
  assert.deepEqual(f.writes,[
    ['prepare',[]],
    ['rpc',{id:worker.id,expected:identity,cmd:{type:'abort_and_restore_queue'}}],
    ['prepare',[{sid:worker.sid,queue}]],
    ['termClose',{id:term.id,key:term.key,expectedPid:term.pid}],
    ['termClose',{id:native.id,key:native.key,expectedPid:native.pid}],
    ['finish','quitAll']
  ])
})

for(const force of [false,true])test(`中断超时必须二次确认，${force?'同意后仅强关已授权进程':'取消保留后台和终端'}`,async()=>{
  const f=scenario([2,force?1:0],{terminals:force?[]:[term]})
  f.abort=()=>new Promise(()=>{})
  await f.plan.request('restartAll')
  assert.match(f.dialogs[1].message,/超时.*强制关闭/)
  assert.deepEqual(f.writes.map(([method])=>method),force?['prepare','rpc','forceWorker','finish']:['prepare','rpc'])
  if(force)assert.deepEqual(f.writes[2],['forceWorker',identity])
  assert.equal(f.stages.includes('forcing'),force)
  assert.equal(f.plan.state,null)
})

test('空闲进程关闭超时，确认强关后才重试退出',async()=>{
  const f=scenario([1,1],{workers:[{...worker,busy:false}]})
  f.finish=()=>{
    if(!f.state.workers.length)return
    f.state.workers=[{...worker,busy:false,closing:true}]
    throw Error('关闭超时')
  }
  await f.plan.request('quitAll')
  assert.match(f.dialogs[1].message,/强制关闭/)
  assert.deepEqual(f.writes,[['prepare',[]],['finish','quitAll'],['forceWorker',identity],['finish','quitAll']])
})

test('终端关闭超时保留后台',async()=>{
  const f=scenario([2],{workers:[],terminals:[term]})
  await assert.rejects(f.plan.request('quitAll'),/终端或原生会话尚未退出/)
  assert.deepEqual(f.writes.map(([method])=>method),['prepare','termClose'])
  assert.equal(f.plan.state,null)
})

test('首次授权不覆盖同一会话中新启动的进程',async()=>{
  const f=scenario([2])
  const status=f.status
  f.status=()=>{const s=status();f.state.workers=[{...worker,pid:42}];return s}
  await assert.rejects(f.plan.request('quitAll'),/重新确认/)
  assert.deepEqual(f.writes,[['prepare',[]]])
})

test('二次确认期间 PID 变化，拒绝强关替换进程',async()=>{
  const f=scenario([1,1],{workers:[]})
  f.finish=()=>{f.state.workers=[{...worker,busy:false,closing:true}];throw Error('关闭超时')}
  f.status=()=>{
    const pid=f.dialogs.length===2?42:41
    return {...f.state,workers:f.state.workers.map(w=>({...w,pid}))}
  }
  await assert.rejects(f.plan.request('restartAll'),/重新确认/)
  assert.deepEqual(f.writes,[['prepare',[]],['finish','restartAll']])
  assert.equal(f.plan.state,null)
})

test('等待期间改选操作又取消，原计划仍可撤销',async()=>{
  const f=scenario([1,0])
  await f.plan.request('restartAll')
  await f.plan.request('quitAll')
  assert.deepEqual(f.plan.state,{stage:'waiting',action:'restartAll'})
  assert(f.plan.cancel())
  assert.deepEqual(f.writes,[])
})

test('同一进程在确认期间收到新的用户任务，原中断授权失效',async()=>{
  const f=scenario([2],{workers:[{...worker,turn:1}]})
  const status=f.status
  f.status=()=>{const s=status();f.state.workers=[{...worker,turn:2}];return s}
  await assert.rejects(f.plan.request('quitAll'),/重新确认/)
  assert.deepEqual(f.writes,[['prepare',[]]])
})

test('超时对话框期间收到的队列仍退回一次，取消不会强关',async()=>{
  const answer=Promise.withResolvers(),reply=Promise.withResolvers()
  const f=scenario([2,answer.promise])
  f.abort=()=>reply.promise
  const request=f.plan.request('quitAll')
  await new Promise(resolve=>setTimeout(resolve,20))
  assert.equal(f.dialogs.length,2)
  const queue={followUp:[{text:'later'}]}
  reply.resolve(queue)
  await flush()
  answer.resolve(0)
  await request
  assert.deepEqual(f.writes.at(-1),['prepare',[{sid:worker.sid,queue}]])
  assert.equal(f.writes.length,3)
})
