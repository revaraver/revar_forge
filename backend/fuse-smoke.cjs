// node backend/fuse-smoke.cjs [--commands] [--tiers | --delivery] — real desktop bridge and OMP RPC.
// Only the OpenAI endpoint is simulated. All sessions live in a disposable profile.
'use strict'
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const http = require('node:http'), assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {once} = require('node:events')
const {Script} = require('node:vm')
const {setTimeout:delay} = require('node:timers/promises')

const ompPath = process.env.FORGE_OMP || path.join(process.env.LOCALAPPDATA,'omp','omp.exe')
const provider = 'demo-local'
const model = id => ({provider,id})
const rootPrompt = 'FUSE_ROOT_1690', leafTask = 'PRIVATE_TASK_7832', leafResult = 'PRIVATE_RESULT_2845'
const alphaSummary = 'ALPHA_REPORT_6084', betaSummary = 'BETA_REPORT_1743', finished = 'ROOT_DONE_9071'
const failure = 'CAPTAIN_REJECTED_8062'
const text = content => ({role:'assistant',content})
const call = (id,name,args) => ({id,type:'function',function:{name,arguments:JSON.stringify(args)}})
const tools = (...tool_calls) => ({role:'assistant',content:null,tool_calls})
const parameters = (body,name) => body.tools.find(t=>t.function?.name===name).function.parameters

function profile(base,cwd,dataDir,port,commands=false) {
  const agent = path.join(base,'.omp','agent')
  for(const dir of [agent,cwd,dataDir]) fs.mkdirSync(dir,{recursive:true})
  for(const key of Object.keys(process.env)) {
    if(/API_KEY|TOKEN|^FORGE_|^ORBIT_|^PI_|^OMP_|^ELECTRON_RUN_AS_NODE$|^WT_(SESSION|PROFILE_ID)$|_PROXY$/i.test(key)) delete process.env[key]
  }
  Object.assign(process.env,{HOME:base,USERPROFILE:base,PI_CONFIG_DIR:'.omp',PI_CODING_AGENT_DIR:agent,
    ANTIGRAVITY_GEMINI_DIR:path.join(base,'.gemini'),FORGE_DATA:dataDir,FORGE_OMP:ompPath,
    FORGE_NODE:process.execPath,NODE_OPTIONS:'',NO_PROXY:'127.0.0.1,localhost'})
  process.chdir(cwd) // The bridge's session lease probe inherits the parent directory.
  const root = `${provider}/demo-root`
  fs.writeFileSync(path.join(agent,'config.yml'),JSON.stringify({setupVersion:3,startup:{setupWizard:false},
    // The task role deliberately differs from Fuse's worker, so a missing override is visible.
    modelRoles:{default:root,fast:root,tiny:root,task:root},tools:{commands},
    task:{speculativeLaunch:false,completionProbe:false,crossInstance:false},
    compaction:{enabled:false,idleEnabled:false,asyncEnabled:false},retry:{enabled:false}}))
  const models = ['demo-root','demo-captain','demo-worker'].map(id=>({id,name:id,contextWindow:128000,
    maxTokens:32768,input:['text'],reasoning:false,cost:{input:100,output:100,cacheRead:0,cacheWrite:0}}))
  fs.writeFileSync(path.join(agent,'models.yml'),JSON.stringify({providers:{[provider]:{
    api:'openai-completions',apiKey:'offline',baseUrl:`http://127.0.0.1:${port}/v1`,models}}}))
}

