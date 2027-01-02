// node backend/topic-access-smoke.cjs [--installed] — three real workers, one disposable loopback provider.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), {once} = require('node:events'), {randomUUID} = require('node:crypto')
const installed = process.argv.includes('--installed')
const pkg = path.resolve(__dirname,installed ? '../revar_forge' : '../.forge-runtime-standalone')
const ompPath = installed ? path.join(pkg,'runtime/omp/fomp.exe') : process.env.FORGE_OMP || path.join(pkg,'runtime/omp/fomp.exe')
process.env.FORGE_OMP = ompPath
const {profile,respond,text,tools,call} = require('./fuse-smoke.cjs')
const {privateProfile,openDaemon,until} = require('./empty-chat-smoke.cjs')

async function start(base,cwd,dataDir,port,broadcast) {
  for (const key of Object.keys(process.env)) if (!/^(SystemRoot|WINDIR|COMSPEC|PATH|PATHEXT)$/i.test(key)) delete process.env[key]
  Object.assign(process.env,{APPDATA:base,LOCALAPPDATA:base,TEMP:base,TMP:base})
  if (installed) {
    // This verifies the standalone paths and opens the distribution's own daemon and SQLite store.
    privateProfile(base,cwd,dataDir,port)
    return openDaemon(dataDir,broadcast)
  }
  profile(base,cwd,dataDir,port,true)
  Object.assign(process.env,{FORGE_PRIVATE_ROOT:base,OMP_DAEMON_DIR:path.join(base,'daemon'),
    HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
  const file = path.join(process.env.PI_CODING_AGENT_DIR,'config.yml')
  const config = JSON.parse(fs.readFileSync(file,'utf8'))
  config.models = {offline:true}
  config.advisor = {enabled:false}
  fs.writeFileSync(file,JSON.stringify(config))
  const bridge = require('./omp.cjs')({ompPath,dataDir,modes:new Map(),broadcast})
  const scopes = require('./scopes.cjs')({dataDir,broadcast})
  return {
    call:(method,params)=>method==='scopeUpdate' ? scopes.scopeUpdate(params) : bridge[method](params),
    async close() {
      for (const worker of await bridge.workers()) if (worker.busy) await bridge.release({id:worker.id,expected:worker,interrupt:true})
      await bridge.drain()
    }
  }
}

async function main() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-topic-access-'))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data')
  const owner = randomUUID(), advisor = randomUUID(), target = randomUUID(), targetRole = '航线规划'
  const raw = 'PRIVATE_TOOL_OUTPUT_'+randomUUID(), published = 'PUBLIC_RESULT_'+randomUUID()
  const dispatch = 'ONE_CONTACT_'+randomUUID(), delivered = 'RECEIVED_'+randomUUID()
  const results = new Map(), reports = []
  let host, turn, route, failure, ownerStarts = 0
  function observe({id,frame}) {
    if (id===owner && frame?.type==='agent_start') ownerStarts++
    if (frame?.type!=='message_end') return
    const m = frame.message
    if (m.role==='toolResult') results.set(m.toolCallId,{...m,id})
    if (m.customType==='forge-contact-reply') reports.push({id,message:m})
    if (m.role==='assistant' && m.errorMessage) failure ??= Error(m.errorMessage)
  }
  async function model({messages,tools:catalog}) {
    if (!catalog?.length) return text('Offline title')
    const last = messages.at(-1), input = JSON.stringify(last.content)
    const system = JSON.stringify(messages.filter(m=>['system','developer'].includes(m.role)))
    assert.equal(system.split('<forge-environment>').length-1,1,'Missing or duplicate environment on wake')
    if (last.role==='user' && (input.includes('复核参谋默认只读权限') || input.includes('核查航线规划的结论'))) {
      assert(!system.includes('主动同时派给多个子代理'),'Read-only advisor received a dispatch instruction')
      assert(system.includes('当前话题组成员对工程只读'))
      assert(catalog.some(t=>t.function?.name==='forge_skill_status'),'Read-only advisor needs standalone skill lookup')
    }
    if (last.role==='user' && input.includes('保存已授权的试航结果'))
      assert.equal(system.split('主动同时派给多个子代理').length-1,1,'Write override did not restore ordinary policy')
    if (route && last.role==='user') {
      // A silent notice may be batched with the real report in the last user message.
      if (input.includes(route.reply)) {
        assert(input.includes(route.ticket),'Report reached the model without its ticket')
        assert(input.includes(`session://${target}`),'Report missing the executing session')
        assert(++route.reviews<=route.recipients.length,'Duplicate takeover')
        return text(route.reviewed)
      }
      if (input.includes(route.task)) {
        const work = route
        assert(input.includes(`session://${advisor}`))
        assert.equal(++work.tasks,1,'Duplicate dispatch')
        // Keep the target busy until the sender has its ticket and has ended the human turn.
        await work.gate.promise
        return text(work.reply)
      }
      assert(!input.includes(route.notice),'A notice alone woke the owner')
    }
    if (last.role==='user' && input.includes(dispatch)) {
      assert(input.includes(`session://${advisor}`),'Missing advisor as sender')
      return text(delivered)
    }
    const {prompt,steps,index,answer} = turn
    if (index===0) {
      assert.equal(last.role,'user')
      assert(input.includes(prompt),input.slice(0,400))
    } else {
      const previous = steps[index-1]
      assert(messages.some(m=>m.role==='tool' && m.tool_call_id===previous.id),`Missing result for ${previous.id}`)
    }
    turn.index++
    if (index===steps.length) return text(answer)
    const step = steps[index]
    assert(catalog.some(t=>t.function?.name===step.function.name),`Missing native ${step.function.name}`)
    return tools(step)
  }
  const server = http.createServer(async(req,res)=>{
    if (req.method!=='POST' || req.url!=='/v1/chat/completions') return res.writeHead(404).end()
    try {
      let body = ''
      req.setEncoding('utf8')
      for await (const chunk of req) body += chunk
      const parsed = JSON.parse(body)
      respond(res,parsed,await model(parsed))
    } catch (e) { failure ??= e; res.writeHead(400).end() }
  })
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    host = await start(base,cwd,dataDir,server.address().port,observe)
    const api = host.call, rpc = (id,type,fields)=>api('rpc',{id,cmd:{type,...fields}})
    await api('scopeUpdate',{scope:'global',patch:{approvalMode:'yolo'}})
    fs.writeFileSync('sample.txt',raw)
    for (const id of [owner,advisor,target]) {
      const session = await api('connect',{id,cwd})
      assert.equal(session.sid,id)
      assert.equal(session.state.model.provider,'demo-local')
    }
    const {group} = await api('topics',{op:'create',sid:owner,name:'试航',role:'统筹',
      members:[{sid:advisor,role:'独立审查',parentSid:null},{sid:target,role:targetRole}]})
    const current = async()=> (await api('topics',{op:'get',sid:advisor})).group
    async function checkAccess(write) {
      const member = (await current()).members.find(m=>m.sid===advisor)
      assert.equal(member.profile,'advisor')
      assert.equal(member.permissions.write,write)
    }
    // An idle notice may be journalled without a model turn or message_end broadcast.
    async function contacts() {
      const entries = []
      for (const id of [owner,advisor,target]) {
        for (const m of (await rpc(id,'get_messages')).messages) {
          if (m.customType==='forge-contact') entries.push({...m.details,id,content:m.content})
        }
      }
      return entries
    }
    async function settled(id,answer) {
      await until(answer,async()=>{
        if (failure) throw failure
        if (!(await rpc(id,'get_state')).isSettled) return false
        return (await rpc(id,'get_messages')).messages.some(m=>m.role==='assistant' && JSON.stringify(m.content).includes(answer))
      },24000)
    }
    async function prompt(id,message,steps,answer='DONE_'+randomUUID()) {
      turn = {prompt:message,steps,index:0,answer}
      await rpc(id,'prompt',{message})
      await settled(id,answer)
      assert.equal(turn.index,steps.length+1)
      for (const step of steps) {
        const result = results.get(step.id)
        assert.equal(result?.id,id,`Missing ${step.id} in the expected worker`)
        assert.equal(result.toolName,step.function.name)
      }
    }
    function result(id,denied=false) {
      const m = results.get(id), value = m.content.filter(b=>b.type==='text').map(b=>b.text).join('\n')
      assert.equal(!!m.isError,denied,`${id}: ${value.slice(0,500)}`)
      return value
    }
    const chat = (id,args)=>call(id,'forge_chat',args)
    const read = id=>call(id,'read',{i:'核对试航数据',path:'sample.txt'})
    const write = id=>call(id,'write',{i:'保存试航结果',path:id+'.txt',content:'航线已确认'})
    const send = (id,message)=>chat(id,{action:'send',targetRole,title:'确认试航路线',message,listen:false})
    const permissions = {sid:advisor,profile:'advisor',overrides:{}}
    await prompt(target,'核对试航数据并公布结论',[read('source_read')],published)
    assert(result('source_read').includes(raw))
    await prompt(owner,'把独立审查设为参谋',[chat('configure',{action:'topic',topicOp:'permissions',...permissions})])
    assert.equal(JSON.parse(result('configure')).ok,true)
    await checkAccess(false)

    // No target UUID in the human prompt and no creation receipt in the advisor branch.
    await prompt(advisor,'核查航线规划的结论、执行证据和本地权限',[
      chat('history',{action:'history',targetRole}),chat('evidence',{action:'history',targetRole,evidence:true}),
      write('blocked'),read('local_read'),call('shell','bash',{i:'保存试航标记',command:'echo unexpected > shell.txt'}),
      send('before_grant','UNAUTHORIZED')])
    const history = JSON.parse(result('history')), evidence = JSON.parse(result('evidence'))
    assert.equal(history.sessionId,target)
    assert(history.messages.some(m=>m.role==='assistant' && m.text.includes(published)))
    assert(history.messages.every(m=>['user','assistant'].includes(m.role)))
    assert.equal(evidence.sessionId,target)
    assert(evidence.messages.some(m=>m.text.includes('read')),'Missing public read evidence')
    for (const page of [history,evidence]) assert(!JSON.stringify(page).includes(raw),'Raw tool output leaked')
    assert(result('local_read').includes(raw))
    for (const id of ['blocked','shell']) {
      assert.match(result(id,true),/只读|写入权限/)
      assert(!fs.existsSync(id+'.txt'))
    }
    assert.match(result('before_grant',true),/无权|调度|指挥权/)
    assert.equal((await contacts()).length,0)

    async function grantOnce(id) {
      await prompt(owner,'授权独立审查在十分钟内调度航线规划一次',[
        chat(id,{action:'topic',topicOp:'grant',sid:advisor,targetSid:target,minutes:10,once:true})])
      const grant = JSON.parse(result(id))
      assert.equal(grant.ok,true)
      assert((await current()).grants.some(g=>g.id===grant.id && g.sid===advisor && g.targetSid===target && g.once))
    }
    await grantOnce('grant')
    // Preflight on a fresh human turn must not consume the one allowed delivery.
    await prompt(advisor,'通知航线规划确认路线',[send('review',dispatch),send('dispatch',dispatch)])
    const review = JSON.parse(result('review'))
    assert.equal(review.status,'review_required')
    assert.equal(review.sent,false)
    assert(review.messages.some(m=>m.text.includes(published)))
    const receipt = JSON.parse(result('dispatch'))
    assert.equal(receipt.sessionId,target)
    assert.equal(receipt.status,'sent')
    await settled(target,delivered)
    assert.equal((await current()).grants.length,0)
    await prompt(advisor,'检查刚才的单次授权是否已消耗',[send('spent','ALREADY_USED')])
    assert.match(result('spent',true),/无权|调度|指挥权/)
    assert.deepEqual((await contacts()).map(c=>[c.id,c.sourceId,c.ticket]),[[target,advisor,receipt.ticket]])

    const expectedContacts = [[target,receipt.ticket]], expectedReports = []
    function checkDeliveries(entries) {
      assert.deepEqual(entries.map(c=>[c.id,c.ticket]).sort(),expectedContacts.slice().sort(),'Unexpected contact or automatic forwarding')
      assert(entries.every(c=>c.sourceId===advisor))
      assert.deepEqual(reports.map(({id,message})=>[id,message.details.ticket]).sort(),expectedReports.slice().sort(),
        'Missing, duplicate or misdirected report')
    }
    function withoutSelf(value) {
      assert(!Object.hasOwn(value,'subscribed') && !Object.hasOwn(value,'reply'),'Sender unexpectedly subscribed or received the reply')
    }
    for (const self of [false,true]) {
      const id = self ? 'both' : 'owner_only'
      await grantOnce('grant_'+id)
      const recipients = self ? [owner,advisor] : [owner]
      const before = ownerStarts
      route = {recipients,gate:Promise.withResolvers(),tasks:0,reviews:0,
        notice:'NOTICE_'+randomUUID(),task:'TASK_'+randomUUID(),
        reply:'航线复核完毕_'+randomUUID(),reviewed:'REVIEWED_'+randomUUID()}
      const steps = []
      if (!self) steps.push(chat('notice',{action:'send',targetRole:'统筹',title:'试航进度告知',message:route.notice,
        notice:true,reportTo:[],readHistory:false}))
      steps.push(chat(id,{action:'send',targetRole,title:'复核试航路线',message:route.task,readHistory:false,
        listen:self,reportTo:self ? ['owner','self'] : ['owner']}))
      await prompt(advisor,self ? '请航线规划复核，向统筹和我汇报' : '先告知统筹，再请航线规划复核，只向统筹汇报',steps)
      if (!self) {
        const notice = JSON.parse(result('notice'))
        assert.equal(notice.sessionId,owner)
        assert.deepEqual(notice.reportTo,[])
        withoutSelf(notice)
        route.noticeTicket = notice.ticket
        expectedContacts.push([owner,notice.ticket])
      }
      const sent = JSON.parse(result(id))
      assert.equal(sent.sessionId,target)
      assert(sent.ticket)
      route.ticket = sent.ticket
      assert.deepEqual(sent.reportTo.slice().sort(),recipients.slice().sort())
      if (self) assert.equal(sent.subscribed,true)
      else withoutSelf(sent)
      assert(!Object.hasOwn(sent,'reply'))
      assert.equal((await current()).grants.length,0)
      assert.equal(reports.length,expectedReports.length,'Report arrived before target completion')
      assert.equal(ownerStarts,before,'Owner started before the final report')
      route.gate.resolve()
      await settled(target,route.reply)
      assert.equal(route.tasks,1)
      expectedContacts.push([target,sent.ticket])
      for (const recipient of recipients) {
        await settled(recipient,route.reviewed)
        expectedReports.push([recipient,sent.ticket])
        const report = reports.find(r=>r.id===recipient && r.message.details.ticket===sent.ticket)?.message
        assert.equal(report?.details.sessionId,target)
        assert.equal(report.details.status,'completed')
        assert(JSON.stringify(report.content).includes(route.reply),'Missing real target answer in transferred report')
      }
      assert.equal(route.reviews,recipients.length)
      assert.equal(ownerStarts,before+1,'Expected exactly one owner takeover')
      const entries = await contacts()
      const task = entries.find(c=>c.ticket===sent.ticket)
      assert.deepEqual(task.reportTo.slice().sort(),recipients.slice().sort())
      if (!self) {
        const contact = entries.find(c=>c.ticket===route.noticeTicket)
        assert.equal(contact?.notice,true)
        assert.deepEqual(contact.reportTo,[])
        assert(JSON.stringify(contact.content).includes(route.notice),'Owner did not receive the notice')
      }
      checkDeliveries(entries)
      route = undefined
    }

    // The same live worker must follow both manual changes, even with global approval set to yolo.
    const update = overrides=>api('topics',{op:'permissions',groupId:group.id,...permissions,overrides})
    await update({write:true})
    await checkAccess(true)
    await prompt(advisor,'保存已授权的试航结果',[write('allowed')])
    result('allowed')
    assert.equal(fs.readFileSync('allowed.txt','utf8').trim(),'航线已确认')
    await update({})
    await checkAccess(false)
    await prompt(advisor,'复核参谋默认只读权限',[write('restored')])
    assert.match(result('restored',true),/只读|写入权限/)
    assert(!fs.existsSync('restored.txt'))
    checkDeliveries(await contacts())
    if (failure) throw failure
  } catch (e) { console.error('Topic access turn',turn?.prompt,turn?.index); throw failure || e }
  finally {
    route?.gate.resolve()
    try { await host?.close() }
    finally {
      server.close()
      server.closeAllConnections()
      process.chdir(original)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:200})
    }
  }
}
main().then(()=>console.log(`Topic access OK (${installed?'installed':'source'}): advisor, history, evidence, single-use grant, notice, owner and shared reports, write override and read-only reset`))
  .catch(error=>{console.error(error);process.exitCode=1})
