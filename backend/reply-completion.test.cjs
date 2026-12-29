'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const {createReplyTracker} = require('./reply-completion.mjs')
const {visibleActivity, workerUpdate, taskResult, emptyActivity} = require('../src/activityState.js')
const assistant = (stopReason='stop') => ({role:'assistant',stopReason})
const rpc = (type, fields) => ({type:'rpc',id:'A',frame:{type,...fields}})
const worker = busy => ({type:'worker',id:'A',busy})
const end = reason => rpc('message_end',{message:assistant(reason)})
const terminal = rpc('agent_end',{isTerminal:true,yielded:true})
const result = rpc('prompt_result',{status:'completed',sessionSettled:true,agentInvoked:true})
const settled = rpc('session_settled')

test('二级只在全组结算后响一次，停止及连带失败静音，下一轮提醒恢复',()=>{
  const tracker=require('./notification-sounds.mjs').createSoundTracker()
  const feed=(events,quiet=false)=>events.map(e=>tracker.observe({...e,fuseQuiet:quiet,fuseManaged:true,fuseRootSid:'root'})).filter(Boolean)
  const turn=[worker(true),rpc('agent_start'),end(),terminal,settled,worker(false)]
  assert.deepEqual(feed(turn),[])
  assert.deepEqual(feed([rpc('forge_fuse_stop'),{type:'jobs',id:'A',changed:[{status:'failed'}]},end('error'),settled,worker(false)],true),[])
  assert.deepEqual(feed([...turn,rpc('forge_fuse_result'),worker(false)]),['report'])
  assert.deepEqual(feed([worker(true),rpc('agent_start'),{...worker(true),pending:['user']}]),['approval'])
})
function run(...events) {
  const tracker = createReplyTracker()
  return events.map(e=>tracker.observe(e)).flatMap((v,i)=>v?[[i,v]]:[])
}

test('OMP 先确认结算或先到空闲均只提醒一次，后台任务与中间回复不算完成',()=>{
  const start = [worker(true),rpc('agent_start'),end('toolUse'),{type:'jobs',id:'A',changed:[{status:'completed'}]},
    rpc('subagent_lifecycle',{status:'failed'}),rpc('agent_end',{isTerminal:false,awaitingAsyncWork:true}),
    rpc('prompt_result',{sessionSettled:false}),rpc('message_start',{message:assistant()}),end(),terminal]
  for(const pair of [[settled,worker(false)],[worker(false),settled],[result,worker(false)]]) {
    assert.deepEqual(run(...start,...pair,settled,result,worker(false)),[[start.length+1,{completed:true}]])
  }
})

test('窗口重载时清除旧未读，接入正在回复的 worker 后仍等到空闲',()=>{
  const old = {...emptyActivity,completed:true,unread:true}
  const tracker = createReplyTracker()
  tracker.snapshot([worker(true)])
  for(const e of [end(),terminal,settled]) assert.equal(tracker.observe(e),undefined)
  const attached = {...old,...workerUpdate(old,worker(true))}
  assert.equal(attached.unread,false)
  assert.equal(attached.completed,false)
  assert.equal(visibleActivity(old,worker(true)).unread,false)
  assert.equal(visibleActivity(old,worker(false),true).unread,false)
  assert.equal(visibleActivity(old,{pending:['confirm']}).unread,false)
  for(const status of [undefined,'失败']) assert.equal(taskResult(attached,status).unread,undefined)
  assert.deepEqual(tracker.observe(worker(false)),{completed:true})
})

test('断流恢复和继续输出不提前报错，取消、工具和关闭不会报完成',()=>{
  const retry = [worker(true),end('error'),terminal,rpc('prompt_result',{status:'failed',sessionSettled:true}),worker(false),
    rpc('forge_recovery',{state:{busy:true}}),worker(true),settled,rpc('agent_start'),end(),terminal,rpc('forge_recovery',{state:null}),settled]
  assert.deepEqual(run(...retry,worker(false)),[[retry.length,{completed:true}]])
  for (const reason of ['toolUse','aborted']) assert.deepEqual(run(worker(true),end(reason),terminal,result,settled,worker(false)),[])
  assert.deepEqual(run(worker(true),end(),terminal,settled,{...worker(false),closed:true},worker(false)),[])
  assert.deepEqual(run(worker(true),end(),terminal,settled,rpc('auto_retry_start'),worker(false)),[])
  assert.deepEqual(run(worker(true),end('error'),terminal,settled,worker(false)),[[4,{error:'执行失败'}]])
})

