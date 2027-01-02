// node backend/topic-chat-smoke.cjs — three real FOMP sessions, only the provider is simulated.
'use strict'
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto'), {once} = require('node:events')
const ompPath = process.env.FORGE_OMP || path.resolve(__dirname,'../.forge-runtime-standalone/runtime/omp/fomp.exe')
process.env.FORGE_OMP = ompPath
const {profile,respond,text,tools,call} = require('./fuse-smoke.cjs')
const {until} = require('./empty-chat-smoke.cjs')

async function main() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-topic-chat-'))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data'), source = randomUUID()
  const name = '星港试航', ownerRole = '航程统筹'
  const rounds = [{mode:'new',role:'轨道设计'},{mode:'join',role:'燃料核算'}].map(({mode,role})=>({
    mode,role,task:'TASK_'+randomUUID(),work:'WORK_'+randomUUID(),gate:Promise.withResolvers()
  }))
  const starts = [], diagnostics = []
  const peerTask = 'PEER_'+randomUUID()
  let bridge, current, groupId, error
  const invoke = (id,input)=>tools(call(id,'forge_chat',input))
  async function model({messages,tools:catalog}) {
    if (!catalog?.length) return text('Offline title')
    assert(catalog.some(t=>t.function?.name==='forge_chat'),'Missing native forge_chat')
    const last = messages.at(-1), input = JSON.stringify(last.content)
    const users = JSON.stringify(messages.filter(m=>m.role==='user'))
    const r = current, {mode,role,task,work} = r
    if (last.role==='tool') {
      assert(input.includes('{'),input.slice(0,600))
      const value = JSON.parse(last.content)
      assert(!value.error,value.error)
      if (r.peer) {
        assert.equal(value.status,'sent')
        assert.equal(value.sessionId,rounds[1].sid)
        return text('PEER_SENT')
      }
      if (users.includes(task)) {
        assert(!r.saved,'Repeated work receipt')
        assert(!users.includes(name),'First brief repeated on a tool continuation')
        assert.equal(value.ok,true)
        assert.equal(value.groupId,groupId)
        assert(!value.group,'Writing a brief echoed the entire board')
        const {group} = await bridge.topics({op:'get',sid:r.sid})
        assert.equal(value.version,group.version)
        assert.equal(group.members.find(m=>m.sid===r.sid)?.work,work)
        r.saved = true
        return text('SAVED_'+mode)
      }
      assert(!r.sid,'Repeated creation receipt')
      assert.equal(value.created,true)
      assert.equal(value.status,'sent')
      assert(value.sessionId && value.sessionId!==source)
      r.sid = value.sessionId
      return text('CREATED_'+mode)
    }
    assert.equal(last.role,'user',input.slice(0,400))
    if (r.peer) {
      if (input.includes(peerTask)) {
        assert(input.includes(`session://${rounds[0].sid}`),'Missing sibling source')
        return text('PEER_RECEIVED')
      }
      assert(input.includes('你去教那个燃料核算'))
      return invoke('peer',{action:'send',targetRole:rounds[1].role,message:peerTask,listen:false})
    }
    if (input.includes(task)) {
      assert(!r.delivered,'Duplicate contact')
      assert(input.includes(`session://${source}`),'Missing sender')
      for (const field of [name,ownerRole,role]) assert(users.includes(field),`Missing ${field} on first contact`)
      if (mode==='join') assert(users.includes(rounds[0].work),'New member missed existing work')
      r.delivered = true
      // The parent must already be idle when work changes. Do not depend on worker startup order.
      await r.gate.promise
      return invoke('work_'+mode,{action:'topic',topicOp:'work',text:work})
    }
    if (input.includes('CREATE_'+mode)) {
      assert(!r.sent,'Duplicate create')
      assert(!users.includes(rounds[0].work),'Acknowledged work repeated on next task')
      r.sent = true
      const topic = mode==='new' ? {mode,name,role,ownerRole} : {mode,role}
      return invoke('create_'+mode,{action:'create',topic,title:role+'任务',message:task,listen:false})
    }
    if (input.includes('READ_'+mode)) {
      assert(!r.read,'Duplicate parent read')
      assert.equal(users.split(work).length-1,1,'Expected one work update on the next parent prompt')
      assert(users.includes(role),'Work update missing author role')
      if (mode==='join') assert(!users.includes(rounds[0].work),'Old work repeated with new work')
      r.read = true
      return text('READ_OK_'+mode)
    }
    assert(input.includes('NO_CHANGES'),`Unsolicited model request: ${input.slice(0,400)}`)
    for (const item of rounds) assert(!users.includes(item.work),'Repeated work without a change')
    return text('NO_CHANGES_OK')
  }
  const server = http.createServer(async(req,res)=>{
    if (req.method!=='POST' || req.url!=='/v1/chat/completions') return res.writeHead(404).end()
    try {
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      respond(res,body,await model(body))
    } catch (e) { error ??= e; res.writeHead(400).end() }
  })
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    for (const key of Object.keys(process.env)) if (!/^(SystemRoot|WINDIR|COMSPEC|PATH|PATHEXT)$/i.test(key)) delete process.env[key]
    profile(base,cwd,dataDir,server.address().port,true)
    Object.assign(process.env,{APPDATA:base,LOCALAPPDATA:base,FORGE_PRIVATE_ROOT:base,TEMP:base,TMP:base,
      OMP_DAEMON_DIR:path.join(base,'daemon'),HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
    const file = path.join(process.env.PI_CODING_AGENT_DIR,'config.yml')
    const config = JSON.parse(fs.readFileSync(file,'utf8'))
    config.models = {offline:true}
    config.advisor = {enabled:false}
    fs.writeFileSync(file,JSON.stringify(config))
    bridge = require('./omp.cjs')({ompPath,dataDir,modes:new Map(),broadcast:({id,frame})=>{
      if (frame?.type==='agent_start') starts.push(id)
      if (frame?.message?.isError || frame?.message?.errorMessage || frame?.type==='extension_ui_request') diagnostics.push(JSON.stringify(frame).slice(0,500))
    }})
    require('./scopes.cjs')({dataDir,broadcast(){}}).scopeUpdate({scope:'global',patch:{approvalMode:'yolo'}})
    await bridge.connect({id:source,cwd})
    const rpc = (id,type,args)=>bridge.rpc({id,cmd:{type,...args}})
    const messages = async id=>(await rpc(id,'get_messages')).messages
    async function settled(id,answer) {
      await until(answer,async()=>{
        if (error) throw error
        if (!(await rpc(id,'get_state')).isSettled) return false
        return (await messages(id)).some(m=>m.role==='assistant' && JSON.stringify(m.content).includes(answer))
      },24000)
    }
    const expected = []
    for (const r of rounds) {
      current = r
      await rpc(source,'prompt',{message:'CREATE_'+r.mode})
      await settled(source,'CREATED_'+r.mode)
      await until('first contact '+r.mode,()=>{ if (error) throw error; return r.delivered },12000)
      const {groups} = await bridge.topics({op:'list'})
      assert.equal(groups.length,1)
      const [group] = groups
      groupId ??= group.id
      assert.equal(group.id,groupId)
      assert.equal(group.name,name)
      assert.equal(group.ownerSid,source)
      assert.equal(group.members.find(m=>m.sid===source)?.role,ownerRole)
      const child = group.members.find(m=>m.sid===r.sid)
      assert.equal(child?.parentSid,source)
      assert.equal(child.role,r.role)
      expected.push(source,r.sid)
      assert.deepEqual(starts,expected)
      r.gate.resolve()
      await settled(r.sid,'SAVED_'+r.mode)
      assert.deepEqual(starts,expected,'Posting work woke another session')
      expected.push(source)
      await rpc(source,'prompt',{message:'READ_'+r.mode})
      await settled(source,'READ_OK_'+r.mode)
    }
    await rpc(source,'prompt',{message:'NO_CHANGES'})
    await settled(source,'NO_CHANGES_OK')
    assert.deepEqual(starts,[...expected,source],'Unexpected session wake-up')
    const journal = JSON.stringify(await messages(source))
    for (const r of rounds) assert(!journal.includes(r.work),'Transient brief leaked into parent history')
    current = {peer:true}
    await rpc(rounds[0].sid,'prompt',{message:'行了，我觉得差不多得了你去教那个燃料核算，去算剩下的航程吧'})
    await Promise.all([settled(rounds[0].sid,'PEER_SENT'),settled(rounds[1].sid,'PEER_RECEIVED')])
    assert.deepEqual(starts,[...expected,source,rounds[0].sid,rounds[1].sid],'Sibling contact woke extra sessions')
    if (error) throw error
  } catch (e) { console.error({mode:current?.mode,starts,diagnostics}); throw error || e }
  finally {
    for (const r of rounds) r.gate.resolve()
    server.close()
    server.closeAllConnections()
    try {
      if (bridge) {
        for (const w of await bridge.workers()) if (w.busy) await bridge.rpc({id:w.id,cmd:{type:'abort'}})
        await until('cleanup',async()=>!(await bridge.workers()).some(w=>w.busy),5000)
        await bridge.drain()
      }
    } finally { process.chdir(original); await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:150}) }
  }
}
main().then(()=>console.log('Topic chat OK: first-contact membership, join snapshot, work, one-shot parent updates, explicit sibling contact'))
  .catch(error=>{console.error(error);process.exitCode=1})
