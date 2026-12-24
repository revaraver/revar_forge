'use strict'
const test=require('node:test'), assert=require('node:assert/strict')
const {applyEffort,checkLevel,withDepths}=require('./effort.mjs')
const model={provider:'magpie',id:'group/astra',api:'openai-responses',reasoning:true,thinking:{efforts:['high','max']}}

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
