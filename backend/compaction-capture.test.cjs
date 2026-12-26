const {test} = require('node:test')
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {registerCompactionCapture} = require('./compaction-capture.mjs')

const model = {provider:'gateway',id:'group/live',api:'openai-responses'}
const compact = (id,time=1000) => ({type:'compaction',id,timestamp:new Date(time).toISOString(),firstKeptEntryId:'kept',summary:'主体摘要'})
const marker = entry => ({role:'compactionSummary',timestamp:Date.parse(entry.timestamp),summary:'原话摘录\n'+entry.summary})
const kept = {type:'message',id:'kept',message:{role:'assistant',content:[{type:'text',text:'压缩前已有的回复'}]}}
const prompt = {role:'user',content:'继续'}

function worker(branch, counter) {
  const hooks = {}, frames = []
  const ctx = {agent:{kind:'main'},model,sessionManager:{getSessionId:()=> 'A',getBranch:()=>branch}}
  const socket = {writable:true,write(line) {
    frames.push(...line.trimEnd().split('\n').map(row=>JSON.parse(row)))
  }}
  registerCompactionCapture({on(name,fn){hooks[name]=fn}},()=>socket,counter)
  hooks.session_start({},ctx)
  return {ctx,frames,hooks,socket,
    compact:(entry,c=ctx)=>hooks.session_compact({compactionEntry:entry},c),
    context:(entry,c=ctx,extra=[])=>hooks.context({messages:[marker(entry),kept.message,...extra,prompt]},c),
    request:(payload,c=ctx)=>hooks.before_provider_request({payload},c)}
}

test('native identity is announced only on commit, and only the first main request consumes its context',async()=>{
  const entry = compact('abc'), branch = [kept,entry]
  const w = worker(branch,()=>Buffer.byteLength)
  const sub = {...w.ctx,agent:{kind:'sub',depth:0}}
  const other = {...w.ctx,sessionManager:{getSessionId:()=> 'B',getBranch:()=>branch}}
  w.compact(entry,sub)
  w.compact(entry,other)
  w.compact(compact('sibling'))
  assert.deepEqual(w.frames,[])
  w.compact(entry)
  w.compact(entry)
  assert.deepEqual(w.frames,[{type:'compactionIdentity',sid:'A',entryId:'abc',firstKeptEntryId:'kept'}])
  await w.request({input:'命名'})
  w.context(entry)
  w.context(entry,sub)
  await w.request({input:'子会话'},sub)
  await w.request({input:'切换后的会话'},other)
  await w.request({input:'摘要'}, {...w.ctx,model:{...model,provider:'summary'}})
  const payload = {model:'deployment-42',instructions:'系统\n规则',tools:[{type:'function',name:'lookup'}],
    reasoning:{effort:'high'},input:[{role:'user',content:'继续\n原文'}]}
  assert.equal(await w.request(payload),undefined)
  let visits = 0
  const retry = {get input(){visits++;return '重试'}}
  await w.request(retry)
  w.context(entry)
  await w.request(retry)
  assert.equal(visits,0)
  assert.equal(w.frames.length,2)
  const {type,sid,snapshot} = w.frames[1]
  assert.equal(type,'compactionContext')
  assert.equal(sid,'A')
  assert.equal(snapshot.entryId,'abc')
  assert.equal(snapshot.model,model.id)
  assert.equal(snapshot.provider,model.provider)
  assert.equal(snapshot.api,model.api)
  assert.deepEqual(snapshot.payload,payload)
  const system = Buffer.byteLength(payload.instructions), tools = Buffer.byteLength(JSON.stringify(payload.tools))
  const first = Buffer.byteLength(JSON.stringify(payload.input[0]))
  assert.deepEqual(snapshot.counts,{system,tools,messages:[first],total:system+tools+first})
})

test('manual compaction followed by reconnect is eligible until the active branch has an answer or reset', async()=>{
  const entry = compact('saved'), branch = [kept,entry,{type:'custom'},{type:'model_usage',purpose:'title'},{type:'message',message:prompt}]
  const w = worker(branch)
  w.context(entry)
  await w.request({messages:[prompt]})
  assert.deepEqual(w.frames.map(f=>f.type),['compactionContext'])
  assert.equal(w.frames[0].snapshot.entryId,'saved')
  assert.equal(w.frames[0].snapshot.counts,undefined)
  for (const later of [kept,{type:'message',message:{role:'assistant',stopReason:'error'}},{type:'reset_boundary'},compact('new',2000)]) {
    const restarted = worker([...branch,later])
    restarted.context(entry)
    await restarted.request({messages:[prompt]})
    assert.deepEqual(restarted.frames,[])
  }
})