test('多会话独立结算，旧协议也需等待进程空闲',()=>{
  const legacy = rpc('agent_end',{messages:[assistant()]})
  assert.deepEqual(run(worker(true),legacy,{...worker(false),id:'B'},worker(false)),[[3,{completed:true}]])
  assert.deepEqual(run(worker(true),legacy,{type:'disconnect'},worker(false)),[])
})

test('打开成功不消费未读，首次未读时间和最后消息时间独立恢复',()=>{
  const {inboxRecord,inboxState,acknowledged}=require('../src/activityState.js')
  const item={...emptyActivity,unread:true,completed:true,unreadAt:100,messageAt:300,lastPrompt:200,updated:400}
  const [,restored]=inboxState(JSON.parse(JSON.stringify(inboxRecord(['a',item]))))
  assert.deepEqual(restored,item)
  assert.equal(acknowledged(restored,true,300),undefined)
  assert.equal(acknowledged(inboxState(['a',400,true,false,true])[1],true,300),undefined)
})

test('历史打开失败与执行失败分别保存，只有显式打开成功才清理历史故障',()=>{
  const {inboxRecord,inboxState,acknowledged}=require('../src/activityState.js')
  const [,legacy]=inboxState(['abc',123,true,true,false])
  assert.match(legacy.error,/旧记录未保存原因/)
  assert.equal(acknowledged(legacy,false),undefined)
  for(const failureKind of ['open','execution']){
    const item={...legacy,failureKind,error:'具体的错误原因'}
    const [id,restored]=inboxState(inboxRecord(['abc',item]))
    assert.equal(id,'abc');assert.deepEqual(restored,item)
    assert.equal(acknowledged(restored,false),undefined)
    assert.equal(acknowledged({...restored,busy:true},true),undefined)
    assert.equal({...item,...acknowledged(restored,true)}.error,failureKind==='open'?'':item.error)
  }
  assert.equal(acknowledged(legacy,true).error,'')
})

test('系统终止空闲进程不覆盖已完成回复，执行或等待中断不能靠重开历史清除',()=>{
  const {acknowledged,inboxRecord,inboxState,workerFailureKind}=require('../src/activityState.js')
  const event={error:'OMP 进程已退出 (1073807364)',failureKind:'execution'}
  assert.equal(workerFailureKind({...emptyActivity,completed:true},event),undefined)
  for(const state of [{busy:true},{waiting:true},undefined]){
    const failureKind=workerFailureKind(state,event)
    const [,restored]=inboxState(inboxRecord(['a',{...emptyActivity,updated:200,error:event.error,failureKind}]))
    assert.equal(restored.failureKind,'interrupted')
    assert.equal(acknowledged(restored,true,100),undefined)
  }
  assert.equal(workerFailureKind({completed:true},{...event,error:'OMP 进程已退出 (1)'}),'execution')
  assert.equal(workerFailureKind({completed:true},{...event,failureKind:'interrupted'}),'interrupted')
})

test('旧版系统退出误报仅在显式打开且当前分支已正常回复后清除',()=>{
  const {acknowledged,inboxState}=require('../src/activityState.js')
  const [,saved]=inboxState(['a',200,false,true,false,'OMP 进程已退出 (1073807364)','execution'])
  assert.equal(acknowledged(saved,false,100),undefined)
  assert.equal(acknowledged(saved,true),undefined)
  assert.equal(acknowledged(saved,true,300),undefined)
  assert.equal(acknowledged({...saved,busy:true},true,100),undefined)
  assert.equal(acknowledged({...saved,error:'OMP 进程已退出 (1)'},true,100),undefined)
  assert.deepEqual(acknowledged(saved,true,100),{error:'',failureKind:'',unread:false})
})
