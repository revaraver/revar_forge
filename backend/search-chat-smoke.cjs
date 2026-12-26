'use strict'
// node backend/search-chat-smoke.cjs — private standalone daemon and FOMP, loopback model only.
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const http = require('node:http'), {once} = require('node:events')
const {randomUUID} = require('node:crypto')
const {privateProfile,openDaemon,until} = require('./empty-chat-smoke.cjs')
const {respond,text,tools,call:toolCall} = require('./fuse-smoke.cjs')

const query = '星港计划', remembered = '星港计划分镜排版'
const prompt = `请分别搜索其他 Forge 对话中关于${query}和${remembered}的记录，查看上下文并复述当时的问题。`
const question = `上次确定的交付内容是什么？记录号 ${randomUUID()}`
const name = `${query}分镜排期`
const answer = `${name}已确认。`

// Import through the normal primary database migration. Only the reply matches,
// so the neighboring question cannot be recovered from a title or hit snippet.
function seed(base,cwd,id) {
  const dir = path.join(base,'home','.omp','agent','sessions','--project--')
  const now = Date.now()-2000, timestamp = new Date(now).toISOString()
  const rows = [
    {type:'session',version:3,id,title:'交付记录',cwd,timestamp},
    {type:'message',id:'00000001',parentId:null,timestamp,
      message:{role:'user',attribution:'user',content:question,timestamp:now}},
    {type:'message',id:'00000002',parentId:'00000001',timestamp:new Date(now+1000).toISOString(),
      message:{role:'assistant',content:[{type:'text',text:answer}],stopReason:'stop',timestamp:now+1000}}
  ]
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,id+'.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
}

async function main() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-search-chat-'))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data')
  const id = randomUUID(), target = randomUUID(), workers = new Set()
  let daemon, modelError, ticket, completed = false
  function model(body) {
    assert.equal(body.model,'demo-root')
    if (!body.tools?.length) return text('离线检索')
    const msg = body.messages.at(-1)
    assert(!completed,'Unexpected model turn after context')
    if (msg.role==='user') {
      assert(JSON.stringify(msg.content).includes(prompt))
      assert(body.tools.some(t=>t.function?.name==='forge_chat'),'Missing native forge_chat')
      return tools(toolCall('search_1','forge_chat',{action:'search',query,source:'omp'}))
    }
    assert.equal(msg.role,'tool',JSON.stringify(msg))
    const value = JSON.parse(msg.content)
    assert(!value.error,value.error)
    if (!ticket) {
      assert.deepEqual(value.items.map(hit=>hit.id),[target])
      const hit = value.items[0]
      assert.equal(hit.source,'omp')
      assert.equal(hit.role,'assistant')
      assert(hit.snippet.includes(query))
      assert(!msg.content.includes(question))
      assert.match(hit.ticket,/^hit_.+/)
      ticket = hit.ticket
      return tools(toolCall('search_2','forge_chat',{action:'search',query:remembered,source:'omp'}))
    }
    if (value.items) {
      assert.deepEqual(value.items.map(hit=>hit.id),[target])
      const hit=value.items[0]
      assert.equal(hit.matchedText,name)
      assert.equal(hit.distance,1)
      assert.notEqual(hit.ticket,ticket)
      return tools(toolCall('context_1','forge_chat',{action:'context',ticket:hit.ticket}))
    }
    assert.equal(value.id,target)
    assert.equal(value.source,'omp')
    assert.deepEqual(value.messages,[{role:'user',text:question},{role:'assistant',text:answer}])
    completed = true
    return text(value.messages[0].text)
  }
  const server = http.createServer(async(req,res)=>{
    if (req.method!=='POST') return res.writeHead(404).end()
    try {
      let input = ''
      req.setEncoding('utf8')
      for await (const chunk of req) input += chunk
      const body = JSON.parse(input)
      respond(res,body,model(body))
    } catch (error) {
      modelError ??= error
      res.writeHead(400).end()
    }
  })
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    Object.assign(process.env,{APPDATA:path.join(base,'roaming'),LOCALAPPDATA:path.join(base,'local'),
      HERMES_HOME:path.join(base,'hermes')})
    privateProfile(base,cwd,dataDir,server.address().port)
    assert.equal(process.env.FORGE_CONFIG_ROOT,path.join(base,'home','.omp'))
    seed(base,cwd,target)
    daemon = await openDaemon(dataDir,event=>{if (event.type==='worker') workers.add(event.sid)})
    const {call} = daemon
    await call('searchSources',{sources:['omp']})
    const storage = await call('refreshConversationStorage')
    assert.equal(storage.mode,'sqlite',storage.error)
    assert.equal(storage.file,path.join(dataDir,'conversations.sqlite'))
    assert.equal(storage.pending,0,storage.error)
    const session = await call('connect',{id,cwd})
    assert.equal(session.sid,id)
    assert.equal(session.state.model.provider,'demo-local')
    assert.equal(session.state.model.id,'demo-root')
    const rpc = (type,fields={})=>call('rpc',{id,cmd:{type,...fields}})
    await rpc('prompt',{message:prompt})
    await until('forge_chat search and context',async()=>{
      if (modelError) throw modelError
      return completed && (await rpc('get_state')).isSettled
    })
    const {messages} = await rpc('get_messages')
    const results = messages.filter(m=>m.role==='toolResult' && m.toolName==='forge_chat')
    assert.deepEqual(results.map(m=>m.details.action),['search','search','context'])
    const final = messages.findLast(m=>m.role==='assistant')
    assert(JSON.stringify(final.content).includes(question))
    assert.deepEqual([...workers],[id],'Read-only search must not start the target worker')
    await call('release',{id})
    if (modelError) throw modelError
  } catch (error) { throw modelError || error }
  finally {
    try { await daemon?.close() }
    finally {
      server.close()
      server.closeAllConnections()
      process.chdir(original)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:200})
    }
  }
}
main().then(()=>console.log('Private forge_chat smoke passed: Chinese OMP search ticket retrieved another conversation’s original messages'))
  .catch(error=>{console.error(error);process.exitCode=1})