test('stale context cannot attach to another branch, idle side turn, or a summarizer sharing the chat model', async()=>{
  const a = compact('first'), b = compact('second',2000), branch = [a]
  const w = worker(branch)
  w.context(a)
  branch.push(b)
  await w.request({input:'分支变更'})
  w.context(b,{...w.ctx,isIdle:()=>true})
  await w.request({input:'旁路'})
  w.context(b)
  w.hooks.session_before_compact({},w.ctx)
  await w.request({input:'压缩'})
  w.context(b)
  w.hooks.agent_end({},w.ctx)
  await w.request({input:'取消后'})
  assert.deepEqual(w.frames,[])
  w.context(b)
  await w.request({input:'主请求'})
  assert.deepEqual(w.frames.map(f=>f.snapshot.entryId),['second'])
})

test('Responses, chat and tool arguments keep visible text and schemas but exclude replay secrets and media bytes',async()=>{
  const entry = compact('safe'), w = worker([entry],()=>Buffer.byteLength)
  const image = Buffer.alloc(65537,0xab), base64 = image.toString('base64')
  const url = 'data:image/png;base64,'+base64
  const schema = {type:'object',properties:{apiKey:{type:'string'},thinking:{type:'string'},token:{type:'number'}}}
  const args = '{ "path": "notes.txt", "line": 4 }'
  const payload = {apiKey:'PRIVATE',headers:{authorization:'PRIVATE'},instructions:'完整系统提示',
    input:[{type:'reasoning',encrypted_content:'PRIVATE',summary:[{text:'PRIVATE'}]},
      {role:'assistant',reasoning_content:'PRIVATE',reasoning_details:[{text:'PRIVATE'}],content:[
        {type:'text',text:'PRIVATE'},{type:'text',hidden:true,text:'PRIVATE'},{type:'text',text:'<think>PRIVATE</think>可见回复'}]},
      {type:'function_call',arguments:JSON.stringify({file:url,auth_token:'PRIVATE',path:'picture.png'})},
      {type:'function_call',arguments:args},
      {role:'user',content:[{type:'input_text',text:'用户原文 <think>示例</think>'},{type:'input_image',image_url:url}]}],
    tools:[{type:'function',name:'upload',parameters:schema}]}
  const original = structuredClone(payload)
  w.context(entry,w.ctx,[{role:'assistant',content:[{type:'thinking',thinking:'PRIVATE'}]}])
  await w.request(payload)
  assert.deepEqual(payload,original)
  const {payload:safe,counts} = w.frames[0].snapshot
  assert.doesNotMatch(JSON.stringify(safe),/PRIVATE|q6urq6urq6ur/)
  assert.deepEqual(safe.tools,payload.tools)
  assert.equal(safe.input[0].content.at(-1).text,'可见回复')
  const recorded = JSON.parse(safe.input[1].arguments)
  assert.equal(recorded.path,'picture.png')
  assert.match(recorded.file,/image\/png.*65537 B.*data URL/)
  assert(recorded.file.includes(createHash('sha256').update(image).digest('hex')))
  assert.equal(safe.input[2].arguments,args)
  assert.equal(safe.input[3].content[0].text,payload.input[4].content[0].text)
  assert.equal(safe.input[3].content[1].image_url,recorded.file)
  assert.deepEqual(counts.messages,safe.input.map(m=>Buffer.byteLength(JSON.stringify(m))))
})

test('Anthropic tools and Gemini function parts retain their arguments and omit signed reasoning',async()=>{
  const entry = compact('multi')
  const bytes = 'AQIDBA=='
  for (const [api,payload] of [
    ['anthropic-messages',{system:[{type:'text',text:'规则'}],messages:[{role:'assistant',content:[
      {type:'thinking',thinking:'PRIVATE'},{type:'redacted_thinking',data:'PRIVATE'},
      {type:'tool_use',name:'send',input:{text:'可见内容',api_key:'PRIVATE',image:{type:'base64',media_type:'image/png',data:bytes}}}]}]}],
    ['google-generative-ai',{contents:[{role:'model',parts:[{thought:true,text:'PRIVATE'},
      {functionCall:{name:'send',args:{text:'可见内容'}},thoughtSignature:'PRIVATE'},
      {inlineData:{mimeType:'image/png',data:bytes}}]}]}]
  ]) {
    const w = worker([entry],()=>{throw Error('no native tokenizer')})
    w.ctx.model = {api,provider:'edge',id:'deployed'}
    w.context(entry)
    await w.request(payload)
    const {snapshot} = w.frames[0], text = JSON.stringify(snapshot.payload)
    assert.doesNotMatch(text,/PRIVATE|AQIDBA/)
    assert.match(text,/可见内容/)
    assert.match(text,/image\/png.*4 B/)
    assert.equal(snapshot.counts,undefined)
    assert.equal(snapshot.api,api)
  }
})

test('a channel replaced during tokenizer loading never receives the previous session payload', async()=>{
  const entry = compact('delayed'), loading = Promise.withResolvers()
  const w = worker([entry],()=>loading.promise)
  w.context(entry)
  const request = w.request({input:'A'})
  w.hooks.session_start({}, {...w.ctx,sessionManager:{getSessionId:()=> 'B'}})
  loading.resolve(Buffer.byteLength)
  await request
  assert.deepEqual(w.frames,[])
})
