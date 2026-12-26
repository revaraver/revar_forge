'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const {adaptResponses,astraVideo}=require('./responses-compat.mjs')
const relay={provider:'relay',api:'openai-responses',baseUrl:'https://api.openai.com.example.invalid/v1',id:'relay/gpt-6.3-astra'}
const instructions='  只读\n保留原文  '
const developer={type:'message',role:'developer',content:[{type:'input_text',text:instructions}]}

test('第三方 Responses 按模型版本选择兼容规则，完整保留原请求及路由名',()=>{
  for(const id of ['gpt-6.2','gpt-6.10','GPT-6-3-astra','third/openai/gpt-6.3-astra-mini','chatgpt-6.3','openai:gpt-6.3','gpt-7','gpt-9.9']){
    const input=[{role:'developer',content:'其他说明'},{type:'function_call_output',call_id:'a',output:'ok'}]
    const payload={model:id,instructions,input,reasoning:{effort:'ultra'}}
    const result=adaptResponses(payload,{...relay,id})
    assert.deepEqual(result,{model:id,input:[developer,...input],reasoning:payload.reasoning},id)
    assert.equal(payload.instructions,instructions)
    assert.equal(input.length,2)
    assert.equal(adaptResponses(result,{...relay,id}),result)
  }
  assert.deepEqual(adaptResponses({instructions,input:'你好'},relay).input,[developer,{type:'message',role:'user',content:[{type:'input_text',text:'你好'}]}])
  for(const item of [developer,{role:'developer',content:instructions}]){
    const input=[item]
    assert.deepEqual(adaptResponses({instructions,input},relay),{input})
  }
})

test('官方、订阅、动态组及不匹配的版本与协议保留原格式',()=>{
  const body={instructions,input:'hello'}
  for(const override of [{api:'openai-completions'},{api:'openai-codex-responses'},
    ...['https://api.openai.com:443/v1','https://chatgpt.com/backend-api/codex','https://chat.openai.com'].map(baseUrl=>({baseUrl})),
    ...['codex/gpt-6.3-astra','openai/gpt-6.3-astra','chatgpt-api/gpt-6.2','group/gpt-6.2','group/worker-6.3-astra',
      'gpt-6.1','gpt-6.3fake','gpt-6.300','gpt-10','gpt-52-codex','other-gpt-6.3','claude-opus-5'].map(id=>({id}))]){
    assert.equal(adaptResponses(body,{...relay,...override}),body,JSON.stringify(override))
  }
  for(const invalid of [{input:{}},{input:null},{instructions:'  '},{instructions:3}]){
    const payload={...body,...invalid}
    assert.equal(adaptResponses(payload,relay),payload)
  }
})

test('仅为 Astra 6.3 Responses 开兼容视频工具，原生能力优先',()=>{
  for(const id of ['openai/gpt-6.3-astra','relay/gpt-6.3-astra','group/worker-6.3-astra','group/worker-6.3-astra-pay'])assert(astraVideo({...relay,id}))
  for(const id of ['gpt-6.2-astra','gpt-6.3','gpt-6.3-astral','gpt-6.30-astra'])assert(!astraVideo({...relay,id}))
  assert(!astraVideo({...relay,compat:{supportsVideoRead:true}}))
  assert(!astraVideo({...relay,api:'openai-completions'}))
})
