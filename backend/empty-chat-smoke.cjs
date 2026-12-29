'use strict'
// node backend/empty-chat-smoke.cjs — installed daemon + OMP, only the model is simulated.
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const http = require('node:http'), {once} = require('node:events')
const {randomUUID} = require('node:crypto'), {setTimeout:delay} = require('node:timers/promises')
const {profile,respond,text,tools,call:toolCall} = require('./fuse-smoke.cjs')

const installed = process.argv.includes('--installed')
const pkg = path.resolve(__dirname,installed?'../revar_forge':'../.forge-runtime-standalone')
const backend = path.join(pkg,'backend')
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

function privateProfile(base,cwd,dataDir,port) {
  profile(base,cwd,dataDir,port,true)
  const home = path.join(base,'home'), agent = path.join(home,'.omp','agent')
  fs.mkdirSync(home)
  fs.renameSync(path.join(base,'.omp'),path.join(home,'.omp'))
  const file = path.join(agent,'config.yml')
  const config = JSON.parse(fs.readFileSync(file,'utf8'))
  config.models = {offline:true}
  config.advisor = {enabled:false}
  fs.writeFileSync(file,JSON.stringify(config))
  // Do not inherit the caller's archive, legacy sessions or broker selection.
  for (const key of Object.keys(process.env)) if (/^(FORGE_|ORBIT_|PI_|OMP_)/i.test(key)) delete process.env[key]
  Object.assign(process.env,{FORGE_PRIVATE_ROOT:base,TEMP:base,TMP:base,
    HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost'})
  if (installed) process.env.FORGE_UPDATE_SMOKE_ROOT = pkg
  const runtime = require(path.join(backend,'locations.cjs'))
  assert.equal(runtime.standalone,true)
  assert.equal(runtime.primary,true)
  assert.equal(runtime.dataDir,dataDir)
  assert.equal(runtime.agent,agent)
  assert.equal(runtime.ompPath,path.join(pkg,'runtime','omp','fomp.exe'))
  assert.equal(process.env.FORGE_NODE,path.join(pkg,'runtime','node','node.exe'))
}

async function until(label,check,timeout=45000) {
  const end = Date.now()+timeout
  do {
    if (await check()) return
    await delay(100)
  } while (Date.now()<end)
  assert.fail(`Timed out waiting for ${label}`)
}

async function openDaemon(dataDir,onEvent) {
  const descriptor = path.join(dataDir,'broker.json')
  assert(!fs.existsSync(descriptor),'Refusing to attach to an existing daemon')
  let disconnected = false
  const client = require(path.join(backend,'client.cjs'))(event=>{
    if (event.type==='disconnect') disconnected = true
    onEvent(event)
  })
  assert.equal((await client('brokerStatus')).legacy,false)
  const broker = JSON.parse(fs.readFileSync(descriptor,'utf8'))
  assert.equal(path.relative(backend,broker.root),'')
  // client.cjs can auto-start another daemon on a new call after disconnect.
  const call = (method,params)=>{
    assert(!disconnected,'Private daemon disconnected')
    return client(method,params)
  }
  async function close() {
    if (disconnected) return
    assert.equal(JSON.parse(fs.readFileSync(descriptor,'utf8')).pipe,broker.pipe)
    // On assertion failure either worker may still be waiting for the other.
    const workers = await call('workers')
    const releases = await Promise.allSettled(workers.filter(w=>w.busy).map(worker=>
      call('release',{id:worker.id,expected:worker,interrupt:true})))
    await call('shutdown')
    await until('private daemon exit',()=>disconnected && !fs.existsSync(descriptor),15000)
    for (const result of releases) if (result.status==='rejected') throw result.reason
  }
  async function closeAndReclaim() {
    // Exercise the real idle sweep without a timer race or a second SQL writer.
    await close()
    assert(!fs.existsSync(descriptor))
    const runtime = require(path.join(backend,'locations.cjs'))
    assert.equal(runtime.dataDir,dataDir)
    assert.equal(runtime.primary,true)
    const storage = require(path.join(backend,'conversation-sync.cjs'))({dataDir,sessionDir:runtime.sessions,
      legacyDir:path.join(runtime.agent,'sessions'),ompPath:runtime.ompPath})
    try {
      await storage.ready
      await storage.sweepIdle()
      const status = storage.status()
      assert.equal(status.mode,'sqlite',status.error)
      assert(!status.error,status.error)
    } finally { await storage.close() }
  }
  return {call,close,closeAndReclaim,pipe:broker.pipe}
}

async function main() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-empty-chat-'))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data'), source = randomUUID()
  const first = {marker:'SOURCE_FIRST',message:'TARGET_FIRST',answer:`FIRST_${randomUUID()}`,ack:'SOURCE_SENT',listen:false}
  const second = {marker:'SOURCE_SECOND',message:'TARGET_SECOND',answer:`SECOND_${randomUUID()}`,ack:'SOURCE_WAITING',listen:true}
  const confirmed = 'SOURCE_CONFIRMED'
  const dispatchTitle = '数值设计任务核对'
  const rounds = [first,second]
  for (const round of rounds) round.gate = Promise.withResolvers()
  let daemon, target, current, modelError, sourceStarts = 0, confirmations = 0
  const workerIds = new Set()
  const observe = event=>{
    if (event.type==='worker') workerIds.add(event.sid)
    if (event.type==='rpc' && event.id===source && event.frame.type==='agent_start') sourceStarts++
  }

  async function model(body) {
    assert.equal(body.model,'demo-root')
    if (!body.tools?.length) return text('Offline title')
    const msg = body.messages.at(-1), last = JSON.stringify(msg)
    assert(current,'Unexpected model turn before the first prompt')
    if (msg.role==='tool') {
      const value = JSON.parse(msg.content)
      assert(!value.error,value.error)
      assert.equal(value.sessionId,target.id)
      assert.equal(value.created,false)
      assert.equal(value.reply,undefined)
      assert.match(value.ticket,uuid)
      assert(!current.receipt,'Duplicate forge_chat receipt')
      if (current===first) assert.equal(value.status,'sent')
      else {
        assert(['queued','running'].includes(value.status),`Expected pending receipt, got ${value.status}`)
        assert.notEqual(value.ticket,first.receipt.ticket)
        assert.equal(value.subscribed,true)
        assert.deepEqual(await daemon.call('chatTarget',{sid:source,ticket:value.ticket}),{sessionId:target.id})
        assert.equal(await daemon.call('chatTarget',{sid:target.id,ticket:value.ticket}),null)
      }
      current.receipt = value
      return text(current.ack)
    }
    if (last.includes(current.marker)) {
      assert.equal(msg.role,'user')
      assert(last.includes(target.id),'Missing full target ID in human turn')
      assert(body.tools.some(t=>t.function?.name==='forge_chat'),'Missing native forge_chat tool')
      // Command mode advertises discoverable tools through the eval prelude.
      const catalog = JSON.stringify(body.tools)
      assert.match(catalog,/\bforge_workspace\b/)
      assert.doesNotMatch(catalog,/\borbit_(chat|workspace)\b/)
      assert(!current.sent,'Duplicate send')
      current.sent = true
      const args = {action:'send',sessionId:target.id,message:current.message,listen:current.listen,
        title:current===first ? dispatchTitle : '后续消息不得改名'}
      // The first send exercises the default preflight on a genuinely empty journal.
      if (current===second) args.readHistory=false
      return tools(toolCall('chat_'+current.marker,'forge_chat',args))
    }
    if (last.includes(current.message)) {
      const round = current
      assert(last.includes(`session://${source}`),'Missing sender in target contact')
      assert(!round.delivered,'Duplicate target turn')
      round.delivered = true
      await round.gate.promise
      return text(round.answer)
    }
    assert(current===second && second.released,'Unexpected source wake-up')
    assert(last.includes(`session://${target.id}`) && last.includes(second.receipt.ticket) && last.includes(second.answer),
      'Missing async answer or wrong ticket in latest source message')
    assert.equal(++confirmations,1,'Duplicate async wake-up')
    return text(confirmed)
  }

  const server = http.createServer(async(req,res)=>{
    if (req.method!=='POST') return res.writeHead(404).end()
    try {
      let input = ''
      req.setEncoding('utf8')
      for await (const chunk of req) input += chunk
      const body = JSON.parse(input)
      respond(res,body,await model(body))
    } catch (error) {
      modelError ??= error
      res.writeHead(400).end()
    }
  })
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    privateProfile(base,cwd,dataDir,server.address().port)
    daemon = await openDaemon(dataDir,observe)
    const call = (method,params)=>daemon.call(method,params)
    const parent = await call('projectEdit',{action:'create',name:'游戏开发',cwd})
    const leaf = await call('projectEdit',{action:'create',name:'数值设计',parentId:parent.projectId})
    target = await call('createEmptyConversation',{cwd,projectId:leaf.projectId})
    assert.match(target.id,uuid)
    assert.notEqual(target.id,source)
    assert.equal(target.source,'omp')
    assert.equal(target.projectId,leaf.projectId)
    assert.equal(target.cwd,cwd)
    assert(path.isAbsolute(target.file))

    async function checkProject(empty) {
      const {nodes,members} = await call('projectTree')
      assert.equal(nodes.find(n=>n.id===leaf.projectId)?.parentId,parent.projectId)
      assert.equal(members['sid:'+target.id],leaf.projectId)
      assert.deepEqual((await call('scopeGet',{id:target.id,cwd})).projectPath,['游戏开发','数值设计'])
      const rows = (await call('history')).filter(row=>row.source==='omp')
      assert.deepEqual(rows.map(r=>r.id).sort(),empty?[target.id]:[source,target.id].sort())
      const row = rows.find(r=>r.id===target.id)
      assert.equal(row.cwd,cwd)
      assert.equal(row.file,target.file)
      if(!empty)assert.equal(row.title,dispatchTitle)
      if (empty) assert.deepEqual(await call('transcript',{file:target.file}),[])
      assert.deepEqual(await call('workers'),[])
      assert.deepEqual([...workerIds].sort(),empty?[]:[source,target.id].sort())
    }
    await checkProject(true)
    const oldPipe = daemon.pipe
    await daemon.close()
    daemon = await openDaemon(dataDir,observe)
    assert.notEqual(daemon.pipe,oldPipe)
    await checkProject(true)
    console.log('Empty target survived private daemon restart with its project and no worker')

    const session = await call('connect',{id:source,cwd})
    assert.equal(session.sid,source)
    assert.equal(session.state.model.provider,'demo-local')
    assert.equal(session.state.model.id,'demo-root')
    assert.deepEqual((await call('workers')).map(w=>w.sid),[source])
    const rpc = (id,type,fields={})=>call('rpc',{id,cmd:{type,...fields}})
    const messages = async id=>(await rpc(id,'get_messages')).messages
    const contains = (m,value)=>JSON.stringify(m.content ?? '').includes(value)
    async function settled(id,answer) {
      await until(`${id} to settle with ${answer}`,async()=>{
        if (modelError) throw modelError
        const worker = (await call('workers')).find(w=>w.id===id)
        if (!worker || worker.busy) return false
        assert.equal(worker.sid,id)
        assert(!worker.fuseRootSid)
        const state = await rpc(id,'get_state')
        assert.equal(state.sessionId,id)
        assert.equal(state.model.provider,'demo-local')
        assert.equal(state.model.id,'demo-root')
        if (id===target.id) assert.equal(path.relative(target.file,state.sessionFile),'')
        return state.isSettled && (await messages(id)).some(m=>m.role==='assistant' && contains(m,answer))
      })
    }
    for (const round of rounds) {
      current = round
      await rpc(source,'prompt',{message:`${round.marker} 请用 forge_chat 联系普通对话 ${target.id}，只发送一次。`})
      await settled(source,round.ack)
      assert(round.sent && round.receipt)
      await until('target model request',()=>{
        if (modelError) throw modelError
        return round.delivered
      })
      // Only let the target finish after the source has ended its tool turn.
      assert.equal(sourceStarts,round===first?1:2,'Unexpected source turn before target reply')
      round.released = true
      round.gate.resolve()
      await settled(target.id,round.answer)
      assert.equal((await rpc(target.id,'get_state')).sessionName,dispatchTitle)
      assert.equal((await call('workers')).find(w=>w.id===target.id).title,dispatchTitle)
      if (round===first) {
        await delay(500)
        assert.equal(sourceStarts,1,'listen:false woke the source')
        assert(!(await messages(source)).some(m=>m.customType==='forge-contact-reply' || contains(m,first.answer)))
        console.log('Default history check: sent once, target answered, source stayed idle')
      } else {
        await settled(source,confirmed)
        assert.equal(sourceStarts,3,'Expected one new turn for the async reply')
        assert.equal(confirmations,1)
      }
    }
    const contacts = (await messages(target.id)).filter(m=>m.customType==='forge-contact')
    assert.deepEqual(contacts.map(m=>m.details.ticket),rounds.map(r=>r.receipt.ticket))
    for (const [i,m] of contacts.entries()) {
      assert.equal(m.details.sourceId,source)
      assert.equal(m.details.listen,rounds[i].listen)
      assert(contains(m,rounds[i].message))
    }
    const log = await messages(source)
    const results = log.filter(m=>m.role==='toolResult' && m.toolName==='forge_chat')
    assert.deepEqual(results.map(m=>[m.details.action,m.details.sessionId,m.details.ticket]),
      rounds.map(r=>['send',target.id,r.receipt.ticket]))
    assert(!log.some(m=>contains(m,first.answer)))
    const replies = log.filter(m=>m.customType==='forge-contact-reply')
    assert.equal(replies.length,1)
    assert.equal(replies[0].details.ticket,second.receipt.ticket)
    assert.equal(replies[0].details.sessionId,target.id)
    assert.equal(replies[0].details.status,'completed')
    assert(contains(replies[0],second.answer))
    await call('release',{id:target.id})
    await call('release',{id:source})
    await checkProject(false)
    const saved = await call('transcript',{file:target.file})
    const answers = saved.filter(m=>m.role==='assistant')
    assert.equal(answers.length,2)
    assert(contains(answers[0],first.answer) && contains(answers[1],second.answer))
    if (modelError) throw modelError
  } catch (error) { throw modelError || error }
  finally {
    for (const round of rounds) round.gate.resolve()
    try { await daemon?.close() }
    finally {
      server.close()
      server.closeAllConnections()
      process.chdir(original)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:200})
    }
  }
}
module.exports={privateProfile,openDaemon,until}
if(require.main===module)main().then(()=>console.log('Empty chat smoke passed: sent without wake-up, then one asynchronous reply and confirmation'))
  .catch(error=>{console.error(error);process.exitCode=1})
