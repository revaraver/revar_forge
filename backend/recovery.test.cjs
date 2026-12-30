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

const serverError={role:'assistant',stopReason:'error',errorMessage:'An error occurred while processing your request. (server_error)',content:[]}
test('服务端恢复与原生重试共用额度，最后一次切备用，成功后还原',async t=>{
  const {r,sent}=demo({fallback:{provider:'b',id:'backup'}})
  t.after(()=>r.dispose())
  const fail=()=>r.observe({type:'message_end',message:serverError})
  fail();r.observe({type:'auto_retry_start'})
  assert.equal(r.busy,false)
  fail();r.observe({type:'session_settled'})
  assert(r.busy);clearTimeout(r.timer);await r.resume(r.epoch)
  assert.equal(sent[1],'backup');assert.match(sent[2],/确认未执行/)
  r.observe({type:'agent_start'});r.observe({type:'message_end',message:{role:'assistant',stopReason:'stop'}})
  r.observe({type:'session_settled'});await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(sent.slice(3),['old','set_thinking_level'])
  assert(!r.busy)
})
test('服务端错误仅在所有工具均有未执行凭证时恢复，不发送残缺参数',async t=>{
  const calls=['a','b'].map(id=>({type:'toolCall',id,name:'write',arguments:{path:'private'}}))
  const skipped=calls.map(({id})=>({role:'toolResult',toolCallId:id,details:{source:'assistant_stop_error',__synthetic:true,executed:false}}))
  for(const results of [[],skipped.slice(1),[skipped[0],{...skipped[1],details:{executed:false}}],skipped]){
    const {r,sent}=demo();t.after(()=>r.dispose())
    r.observe({type:'message_end',message:{...serverError,content:calls}})
    r.observe({type:'turn_end',toolResults:results});r.observe({type:'session_settled'})
    assert.equal(r.busy,results===skipped)
    if(r.busy){clearTimeout(r.timer);await r.resume(r.epoch);assert.doesNotMatch(sent.at(-1),/private/)}
  }
})
test('服务端报错不会接管排队消息、用户停止、禁用恢复或请求参数错误',async t=>{
  for(const kind of ['queue','abort','disabled','invalid','permission','limit']){
    const {r,sent}=demo({enabled:kind!=='disabled'});t.after(()=>r.dispose())
    if(kind==='queue')r.observe({type:'queue_update',followUp:['later']})
    if(kind==='abort')await r.interrupt({type:'abort'})
    if(kind==='limit') r.attempts=2
    const message=kind==='invalid'?{...serverError,errorMessage:'Invalid param server_error (invalid_request_error)'}:
      kind==='permission'?{...serverError,errorStatus:403}:serverError
    r.observe({type:'message_end',message});r.observe({type:'session_settled'})
    assert(!r.busy);assert.deepEqual(sent,[])
    if(kind==='limit')assert.match(r.state.message,/用尽/)
  }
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

const reconnectHint={type:'custom_message',customType:'eval-state-context',display:false,attribution:'agent',content:'Python kernel state restored'}
function keepAfterReconnect(registerRecovery,between=[]){
  const error={...serverError,api:'openai-responses',provider:'openai',model:'gpt-5',timestamp:1000,
    content:[{type:'text',text:'第一段\n',textSignature:'sig'},{type:'thinking',thinking:'内部推理'},
      {type:'text',text:'隐藏内容',hidden:true},{type:'text',text:'第二段'}]}
  const branch=[{type:'message',id:'abcd1234',message:error},{type:'custom',customType:'session_exit'},
    ...between,reconnectHint,{type:'custom',customType:'session_activation'}]
  const manager={getBranch:()=>branch},commands=new Map(),events=new Map(),warnings=[]
  const ctx={agent:{kind:'main'},isIdle:()=>true,hasPendingMessages:()=>false,getAsyncJobSnapshot:()=>({running:[]}),
    sessionManager:manager,ui:{notify:(message,level)=>warnings.push({message,level})}}
  registerRecovery({
    registerCommand:(name,command)=>commands.set(name,command),on:(name,handler)=>events.set(name,handler),
    async sendMessage(message,options){
      assert.equal(options.triggerTurn,false)
      branch.push({type:'custom_message',id:'abcd5678',...message})
    }
  })
  const keep=id=>commands.get('forge-keep-answer').handler(id,ctx)
  const rpc=text=>events.get('input')({source:'rpc',text},ctx)
  return {manager,branch,error,keep,rpc,warnings}
}

test('重连后只保留指定断点一次，重建历史只补公开正文，已有原文时不重复显示',async()=>{
  const {registerRecovery,recoveryFragments,restoreDisplay}=await import('./forge-recovery.mjs')
  const {manager,branch,error,keep,rpc,warnings}=keepAfterReconnect(registerRecovery)
  await keep('deadbeef')
  assert.equal(warnings[0].level,'warning')
  assert.equal(branch.some(e=>e.customType==='forge-kept-answer'),false)
  await keep('abcd1234')
  const receipt=branch.at(-1)
  assert.equal(receipt.customType,'forge-kept-answer')
  assert.equal(receipt.display,true)
  assert.equal(receipt.attribution,'agent')
  assert.deepEqual(receipt.details,{sourceId:'abcd1234',sourceTimestamp:1000})
  assert.deepEqual(await rpc('/forge-keep-answer abcd1234'),{handled:true})
  assert.deepEqual(branch.filter(e=>e.customType==='forge-kept-answer'),[receipt])
  const fragment={...serverError,api:error.api,provider:error.provider,model:error.model,timestamp:1000,
    content:[{type:'text',text:'第一段\n'},{type:'text',text:'第二段'}]}
  assert.deepEqual(recoveryFragments(manager,['abcd1234']),[['abcd1234',fragment]])
  assert.deepEqual(recoveryFragments(manager,['deadbeef']),[])
  const jobs={recoveryFragments:async keys=>recoveryFragments(manager,keys)}
  const asMessage=({customType,display,attribution,content,details},timestamp)=>({role:'custom',customType,display,attribution,content,details,timestamp})
  const hidden=asMessage(reconnectHint,1001),kept=asMessage(receipt,1002)
  assert.deepEqual(await restoreDisplay([error,hidden,kept],jobs),[error,hidden,kept])
  const rebuilt=await restoreDisplay([hidden,kept],jobs)
  assert.deepEqual(rebuilt.filter(m=>m.display!==false),[fragment,kept])
})

test('重连提示不会让保留命令或历史回填越过用户消息、其他自定义消息、压缩或分支',async()=>{
  const {registerRecovery,recoveryFragments}=await import('./forge-recovery.mjs')
  for(const boundary of [
    {type:'message',message:{role:'user',content:[{type:'text',text:'新问题'}],timestamp:1001}},
    {...reconnectHint,display:true},{...reconnectHint,customType:'extension-note'},
    {...reconnectHint,attribution:'user'},{type:'compaction',summary:'已压缩'},{type:'branch_summary',summary:'另一分支'}
  ]){
    const {manager,branch,keep,warnings}=keepAfterReconnect(registerRecovery,[boundary])
    await keep('abcd1234')
    assert.equal(branch.some(e=>e.customType==='forge-kept-answer'),false)
    assert.equal(warnings[0].level,'warning')
    branch.push({type:'custom_message',customType:'forge-kept-answer',display:true,attribution:'agent',
      details:{sourceId:'abcd1234',sourceTimestamp:1000},content:'已保留中断前的正文，可在本对话继续。'})
    assert.deepEqual(recoveryFragments(manager,['abcd1234']),[])
  }
})
