'use strict'
const {test}=require('node:test'),assert=require('node:assert/strict'),path=require('node:path')
const {adapter}=require('../tools/engine/adapter.cjs')
test('Magpie 独立目录、角色、协议、上下文、价格和思考档位',async()=>{
  const root=path.resolve('test data')
  const {agent,connect}=await import('data:text/javascript;base64,'+Buffer.from(adapter(root)).toString('base64'))
  const dir=root.split(path.sep).join('/')+'/home/.omp/agent'
  assert.equal(agent.config,dir+'/models.yml')
  assert.deepEqual(agent.startup,{config:dir+'/config.yml',model:'modelRoles.default'})
  assert.equal(agent.prefix,'magpie/')
  assert.throws(()=>adapter('relative'))
  const gateway={url:'http://127.0.0.1:1',v1:'http://127.0.0.1:1/v1',key:'fixture'}
  const result=connect({gateway,models:[{id:'a',images:true,native_endpoints:['/v1/responses'],context:256000,output:300000,efforts:['max','high','unsupported'],pricing:{prompt:'0.000008',input_cache_read:'0.0000004'}},{id:'b',native_endpoints:['/v1/messages']}],model:{id:'c'}})
  const [a,b,c]=result['providers.magpie.models']
  assert.equal(result['fallbackImageCountBudget'],'off')
  assert.equal(result['providers.magpie.apiKey'],gateway.key)
  assert.equal(a.api,'openai-responses');assert.deepEqual(a.input,['text','image']);assert.equal(a.maxTokens,256000)
  assert.deepEqual(a.thinking,{mode:'effort',efforts:['high','max']});assert.equal(a.cost.input,8)
  assert.equal(b.baseUrl,gateway.url);assert.equal(b.api,'anthropic-messages');assert.equal(c.id,'c')
  assert.throws(()=>connect({gateway,models:[]}))
})
