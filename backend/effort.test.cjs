'use strict'
const test=require('node:test'), assert=require('node:assert/strict')
const {applyEffort,applyAuxiliaryEffort,checkLevel,withDepths,delegatedLevel}=require('./effort.mjs')
const model={provider:'magpie',id:'group/astra',api:'openai-responses',reasoning:true,thinking:{efforts:['high','max']}}

test('上级漏填时按目标模型可用档位选固定强度，不依赖目录顺序',()=>{
  assert.equal(delegatedLevel({...model,thinking:['high','medium','low']}),'medium')
  assert.equal(delegatedLevel({...model,thinking:{efforts:['high','low']}}),'low')
  assert.equal(delegatedLevel(model),'high')
  assert.equal(delegatedLevel({reasoning:false}),'off')
})

test('网关档位依赖请求协议，未公布的档位不可选',()=>{
  const row={reasoning_levels:['high','max','ultra','persistent'],efforts:['high','max']}
  const updated=withDepths(model,row)
  assert.deepEqual(updated.thinking.efforts,row.reasoning_levels)
  assert.deepEqual(withDepths({...model,api:'anthropic-messages'},row).thinking.efforts,['high','max'])
  assert.throws(()=>checkLevel(model,'ultra'),/不支持.*ultra/)
  assert.throws(()=>checkLevel(updated,'low'),/不支持.*low/)
})

test('历史 configuration_update 优先，保留早期更新、用户消息、会话缓存及摘要参数',()=>{
  const user={role:'user',content:'Continue'}, update=effort=>({type:'configuration_update',reasoning:{effort}})
  const payload={reasoning:{effort:'high',summary:'auto'},input:[update('low'),user,update('max'),user],prompt_cache_key:'session',previous_response_id:'last'}
  const body=JSON.parse(JSON.stringify(applyEffort(payload,model,'ultra')))
  assert.deepEqual(body,{reasoning:{effort:'high',summary:'auto'},input:[update('low'),user,update('ultra'),user],prompt_cache_key:'session',previous_response_id:'last'})
})

test('无控制项时原样发送持续档，禁止原生重试覆盖或删除明确档位',()=>{
  const payload=applyEffort({input:[],reasoning:{effort:'max',summary:'auto'}},model,'persistent')
  assert.deepEqual(JSON.parse(JSON.stringify(payload)),{input:[],reasoning:{effort:'persistent',summary:'auto'}})
  assert.throws(()=>{payload.reasoning.effort='max'},/阻止自动/)
  assert.throws(()=>{delete payload.reasoning.effort},TypeError)
  const other={input:[],reasoning:{effort:'low'}}
  applyEffort(other,{...model,provider:'other'},'ultra')
  assert.equal(other.reasoning.effort,'low')
})

test('独立摘要与命名请求保留明确关闭和网关附加档，不允许降档重试',()=>{
  const native={...model,provider:'other'}
  const off=applyAuxiliaryEffort({reasoning:{effort:'low',summary:'auto'}},native,'off')
  assert.deepEqual(JSON.parse(JSON.stringify(off)),{reasoning:{effort:'none',summary:'auto'}})
  assert.throws(()=>{off.reasoning.effort='low'},/阻止自动/)
  assert.throws(()=>checkLevel({...native,thinking:{requiresEffort:true}},'off'),/不支持关闭/)
  assert.equal(applyAuxiliaryEffort({},model,'persistent').reasoning.effort,'persistent')
  assert.deepEqual(applyAuxiliaryEffort({},native,'auto'),{})
})

test('聊天补全独立请求保留原生关闭格式，拒绝被改写的档位及模板副本',()=>{
  const chat={...model,provider:'other',api:'openai-completions'}
  const body={reasoning_effort:'high',chat_template_kwargs:{reasoning_effort:'high'}}
  applyAuxiliaryEffort(body,chat,'high')
  assert.throws(()=>{delete body.chat_template_kwargs.reasoning_effort},TypeError)
  assert.throws(()=>applyAuxiliaryEffort({reasoning_effort:'low'},chat,'high'),/已阻止/)
  assert.deepEqual(applyAuxiliaryEffort({thinking:{type:'disabled'}},chat,'off'),{thinking:{type:'disabled'}})
  assert.equal(applyAuxiliaryEffort({reasoning_effort:'low'},chat,'off').reasoning_effort,'none')
  assert.deepEqual(applyAuxiliaryEffort({thinking:{type:'enabled'},reasoning_effort:'high'},chat,'off'),{thinking:{type:'disabled'}})
  assert.deepEqual(applyAuxiliaryEffort({chat_template_kwargs:{enable_thinking:true,reasoning_effort:'high',other:true}},chat,'off'),
    {chat_template_kwargs:{enable_thinking:false,other:true}})
  assert.equal(applyAuxiliaryEffort({},{...chat,provider:'magpie'},'high').reasoning_effort,'high')
})
