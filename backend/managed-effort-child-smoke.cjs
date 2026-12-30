// node backend/managed-effort-child-smoke.cjs — real FOMP task dispatch, loopback Responses only.
'use strict'
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto'), {once} = require('node:events')
const {setTimeout:delay} = require('node:timers/promises')
const ompPath = process.env.FORGE_OMP ||= path.resolve(__dirname,'../revar_forge/runtime/omp/fomp.exe')
const {profile} = require('./fuse-smoke.cjs')
const relay = process.argv.includes('--relay')
const model = relay ? 'relay/gpt-6.2-sol' : 'group/child-probe', efforts = ['low','medium','high','xhigh','max']

function setup(base,cwd,dataDir,port) {
  for(const key of Object.keys(process.env)) {
    if(!/^(SystemRoot|SystemDrive|WINDIR|ComSpec|PATH|PATHEXT|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA)$/i.test(key)) delete process.env[key]
  }
  profile(base,cwd,dataDir,port)
  Object.assign(process.env,{FORGE_PRIVATE_ROOT:base,APPDATA:base,LOCALAPPDATA:base,TEMP:base,TMP:base,TMPDIR:base,
    XDG_CONFIG_HOME:base,XDG_CACHE_HOME:base,XDG_DATA_HOME:base,XDG_STATE_HOME:base,
    OMP_DAEMON_DIR:path.join(base,'daemon'),OMP_DAEMON_IDLE_GRACE_MS:'1000',
    HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
  const agent = process.env.PI_CODING_AGENT_DIR, file = path.join(agent,'config.yml')
  const config = JSON.parse(fs.readFileSync(file,'utf8'))
  for(const role of Object.keys(config.modelRoles)) config.modelRoles[role] = `magpie/${model}`
  config.models = {offline:true}
  config.advisor = {enabled:false}
  config.defaultThinkingLevel = 'high'
  config.startup.checkUpdate = false
  config.update = {auto:false}
  config.marketplace = {autoUpdate:'off'}
  fs.writeFileSync(file,JSON.stringify(config))
  fs.writeFileSync(path.join(agent,'models.yml'),JSON.stringify({providers:{magpie:{
    api:'openai-responses',apiKey:'offline',baseUrl:`http://127.0.0.1:${port}/v1`,
    models:[{id:model,name:model,contextWindow:128000,maxTokens:32768,input:['text'],
      reasoning:true,thinking:{mode:'effort',efforts}}]}}}))
}

function respond(res,order) {
  const key = randomUUID(), response = {id:`resp_${key}`,object:'response',model,created_at:Math.floor(Date.now()/1000)}
  const item = order ? {type:'function_call',id:`fc_${key}`,call_id:`call_${key}`,name:'task',arguments:''}
    : {type:'message',id:`msg_${key}`,role:'assistant',content:[]}
  const index = {output_index:0,item_id:item.id}
  let sequence_number = 0
  function send(event,data) {
    const type = `response.${event}`
    res.write(`event: ${type}\ndata: ${JSON.stringify({type,sequence_number:sequence_number++,...data})}\n\n`)
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  send('created',{response:{...response,status:'in_progress',output:[]}})
  send('output_item.added',{output_index:0,item:{...item,status:'in_progress'}})
  if(order) {
    item.arguments = JSON.stringify({context:'Offline test. No file changes.',tasks:[order]})
    send('function_call_arguments.delta',{...index,delta:item.arguments})
    send('function_call_arguments.done',{...index,name:item.name,arguments:item.arguments})
  } else {
    const part = {type:'output_text',text:'Done.',annotations:[]}
    index.content_index = 0
    send('content_part.added',{...index,part:{...part,text:''}})
    send('output_text.delta',{...index,delta:part.text})
    send('output_text.done',{...index,text:part.text})
    send('content_part.done',{...index,part})
    item.content.push(part)
  }
  item.status = 'completed'
  send('output_item.done',{output_index:0,item})
  send('completed',{response:{...response,status:'completed',output:[item],usage:{input_tokens:20,output_tokens:10,total_tokens:30}}})
  res.end()
}

async function run() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-child-effort-'))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data'), id = randomUUID()
  let bridge, round, failure
  const auxiliary = []
  let labels = 0
  const rejection = {prompt:'PARENT_Rejected',attempts:[],settled:Promise.withResolvers()}
  function broadcast(event) {
    if(round!==rejection || !rejection.attempts.length || event.id!==id || event.type!=='rpc') return
    const {type,message} = event.frame
    if(type==='message_end' && message?.role==='assistant' && message.stopReason==='error') {
      rejection.error = message.errorMessage
    }
    if(type==='session_settled') rejection.settled.resolve()
  }
  const server = http.createServer(async(req,res)=>{
    if(req.method==='GET' && req.url==='/v1/models') {
      return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({object:'list',data:[{
        id:model,object:'model',reasoning:true,reasoning_levels:[...efforts,'ultra','persistent'],
        native_endpoints:['/v1/responses'],context_window:128000,max_output_tokens:32768}]}))
    }
    if(req.method!=='POST') return res.writeHead(404).end()
    try {
      assert.equal(req.url,'/v1/responses')
      req.setEncoding('utf8')
      let raw = ''; for await(const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      assert.equal(body.model,model)
      if(relay){
        assert(!Object.hasOwn(body,'instructions'),'relay received top-level instructions')
        assert.equal(body.input[0].role,'developer','relay did not receive developer instructions')
      }
      if(round===rejection) {
        const update=body.input.findLast(m=>m.type==='configuration_update'&&m.reasoning?.effort)
        rejection.attempts.push(update?.reasoning.effort??body.reasoning?.effort)
        assert.equal(body.stream,true)
        assert(body.input.some(m=>m.role==='user' && JSON.stringify(m.content).includes(rejection.prompt)))
        assert.deepEqual(rejection.attempts,['max'],'Unexpected effort or retry after HTTP 400')
        const error = {type:'invalid_request_error',code:'unsupported_value',param:'reasoning.effort',
          message:"Unsupported value: 'reasoning.effort' does not support 'max' with this model. Supported values are: 'high', 'xhigh'."}
        return res.writeHead(400,{'Content-Type':'application/json'}).end(JSON.stringify({error}))
      }
      // Native auto-effort classification can retry with a single structured
      // output tool. Its own request is independent of the task it classifies.
      if(!body.tools?.length) {
        // Native task labels are generated independently of the effort judge.
        if((body.instructions ?? JSON.stringify(body.input[0])).includes('Label the delegated work')) labels++
        else auxiliary.push({effort:body.reasoning?.effort,max:body.max_output_tokens})
        return respond(res)
      }
      if(body.tools.length===1 && JSON.stringify(body.input).includes('judge it only')) {
        auxiliary.push({judge:true})
        return respond(res)
      }
      assert.equal(body.stream,true)
      // A parent's function_call contains the assignment too. Only inspect user content.
      const users = JSON.stringify(body.input.filter(m=>m.role==='user').map(m=>m.content))
      const {name,marker,level,direct} = round
      if(round.captain){
        if(users.includes(marker)){
          assert.equal(body.reasoning?.effort,level,`${name} captain POST`)
          assert.equal(++round.posts,1,`${name} duplicate captain POST`)
        }
        return respond(res)
      }
      if(users.includes(marker) && !users.includes(round.prompt)) {
        assert.equal(body.reasoning?.effort,level==='off'?'none':level,`${name} child POST`)
        assert(!round.child,`${name} duplicate child POST`)
        round.child = res // Keep the worker live while get_subagents reads its progress.
        return
      }
      assert.equal(body.reasoning?.effort,'ultra',`${name} parent POST`)
      assert(++round.parents<=8,`${name} request loop`)
      if(round.parents>1) return respond(res)
      assert(users.includes(round.prompt))
      const names = new Set(body.tools.map(t=>t.name))
      assert(names.has('task'))
      assert.equal(names.has('fuse_control'),direct)
      assert(!names.has('fuse_dispatch'))
      return respond(res,{name,task:round.prefix+marker,solutionSpace:'Answer only.'})
    } catch(error) {
      failure ??= error
      if(!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  try {
    server.listen(0,'127.0.0.1'); await once(server,'listening')
    setup(base,cwd,dataDir,server.address().port)
    const scopes = require('./scopes.cjs')({dataDir,broadcast})
    const route=`magpie/${model}`
    scopes.scopeUpdate({scope:'global',patch:{thinkingLevel:'ultra',compactionModel:route,compactionThinkingLevel:'high',compaction:{keepRecentTokens:128}}})
    bridge = require('./omp.cjs')({broadcast,ompPath,dataDir,modes:new Map()})
    const session = await bridge.connect({id,cwd})
    assert.equal(session.state.model.provider,'magpie')
    assert.equal(session.state.model.id,model)
    const rpc = (type,params)=>bridge.rpc({id,cmd:{type,...params}})
    async function probe(name,level,direct,prefix='') {
      round = {name,level,direct,prefix,prompt:`PARENT_${name}`,marker:`CHILD_${name}`,parents:0}
      const deadline = Date.now()+20000
      await rpc('prompt',{message:round.prompt})
      let checked = false
      for(;;) {
        if(failure) throw failure
        if(Date.now()>deadline) throw Error(`${name} timeout: parent requests=${round.parents}, child=${!!round.child}, checked=${checked}`)
        if(round.child && !checked) {
          const {subagents} = await rpc('get_subagents')
          const child = subagents.find(a=>a.id===name)
          assert(child,`Missing ${name} in get_subagents`)
          assert.equal(child.progress?.resolvedThinkingLevel ?? child.resolvedThinkingLevel,level,`${name} get_subagents`)
          checked = true
          respond(round.child)
        }
        const state = await rpc('get_state')
        if(checked && round.parents>1 && state.isSettled && !state.hasPendingAsyncWork) return
        await delay(50)
      }
    }
    assert.equal(session.state.configuredThinkingLevel ?? session.state.thinkingLevel,'ultra','Global default on first launch')
    await assert.rejects(rpc('set_thinking_level',{level:'minimal'}),/minimal/i)
    const state = await rpc('get_state')
    assert.equal(state.configuredThinkingLevel ?? state.thinkingLevel,'ultra','Rejected level changed the selection')
    await probe('Inherited','ultra',false)
    const scope = {id,sid:id,cwd,scope:'session'}
    scopes.scopeUpdate({...scope,patch:{subagentModel:route,subagentThinkingLevel:'low'}})
    await probe('Fixed','low',false)
    scopes.scopeUpdate({...scope,patch:{subagentThinkingLevel:'off'}})
    await probe('Disabled','off',false)
    for (const [settings,expected] of [[{thinkingLevel:'max'},'max'],[{thinkingLevel:'off'},'none'],[{followCurrent:true},'ultra']]) {
      bridge.titleSettings({enabled:false,model:route,...settings})
      auxiliary.length=0
      assert.equal(await bridge.suggestTitle({id,sid:id}),'Done.')
      assert.deepEqual(auxiliary.map(r=>r.effort),[expected])
    }
    auxiliary.length=0
    await rpc('compact')
    assert.equal(auxiliary[0]?.effort,'high',`Expected independent summary effort, got ${JSON.stringify(auxiliary)}`)
    console.log('Same Responses model: parent ultra, child low/off, title max/off/follow, summary high')
    const {config} = await bridge.fuseSettings(scope)
    await bridge.fuseSettings({...scope,save:{...config,enabled:true,strategy:'direct',
      worker:{model:{provider:'magpie',id:model},level:'delegate'}}})
    auxiliary.length=labels=0
    await probe('Direct','persistent',true,'[fuse-level:persistent] ')
    await probe('Omitted','medium',true)
    await probe('LegacyAuto','medium',true,'[fuse-level:auto] ')
    await probe('Explicit','high',true,'[fuse-level:high] ')
    assert.deepEqual(auxiliary,[],'Unexpected Fuse worker requests besides task labels')
    console.log(`Fuse worker: persistent, omitted, legacy auto, explicit high, zero effort judgments, ${labels} task labels`)
    await bridge.fuseSettings({...scope,save:{...config,enabled:true,strategy:'single',
      captain:{model:{provider:'magpie',id:model},level:'delegate'}}})
    for(const [name,requested,level] of [['DefaultCaptain',undefined,'medium'],['OldCaptain','auto','medium'],['ManagedCaptain','ultra','ultra']]) {
      round={name,marker:`CAPTAIN_${name}`,level,captain:true,posts:0}
      const receipt=await bridge.fuseControl({id,action:'dispatch',name,task:round.marker,delivery:'report',level:requested})
      const deadline=Date.now()+10000
      for(;;){
        if(failure)throw failure
        const group=(await bridge.fuseState({id})).groups.find(g=>g.ticket===receipt.ticket)
        // Captain completion queues a report that can start another parent turn.
        if(group?.status==='completed' && group.delivery==='accepted'){
          assert.equal(group.effectiveLevel,level)
          assert.equal(round.posts,1)
          const state=await rpc('get_state')
          if(state.isSettled && !state.hasPendingAsyncWork)break
        }
        if(group?.status==='failed'||Date.now()>deadline)throw Error(`${name} ${group?.error||`timeout: status=${group?.status}, delivery=${group?.delivery}`}`)
        await delay(50)
      }
    }
    assert.deepEqual(auxiliary,[],'Fuse delegated captain made auxiliary model requests')
    console.log('Fuse captain: omitted, legacy auto, explicit ultra, zero effort judgments')

    // FOMP only attempts a fallback for native values. A rejected max would retry as xhigh.
    round = rejection
    let timer
    const timeout = new Promise((_,reject)=>{
      timer = setTimeout(()=>reject(failure ?? Error(`HTTP 400 did not settle: attempts=${JSON.stringify(rejection.attempts)}, error=${rejection.error}`)),6000)
    })
    try {
      await Promise.race([rpc('set_thinking_level',{level:'max'}),timeout])
      await Promise.race([rpc('prompt',{message:rejection.prompt}),timeout])
      await Promise.race([rejection.settled.promise,timeout])
      const final = await Promise.race([rpc('get_state'),timeout])
      if(failure) throw failure
      assert.deepEqual(rejection.attempts,['max'])
      assert.match(rejection.error ?? '',/(?:思考强度|reasoning\.effort).*max/i,'Missing effort rejection from worker')
      assert(final.isSettled && !final.isStreaming && !final.hasPendingAsyncWork)
    } finally {
      clearTimeout(timer)
    }
    console.log('Child Responses and get_subagents OK: global ultra, minimal rejected, inherited ultra, direct Fuse persistent, max rejected without retry')
  } finally {
    round?.child?.destroy()
    try {
      for(const w of bridge?.shutdownWorkers() || []) await bridge.release({id:w.id,expected:w,interrupt:true})
    } finally {
      server.close(); server.closeAllConnections()
      process.chdir(original)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:200})
    }
  }
}
run().catch(error=>{console.error(error);process.exitCode=1})
