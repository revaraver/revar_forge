'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {Recovery}=require('./recovery.cjs')
function demo(extra={}){
  const sent=[],states=[]
  const w={sid:'session',dialogs:new Map(),jobs:{inject:text=>sent.push(text)},notify(){},emit:f=>states.push(f),send:async cmd=>{
    sent.push(cmd.type==='set_model'?cmd.modelId:cmd.type)
    return {isSettled:true,model:{provider:'a',id:'old'},thinkingLevel:'high'}
  }}
  const r=new Recovery(w,()=>({enabled:true,attempts:2,delaySec:2,...extra}))
  const fail=(blocks=[])=>{r.observe({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'半段'},{type:'thinking',thinking:'secret'},...blocks],stopReason:'error',errorMessage:'unexpected EOF'}});r.observe({type:'session_settled'})}
  return {r,w,sent,fail,states}
}
test('断流后只回送公开文字，最后一次切备用模型，恢复原选项，预算有界',async t=>{
  const {r,sent,fail}=demo({fallback:{provider:'b',id:'backup'}})
  t.after(()=>r.dispose())
  for(let n=1;n<=2;n++){
    fail([{type:'text',hidden:true,text:'secret1'},{type:'text',redacted:true,text:'secret2'},{type:'text',display:false,text:'secret3'}]);assert.equal(r.busy,true);clearTimeout(r.timer);await r.resume(r.epoch)
    assert.match(sent.at(-1),/半段/);assert.doesNotMatch(sent.at(-1),/secret/)
    r.observe({type:'agent_start'})
  }
  fail();await new Promise(resolve=>setImmediate(resolve));assert.equal(r.busy,false)
  assert.deepEqual(sent.filter(s=>!s.includes('forge-resume')),['get_state','get_state','backup','old','set_thinking_level'])
})
test('新输入、主动停止和分支切换会让旧计时器失效',async()=>{
  for(const type of ['abort_and_restore_queue','prompt','fork']){
    const {r,fail,sent}=demo();fail();const epoch=r.epoch;await r.interrupt({type});await r.resume(epoch)
    assert.equal(r.busy,false);assert(!sent.some(s=>s.includes('forge-resume')))
  }
})
test('工具结果不明、已禁用或原生重试接管时不重放',()=>{
  const a=demo();a.fail([{type:'toolCall',id:'abc'}]);assert.equal(a.r.busy,false)
  const b=demo();b.r.observe({type:'tool_execution_start',toolCallId:'xx'});b.fail();assert.equal(b.r.busy,false)
  const c=demo({enabled:false});c.fail();assert.equal(c.r.busy,false)
  const d=demo();d.r.observe({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'unexpected EOF',content:[]}});d.r.observe({type:'auto_retry_start'});d.r.observe({type:'session_settled'});assert.equal(d.r.busy,false)
})

test('普通 aborted 和主动停止都不凭错误文本续写',async()=>{
  for(const stop of [true,false]){
    const {r,sent}=demo()
    if(stop)await r.interrupt({type:'abort'})
    r.observe({type:'message_end',message:{role:'assistant',stopReason:'aborted',errorMessage:'Request was aborted',content:[]}})
    r.observe({type:'session_settled'})
    assert.equal(r.busy,false);assert.deepEqual(sent,[])
  }
})

test('进程重连须验证原分支断点、模型和空闲状态，已有工具调用必须先核对',async t=>{
  const before=demo().r
  before.userTime=50
  const messages=[{role:'user',timestamp:50}],model={provider:'demo',id:'test'}
  const state={isSettled:true,model},last={role:'assistant',timestamp:51,model:model.id,provider:model.provider,stopReason:'aborted',content:[]}
  for(const [snapshot,point] of [[{state,messages},null],[{state,messages:[]},{last}],
    [{state,messages},{last:{...last,model:'other'}}],[{state,messages},{last:{...last,stopReason:'stop'}}],
    [{state:{...state,queuedMessageCount:1},messages},{last}],[{state:{...state,hasPendingAsyncWork:true},messages},{last}],
    [{state,messages},{last:{...last,content:[{type:'toolCall'}]}}]]){
    const {r,sent}=demo();t.after(()=>r.dispose())
    r.afterReopen(before,snapshot,point)
    assert.equal(r.busy,false);assert(!r.state.confirm);assert.deepEqual(sent,[])
  }
  const {r,sent}=demo();t.after(()=>r.dispose())
  r.afterReopen(before,{state,messages},{tools:true,last})
  const token=r.state.confirm
  assert(token);assert.equal(r.busy,false);assert.deepEqual(sent,[])
  assert.throws(()=>r.confirm('old'),/状态已变化/)
  await r.interrupt({type:'prompt'})
  assert.throws(()=>r.confirm(token),/状态已变化/)
  assert.deepEqual(sent,[])
})