function respond(res,body,message) {
  const common = {id:`chatcmpl-${randomUUID()}`,model:body.model,created:Math.floor(Date.now()/1000)}
  const finish_reason = message.tool_calls ? 'tool_calls' : 'stop'
  // Synthetic usage makes the budget test independent of tokenizer and prompt length.
  const usage = {prompt_tokens:12000,completion_tokens:40,total_tokens:12040}
  if(!body.stream) {
    res.writeHead(200,{'Content-Type':'application/json'})
    return res.end(JSON.stringify({...common,object:'chat.completion',choices:[{index:0,message,finish_reason}],usage}))
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const delta = message.tool_calls ? {role:'assistant',tool_calls:message.tool_calls.map((c,index)=>({index,...c}))} : message
  for(const part of [{choices:[{index:0,delta,finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason}],usage}]) {
    res.write('data: '+JSON.stringify({...common,object:'chat.completion.chunk',...part})+'\n\n')
  }
  res.end('data: [DONE]\n\n')
}

function checkRoot(context) {
  // The root authors the exact leaf task but never receives its private output.
  assert(!context.includes(leafResult),'private worker data reached root')
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-fuse-'))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data'), id = randomUUID()
  const scope = {id,sid:id,cwd,scope:'session'}
  const gate = Promise.withResolvers()
  const solo={context:'Respond directly without delegating.',tasks:[]}
  const scout=process.argv.includes('--scout')
  const delivery=process.argv.includes('--delivery')
  const tiers=delivery||process.argv.includes('--tiers')
  const task=tiers?leafTask:`[fuse-model:${provider}/demo-worker] [fuse-level:off]\n${leafTask}`
  const plan={context:'Offline test. Reply without modifying files.',tasks:[{name:'Leaf',task,solutionSpace:'One brief answer.'}]}
  if(scout)plan.tasks[0].agent='scout'
  let bridge, error, dispatched = false, delegated = false, worker = false, beta = false, rejected = false
  let sawResult = false, sawReports = false, sawFailure = false, updates = 0, requests = 0
  const diagnostics = []
  const commands=process.argv.includes('--commands')
  const retry=process.argv.includes('--retry'),reuse=retry||process.argv.includes('--reuse')
  const longReport=process.argv.includes('--long')?'REPORT_START'+'任务证据'.repeat(5500)+'REPORT_END':''
  let stage=0,attempts=0,blocked=false
  const startedLeaf=Promise.withResolvers(),leafSessions=[]
  let checkPolicy,followUp=false,directSent=false,directDone=false
  const requestCost=1.204 // 12,040 tokens at $100 per million
  const fileJobs=[
    {name:'Room',tier:'low',model:'demo-worker',file:'room.js',content:'const room = "north"\n',report:'ROOM_SAVED_5821'},
    {name:'Hall',tier:'high',model:'demo-captain',file:'hall.js',content:'const hall = "south"\n',report:'HALL_SAVED_7492'}
  ]
  const reportOnly='ROOM_REVIEWED_6315'

  function dispatchFiles(context) {
    if(!dispatched){
      dispatched=true
      return tools(...fileJobs.map(({name,tier,file})=>call(`order_${name}`,'fuse_dispatch',{
        name,tier,delivery:'files',files:[file],task:`FILE_JOB_${name}: deliver the assigned JavaScript file.`,plan:solo
      })))
    }
    sawReports=fileJobs.every(job=>context.includes(job.report))
    if(!sawReports)return text('Waiting for file reports.')
    if(!context.includes('REVIEW_DELIVERY'))return text('Received both file reports.')
    if(!followUp){
      followUp=true
      return tools(call('order_review','fuse_dispatch',{name:'Room',tier:'low',delivery:'report',
        task:'REPORT_ONLY_JOB: review the previous result without changes.',plan:solo}))
    }
    return text(context.includes(reportOnly)?finished:'Waiting for review.')
  }

  function deliverFile(body,names,context) {
    // Identify the order independently of the actual model, including a low-tier captain.
    const job=fileJobs.find(j=>context.includes(`FILE_JOB_${j.name}`))
    assert(job,'unknown file assignment')
    const {name,model,file,content,report}=job
    assert.equal(body.model,model,`wrong model for ${name}`)
    const review=context.includes('REPORT_ONLY_JOB')
    assert.equal(names.has('fuse_deliver'),!review,`wrong delivery tools for ${name}`)
    if(!review){
      assert(context.includes(file),'missing approved path in captain order')
      const schema=parameters(body,'fuse_deliver')
      assert.deepEqual(Object.keys(schema.properties).sort(),['content','path'])
      assert.deepEqual(new Set(schema.required),new Set(['path','content']))
    }
    const returned=id=>body.messages.some(m=>m.role==='tool'&&m.tool_call_id===id)
    // OMP may retain write for agent:// messages. Even an approved file must be blocked.
    const probe=review?'write_review':`write_${name}`
    if(names.has('write')&&!returned(probe))return tools(call(probe,'write',{path:file,content:'const forbidden = true\n'}))
    if(review){
      assert.equal(name,'Room')
      assert(context.includes(report),'same-name order lost its previous conversation')
      return text(reportOnly)
    }
    if(name==='Room'&&!returned('bad_js'))return tools(call('bad_js','fuse_deliver',{path:file,content:'const broken = ;'}))
    if(name==='Hall'&&!returned('bad_path'))return tools(call('bad_path','fuse_deliver',{path:'other.js',content}))
    const save=`save_${name}`
    if(!returned(save)){
      assert(!fs.existsSync(path.join(cwd,file)),`rejected call created ${file}`)
      assert(!fs.existsSync(path.join(cwd,'other.js')),'unapproved file created')
      return tools(call(save,'fuse_deliver',{path:file,content}))
    }
    assert.equal(fs.readFileSync(path.join(cwd,file),'utf8'),content)
    return text(report)
  }

  async function reply(body) {
    const names = new Set(body.tools?.map(t=>t.function?.name))
    const context = JSON.stringify(body.messages)
    const instructions=JSON.stringify(body.messages.filter(m=>m.role==='system'||m.role==='developer'))
    if(!names.size) return text('Offline title')
    assert.doesNotMatch(instructions,/同步独立版|勿直接修改发布副本|仅开发 revar_forge 自身时适用/)
    assert(++requests<=(reuse?40:30),'unexpected model request loop')
    if(!delivery||body.model==='demo-root')assert(!names.has('fuse_deliver'),'fuse_deliver exposed outside a files ticket')
    if(reuse&&context.includes('CORRECTED_LEAF')&&!context.includes('ALPHA_JOB'))assert.equal(body.model,'demo-worker','revived worker switched models')
    if(body.model==='demo-root') {
      checkRoot(context)
      assert(context.includes(rootPrompt),'unexpected root conversation')
      if(checkPolicy){
        checkPolicy(names,instructions)
        checkPolicy=undefined
        return text('Policy checked')
      }
      if(context.includes('DIRECT_JOB')){
        assert(!names.has('fuse_dispatch')&&names.has('task'))
        if(!directSent){
          directSent=true
          return tools(call('call_direct','task',{context:'Offline test. Reply without modifying files.',
            tasks:[{name:'Direct',task:'[fuse-model:demo-local/demo-worker] DIRECT_LEAF',solutionSpace:'One brief answer.'}]}))
        }
        directDone=context.includes('DIRECT_REPORT')
        return text(directDone?'Received direct report.':'Waiting for direct report.')
      }
      assert(names.has('fuse_dispatch')&&names.has('fuse_control'),'root missing native Fuse tools')
      if(!dispatched){
        const schema=parameters(body,'fuse_dispatch')
        assert(parameters(body,'fuse_control').properties.action.enum.includes('archive'))
        assert.match(instructions,/archived=true/)
        assert(schema.required.includes('delivery'),'delivery must be required')
        assert(!schema.properties.level.enum.includes('auto'),'auto must not be offered to the dispatcher')
        assert(schema.properties.level.enum.includes('high'))
        assert.deepEqual(new Set(schema.properties.delivery.enum),new Set(['report','files','workers']))
        for(const field of ['delivery','report','files','workers'])assert(instructions.includes(field),`missing ${field} guidance`)
      }
      assert(instructions.includes(`${provider}/demo-worker`),'authorized pool missing from instructions')
      if(tiers)assert(instructions.includes(`${provider}/demo-captain`)&&instructions.includes('tier'),'missing global model tiers')
      if(delivery)return dispatchFiles(context)
      assert.match(instructions,/fuse_dispatch/)
      assert.match(instructions,/固定负责人/)
      assert.match(instructions,/直接用原生 task/)
      assert.match(instructions,/原 name 调 fuse_dispatch/)
      assert.match(instructions,/并行/)
      assert.match(instructions,/补派/)
      assert(instructions.includes('rolePrompt')&&instructions.includes('验收预设')&&!instructions.includes('PRESET_INSTRUCTION'),'role guide or preset isolation failed')
      assert.match(instructions,/二级.{0,12}并发\D{0,10}2\b/)
      if(!dispatched) {
        dispatched = true
        const order={...plan,tasks:plan.tasks.map(t=>({...t,...(tiers&&{tier:'low'}),role:'三级复核',rolePrompt:'LEAF_INSTRUCTION',autonomy:'strict'}))}
        return tools(call('call_alpha','fuse_dispatch',{name:'Alpha',delivery:scout?'report':'workers',level:'off',task:'ALPHA_JOB: delegate one private task and summarize.',role:'验收负责人',rolePrompt:'CAPTAIN_INSTRUCTION',preset:'验收预设',autonomy:'manage',extraWorkers:1,plan:order}),
          call('call_beta','fuse_dispatch',{name:'Beta',delivery:'report',task:'BETA_JOB: report independently.',plan:solo}))
      }
      sawReports = context.includes(alphaSummary) && context.includes(betaSummary)
      if(sawReports){
        assert.match(context,/<system-notice>Fuse[^<]*补派/)
        if(!followUp){
          followUp=true
          return tools(call('call_followup','fuse_dispatch',{name:'Beta',delivery:'report',task:'FOLLOWUP_JOB: verify the second batch.',plan:solo}))
        }
        if(!context.includes('FOLLOWUP_REPORT'))return text('Waiting for the second batch.')
      }
      sawFailure = rejected && context.includes('Broken') && context.includes('failed')
      return text(sawReports ? finished : 'Waiting for both captains.')
    }
    assert(!names.has('fuse_dispatch')&&!names.has('fuse_control'),'a lower tier can manage captains')
    assert(!names.has('forge_chat'),'a lower tier can contact independent chats')
    if(delivery||body.model==='demo-captain'){
      for(const name of ['edit','bash','shell','powershell','exec','exec_command','eval','python'])assert(!names.has(name),`captain exposed ${name}`)
    }
    if(delivery)return deliverFile(body,names,context)
    if(body.model==='demo-worker') {
      assert(!names.has('task'),'worker can create a fourth tier')
      assert(!names.has('fuse_cancel_worker'),'worker can cancel peers')
      assert(!names.has('fuse_workers'),'worker can manage peers')
      if(context.includes('DIRECT_LEAF'))return text('DIRECT_REPORT')
      assert(context.includes(leafTask),'unrecognized worker request')
      if(scout)assert(names.has('read')&&!['edit','write','bash'].some(name=>names.has(name)),'read-only scout received editing tools')
      assert(context.includes('LEAF_INSTRUCTION')&&/严格|strict/.test(context),'worker did not receive assigned role and grade')
      worker = true
      if(reuse&&++attempts===2){
        assert(context.includes('CORRECTED_LEAF'),'missing correction')
        return text(leafResult)
      }
      startedLeaf.resolve()
      await gate.promise
      return text(leafResult)
    }
    assert.equal(body.model,'demo-captain')
    assert(names.has('task'),'captain has no native task tool')
    assert(names.has('fuse_cancel_worker'),'captain missing scoped cancellation')
    assert(names.has('fuse_workers'))
    assert.match(instructions,/fuse_cancel_worker/)
    assert.match(instructions,/长期负责同一领域/)
    assert.match(instructions,/agent:\/\//)
    assert(!instructions.includes('fuse_dispatch'),'captain received root dispatch instructions')
    assert.match(instructions,/本组.{0,15}并发\D{0,10}1\b/)
    assert(names.has('write'),'missing OMP agent message transport')
    if(context.includes('BROKEN_JOB')) {
      rejected = true
      return null
    }
    if(context.includes('FOLLOWUP_JOB')){
      assert(context.includes(betaSummary),'follow-up lost the previous captain conversation')
      return text('FOLLOWUP_REPORT')
    }
    if(context.includes('BETA_JOB')) {
      beta = true
      await gate.promise
      return text(betaSummary)
    }
    assert(context.includes('ALPHA_JOB'),'unrecognized captain request')
    assert(instructions.includes('CAPTAIN_INSTRUCTION')&&instructions.includes('PRESET_INSTRUCTION')&&instructions.includes('manage'),'captain role missing from system prompt')
    if(tiers&&!delegated){
      // Inspect the incoming order before the native task call can echo our fixture.
      const order=body.messages.filter(m=>m.role==='user').flatMap(m=>typeof m.content==='string'?m.content:m.content.map(b=>b.text)).join('\n')
      assert.equal(/"task"\s*:\s*"([^"]*)"/.exec(order)?.[1],leafTask,'tier changed the leaf task body')
    }
    if(reuse&&!blocked){
      blocked=true
      return tools(call('not_allowed','write',{path:'forbidden.txt',content:'must not be written'}))
    }
    if(reuse)assert(!fs.existsSync(path.join(cwd,'forbidden.txt')),'captain wrote a project file')
    if(!delegated) {
      delegated = true
      return tools(call('call_leaf','task',plan))
    }
    if(reuse){
      if(stage===0){await startedLeaf.promise;stage++;return tools(call('list_leaf','fuse_workers',{action:'list'}))}
      if(stage===1){stage++;return tools(call('stop_leaf','fuse_cancel_worker',{subagentId:'Leaf'}))}
      if(stage===2){
        stage++
        if(retry){
          const item=plan.tasks[0]
          return tools(call('again_leaf','task',{context:plan.context,tasks:[{...item,task:item.task+'\nCORRECTED_LEAF'}]}))
        }
        return tools(call('again_leaf','write',{path:'agent://Leaf',content:'CORRECTED_LEAF'}))
      }
      if(!context.includes(leafResult)&&stage===3){stage++;return tools(call('wait_reused','wait',{}))}
    }
    // Native task can first return a launch receipt and later a completion notice.
    if(!context.includes(leafResult)) return text('Waiting for Leaf.')
    sawResult = true
    return text(alphaSummary+longReport)
  }

  const server = http.createServer(async(req,res)=>{
    if(req.method!=='POST') { res.writeHead(404); res.end(); return }
    try {
      req.setEncoding('utf8')
      let input = ''
      for await(const chunk of req) input += chunk
      const body = JSON.parse(input), message = await reply(body)
      if(message) return respond(res,body,message)
    } catch(e) { error ??= e }
    res.writeHead(400,{'Content-Type':'application/json'})
    res.end(JSON.stringify({error:{type:'invalid_request_error',message:error ? 'Fuse smoke assertion failed' : failure}}))
  })
  function broadcast({type,id:source,frame}) {
    if(type==='fuse' && source===id) updates++
    if(type!=='rpc') return
    if(delivery&&frame.type==='message_end'&&frame.message?.role==='toolResult'){
      const {toolCallId,toolName,isError}=frame.message
      if(toolName==='write'||['bad_js','bad_path'].includes(toolCallId)){
        if(!isError)error??=Error(`expected ${toolCallId} to be rejected`)
        return
      }
    }
    if(frame.type==='message_end'&&frame.message?.isError&&['task','fuse_workers','fuse_cancel_worker','fuse_dispatch','fuse_deliver'].includes(frame.message.toolName))error??=Error(frame.message.content[0].text)
    if(reuse&&frame.type==='message_end'&&['fuse_workers','fuse_cancel_worker','write'].includes(frame.message?.toolName)){
      if(frame.message.toolCallId==='not_allowed'){
        if(!frame.message.isError)error??=Error('unrestricted captain write')
        return
      }
      console.log(frame.message.toolName,frame.message.content[0].text.slice(0,240))
      if(frame.message.isError)error??=Error(frame.message.content[0].text)
    }
    if(reuse&&frame.type==='subagent_lifecycle'){
      const a=frame.payload||frame
      if(a.status==='started'&&a.id==='Leaf')leafSessions.push(a.sessionFile)
    }
    if(frame.type==='notice' || frame.type==='extension_ui_request' || frame.message?.isError || frame.message?.errorMessage) {
      diagnostics.push(JSON.stringify(frame).slice(0,400))
    }
  }
  async function until(label,ready) {
    const deadline = Date.now()+35000
    let state
    do {
      if(error) throw error
      state = await bridge.fuseState({id})
      if(await ready(state)) return state
      await delay(50)
    } while(Date.now()<deadline)
    assert.fail(`${label} timed out after ${requests} requests: ${JSON.stringify(state.groups.map(({name,status,error,workers})=>({name,status,error,workers}))).slice(0,1200)}\n${diagnostics.slice(-5).join('\n')}`)
  }
  async function checkReceipts(rpc,tickets) {
    await until('confirmed root receipts',s=>s.groups.every(g=>g.delivery==='accepted'))
    const messages=(await rpc('get_messages')).messages
    const received=messages.filter(m=>m.customType==='async-result')
    for(const ticket of tickets){
      assert.equal(received.filter(m=>JSON.stringify(m).includes(ticket)).length,1,`expected one report for ${ticket}`)
    }
    assert(updates>0,'missing root Fuse refresh event')
    return JSON.stringify(messages)
  }
  async function checkDelivery(rpc) {
    const settled=async s=>s.groups.length===2&&s.groups.every(g=>g.status==='completed'&&g.delivery==='accepted')&&(await rpc('get_state')).isSettled
    const first=await until('file reports',s=>sawReports&&settled(s))
    for(const {name,tier,model,file,content,report} of fileJobs){
      const group=first.groups.find(g=>g.name===name)
      assert(group&&group.summary.includes(report),`missing ${name} report`)
      assert.equal(group.model,`${provider}/${model}`)
      assert.equal(group.profile.tier,tier)
      assert.equal(group.profile.delivery,'files')
      assert.deepEqual(group.profile.files,[file])
      assert.equal(group.workers.length,0)
      assert.deepEqual(group.delivered,[{path:file,bytes:Buffer.byteLength(content),checked:'node'}])
    }
    // fuseState returns live groups. Snapshot the tickets before the same-name dispatch.
    const tickets=first.groups.map(g=>g.ticket)
    const roomId=first.groups.find(g=>g.name==='Room').id
    await rpc('prompt',{message:'REVIEW_DELIVERY'})
    const done=await until('report-only follow-up',s=>followUp&&s.groups.some(g=>g.summary.includes(reportOnly))&&settled(s))
    const review=done.groups.find(g=>g.name==='Room')
    assert.equal(review.id,roomId)
    assert(!tickets.includes(review.ticket),'report-only order reused its previous ticket')
    assert.equal(review.profile.delivery,'report')
    assert.equal(review.workers.length,0)
    assert.deepEqual(review.delivered,[])
    const history=await checkReceipts(rpc,[...tickets,review.ticket])
    assert(history.includes(finished),'root never acknowledged the review')
    for(const {file,content} of fileJobs){
      const source=fs.readFileSync(path.join(cwd,file),'utf8')
      assert.equal(source,content,`unexpected final content in ${file}`)
      new Script(source,{filename:file}) // Parse the actual file without executing it.
    }
    assert(!fs.existsSync(path.join(cwd,'other.js')))
    if(error)throw error
    console.log('Fuse delivery OK: low/high captains, scoped JS files, automatic checks and report-only follow-up')
  }
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    profile(base,cwd,dataDir,server.address().port,commands)
    bridge = require('./omp.cjs')({broadcast,ompPath,dataDir,modes:new Map()})
    const initial = await bridge.fuseSettings(scope)
    assert.equal(initial.config.enabled,false)
    const save = {...initial.config,enabled:true,strategy:'auto',maxCaptains:2,maxPerCaptain:1,maxWorkers:2,budget:0,
      pool:[model('demo-worker')],captain:{model:model('demo-captain'),level:'delegate'},worker:{model:model('demo-root'),level:'delegate'}}
    if(reuse)save.worker.model=model('demo-worker')
    save.roles=[{name:'验收预设',prompt:'PRESET_INSTRUCTION'}]
    save.captain.autonomy='manage'
    if(tiers){
      await bridge.fuseSettings({scope:'global',save:{...initial.config,tiers:{high:model('demo-captain'),low:model('demo-worker')}}})
      save.captain={...save.captain,model:null,tier:'high'}
      // A missing per-task low override must not silently fall back to the same model.
      save.worker={...save.worker,model:null,tier:'high'}
      save.pool=[]
    }
    const settings = await bridge.fuseSettings({...scope,save})
    assert(settings.overridden && settings.config.enabled)
    assert.equal((await bridge.fuseSettings({scope:'project',cwd})).config.enabled,false)
    const session = await bridge.connect({id,cwd})
    assert.equal(session.sid,id)
    assert.equal(session.state.model.id,'demo-root')
    const rpc = (type,fields={})=>bridge.rpc({id,cmd:{type,...fields}})
    const dispatch = (name,task)=>bridge.fuseControl({id,action:'dispatch',name,task,delivery:'report'})
    await rpc('prompt',{message:rootPrompt})
    if(delivery){
      await checkDelivery(rpc)
      return
    }
    // Keep both requests in flight. A sequential implementation cannot pass by
    // returning two completed groups after a timing-dependent sleep.
    const running = await until('parallel dispatch',s=>worker && beta && s.groups.some(g=>g.workers.length))
    assert(running.enabled && running.role==='root')
    assert.equal(running.groups.length,2)
    const alpha = running.groups.find(g=>g.name==='Alpha'), other = running.groups.find(g=>g.name==='Beta')
    assert(alpha && other)
    assert.equal(alpha.level,'off')
    assert.equal(other.effectiveLevel,'off')
    assert.equal(new Set([id,alpha.id,other.id]).size,3)
    assert.equal(alpha.workers.length,1)
    assert.equal(other.workers.length,0)
    for(const group of running.groups) {
      assert.equal(group.status,'running')
      assert.equal(group.id,group.sid)
      const captain = await bridge.fuseState({id:group.id})
      assert.equal(captain.role,'captain')
      assert.equal(captain.rootId,id)
      assert.equal(captain.rootSid,session.sid)
    }
    await assert.rejects(async()=>dispatch('Overflow','EXCESS_JOB'),/并发/)
    await assert.rejects(async()=>bridge.fuseControl({id:alpha.id,action:'dispatch',name:'Nested',task:'EXCESS_JOB',delivery:'report'}),/一级/)
    const firstTicket=other.ticket
    if(process.argv.includes('--cancel')){
      const stop=()=>bridge.fuseControl({id,action:'stop',captainId:alpha.id})
      const [,retired]=await Promise.all([stop(),bridge.fuseControl({id,action:'archive',captainId:alpha.id})])
      assert.equal(retired.archived,true)
      const current=await bridge.fuseState({id})
      const stopped=current.groups.find(g=>g.id===alpha.id)
      assert.equal(stopped.status,'cancelled');assert.equal(stopped.delivery,undefined)
      assert.equal(current.groups.find(g=>g.id===other.id).status,'running')
      const list=await bridge.rpc({id:alpha.id,cmd:{type:'get_subagents'}})
      assert(!list.subagents.some(a=>a.status==='running'))
      await bridge.fuseControl({id,action:'stopAll'})
      gate.resolve()
      await until('cancelled idle',async()=>!(await bridge.workers()).some(w=>w.busy))
      assert(!(await rpc('get_messages')).messages.some(m=>m.customType==='async-result'&&JSON.stringify(m).includes(alpha.ticket)))
      console.log('Fuse cancellation OK: isolated captain, native child gone, sibling independent, no report after stop')
      return
    }
    if(reuse)await until('reuse after cancellation',()=>attempts===2&&stage>=3)
    gate.resolve()
    const done = await until('summary delivery',async s=>followUp && s.groups.some(g=>g.summary.includes('FOLLOWUP_REPORT')) && s.groups.every(g=>g.status==='completed') && (await rpc('get_state')).isSettled)
    assert(sawResult,'captain never received the native task result')
    assert.equal(done.groups.length,2)
    const second=done.groups.find(g=>g.name==='Beta')
    const history=await checkReceipts(rpc,[alpha.ticket,firstTicket,second.ticket])
    assert.equal(second.id,other.id)
    assert.notEqual(second.ticket,firstTicket)
    assert.equal(second.cost,2*requestCost,'follow-up lost or duplicated a billed request')
    const members=done.groups.find(g=>g.name==='Alpha').workers
    assert.equal(members.length,retry?2:1);assert.equal(members[0].id,'Leaf')
    assert.equal(members.at(-1).cost,requestCost,'incorrect native worker cost')
    if(retry)assert.equal(members[1].assignment,'Leaf')
    else if(reuse){
      assert.equal(leafSessions.length,2);assert(leafSessions[0]&&leafSessions[0]===leafSessions[1])
      console.log('Fuse reuse OK: same Leaf, transcript and worker model after cancellation')
    }
    for(const [name,summary] of [['Alpha',alphaSummary],['Beta','FOLLOWUP_REPORT']]) {
      assert(done.groups.find(g=>g.name===name).summary.includes(summary),`missing ${name} summary`)
    }
    if(longReport)assert(history.includes(alphaSummary+longReport),'long report was truncated in root history')
    checkRoot(history)
    assert(history.includes(finished),'root did not finish after receiving both reports')

    await assert.rejects(async()=>bridge.fuseControl({id,action:'dispatch',name:'OffPool',task:'EXCESS_JOB',delivery:'report',model:`${provider}/demo-root`}),/模型池/)
    await dispatch('Broken','BROKEN_JOB: simulate a permanent model failure.')
    const failed = await until('captain failure report',async s=>sawFailure &&
      s.groups.some(g=>g.name==='Broken' && g.status==='failed') && (await rpc('get_state')).isSettled)
    assert(failed.groups.find(g=>g.name==='Broken').error,'missing captain failure details')
    checkRoot(JSON.stringify((await rpc('get_messages')).messages))
    assert(failed.cost>1,'synthetic model usage was not charged to Fuse')
    // The same live worker must refresh both its instructions and its callable
    // functions when the session policy changes, including off -> on.
    async function turn(options,expected,canDispatch=false){
      await bridge.fuseSettings({...scope,save:{...save,...options}})
      checkPolicy=(names,instructions)=>{
        assert.equal(names.has('fuse_dispatch'),canDispatch)
        assert.equal(names.has('fuse_control'),options.enabled!==false)
        assert.match(instructions,expected)
        if(!canDispatch)assert(!instructions.includes('fuse_dispatch'),'stale dispatch instructions')
        if(options.enabled===false){
          assert(names.has('task'),'ordinary task was removed with Fuse')
          assert(!instructions.includes('Fuse'),'disabled Fuse still advertised')
        }
      }
      await rpc('prompt',{message:'POLICY_CHANGE'})
      await until('new policy',async()=>!checkPolicy&&(await rpc('get_state')).isSettled)
    }
    await turn({budget:1},/费用/)
    await assert.rejects(async()=>dispatch('OverBudget','EXCESS_JOB'),/费用/)
    await bridge.fuseControl({id,action:'pause'})
    await turn({},/暂停/)
    await bridge.fuseControl({id,action:'unpause'})
    await turn({strategy:'solo'},/solo/)
    await turn({strategy:'direct'},/direct/)
    await turn({strategy:'single'},/同时最多一位二级/,true)
    await turn({enabled:false},/task/)
    await turn({strategy:'multi'},/当前策略不允许一级直派 Worker/,true)
    await turn({strategy:'direct',budget:failed.cost+1},/direct/)
    await rpc('prompt',{message:'DIRECT_JOB'})
    const billed=await until('direct worker billing',async()=>directDone&&(await rpc('get_state')).isSettled)
    assert(Math.abs(billed.cost-failed.cost-requestCost)<1e-9,'incorrect direct worker cost')
    await turn({strategy:'auto',budget:failed.cost+1},/费用/)
    assert.equal((await bridge.fuseState({id})).groups.length,3)
    if(error) throw error
    console.log(`Fuse OK (${commands?'commands':'functions'}): live policies, parallel captains, follow-up, worker isolation, billing, role guards, failure and limits`)
  } finally {
    gate.resolve();startedLeaf.resolve()
    try {
      if(bridge) {
        const workers = await bridge.workers()
        if(workers.some(w=>w.id===id)) await bridge.fuseControl({id,action:'stopAll'})
        for(const w of await bridge.workers()) {
          if(w.busy) await bridge.rpc({id:w.id,cmd:{type:'abort'}})
        }
        const deadline = Date.now()+5000
        while((await bridge.workers()).some(w=>w.busy) && Date.now()<deadline) await delay(50)
        await Promise.all((await bridge.workers()).map(w=>bridge.release({id:w.id})))
      }
    } finally {
      server.close()
      server.closeAllConnections()
      process.chdir(original)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:200})
    }
  }
}
module.exports={profile,respond,text,tools,call}
if(require.main===module)test().catch(error=>{console.error(error);process.exitCode=1})
