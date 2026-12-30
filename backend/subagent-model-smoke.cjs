// node backend/subagent-model-smoke.cjs — one ordinary FOMP session, loopback provider only.
'use strict'
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto'), {once} = require('node:events')
const {setTimeout:delay} = require('node:timers/promises')
const ompPath = process.env.FORGE_OMP ||= path.resolve(__dirname,'../.forge-runtime-standalone/runtime/omp/fomp.exe')
const {profile,respond,text,tools,call} = require('./fuse-smoke.cjs')
const provider = 'demo-local', flash = 'opencode-go/deepseek-v4.1-flash'

function setup(base,cwd,dataDir,port) {
  for(const key of Object.keys(process.env)) {
    if(!/^(SystemRoot|WINDIR|ComSpec|PATH|PATHEXT)$/i.test(key)) delete process.env[key]
  }
  profile(base,cwd,dataDir,port)
  Object.assign(process.env,{FORGE_PRIVATE_ROOT:base,APPDATA:base,LOCALAPPDATA:base,TEMP:base,TMP:base,
    OMP_DAEMON_DIR:path.join(base,'daemon'),HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
  const agent = process.env.PI_CODING_AGENT_DIR, file = path.join(agent,'config.yml')
  const config = JSON.parse(fs.readFileSync(file,'utf8'))
  config.models = {offline:true}
  config.startup.checkUpdate = false
  config.update = {auto:false}
  config.marketplace = {autoUpdate:'off'}
  config.task.agentModelOverrides = {task:'@default',scout:'demo-local/demo-root'}
  config.task.enableEffort = true
  config.defaultThinkingLevel = 'medium'
  fs.writeFileSync(file,JSON.stringify(config))

  // Keep both parent choices distinct from @default and the explicit worker.
  const catalog = path.join(agent,'models.yml'), models = JSON.parse(fs.readFileSync(catalog,'utf8'))
  const list = models.providers[provider].models
  list.push({...list[0],id:'demo-second',name:'demo-second'})
  models.providers[provider].compat = {thinkingFormat:'openai',supportsReasoningEffort:true}
  for(const model of list) {
    if(!['demo-second','demo-worker'].includes(model.id)) continue
    model.reasoning = true
    model.thinking = {mode:'effort',efforts:model.id==='demo-worker'?['low','high']:['low','medium','high']}
  }
  models.providers.magpie = {...models.providers[provider],models:[{...list[0],id:'group/main',name:'group/main'}]}
  fs.writeFileSync(catalog,JSON.stringify(models))
}

async function run() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-subagent-model-'))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data'), id = randomUUID()
  let bridge, round, failure, servedFlash = false
  const gateway = [{id:'group/main'}]
  function reply(body) {
    if(!body.tools?.length) return text('Offline title')
    const {label,parent,child,tasks,seen} = round
    assert(++round.requests <= 16,`${label}: request loop`)
    // Search user messages only. The parent's assistant history echoes both assignments.
    const users = JSON.stringify(body.messages.filter(m=>m.role==='user').map(m=>m.content))
    const names = new Set(body.tools.map(t=>t.function?.name))
    if(users.includes(round.prompt) && names.has('task')) {
      assert(!names.has('fuse_dispatch'),`${label}: unexpected captain dispatch tool`)
      assert.equal(names.has('fuse_control'),label==='Fuse',`${label}: wrong Fuse mode`)
      assert.equal(body.model,parent,`${label}: parent request`)
      assert.equal(body.reasoning_effort,round.parentLevel,`${label}: parent effort`)
      if(++seen.parent > 1) {
        if(round.rejection && JSON.stringify(body.messages).includes(round.rejection))seen.rejection=true
        return text('Parent complete')
      }
      round.atDispatch?.()
      return tools(call(`call_${label}`,'task',{context:'Offline test. No file changes.',tasks}))
    }
    assert(!round.rejection,`${label}: rejected child reached the provider`)
    const matches = tasks.filter(item=>users.includes(item.task))
    assert.equal(matches.length,1,`${label}: cannot identify child request`)
    const {agent} = matches[0]
    assert.equal(body.model,child,`${label}: ${agent} request`)
    assert.equal(body.reasoning_effort,round.level==='off'?'none':round.level,`${label}: ${agent} effort`)
    seen[agent]++
    if(agent==='scout') {
      assert(names.has('read') && !names.has('edit'),`${label}: expected read-only scout`)
      return text(JSON.stringify({summary:'Done',files:[],architecture:'Empty project'}))
    }
    return text('Task complete')
  }
  const server = http.createServer(async(req,res)=>{
    if(req.method==='GET' && req.url==='/v1/models') {
      servedFlash = gateway.some(m=>m.id===flash)
      return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({object:'list',data:gateway}))
    }
    if(req.method!=='POST' || req.url!=='/v1/chat/completions') return res.writeHead(404).end()
    try {
      req.setEncoding('utf8')
      let raw = ''; for await(const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      respond(res,body,reply(body))
    } catch(error) {
      failure ??= error
      if(!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  try {
    server.listen(0,'127.0.0.1'); await once(server,'listening')
    setup(base,cwd,dataDir,server.address().port)
    bridge = require('./omp.cjs')({broadcast(){},ompPath,dataDir,modes:new Map()})
    const scopes = require('./scopes.cjs')({dataDir,broadcast(){}})
    const session = await bridge.connect({id,cwd})
    assert.equal(session.state.model.id,'demo-root')
    const [{pid}] = await bridge.workers()
    const expected = {id,sid:id,pid}
    async function rpc(type,params,deadline=Date.now()+20000) {
      let timer
      const timeout = new Promise((_,reject)=>{
        timer = setTimeout(()=>reject(Error(`Timeout: ${type} ${JSON.stringify(round?.seen)}`)),deadline-Date.now())
      })
      try {
        return await Promise.race([bridge.rpc({id,expected,cmd:{type,...params}}),timeout])
      } finally {
        clearTimeout(timer)
        if(failure) throw failure
      }
    }
    let parent = 'demo-captain', parentLevel
    const update = patch=>scopes.scopeUpdate({scope:'session',id,cwd,patch})
    async function probe(label,{child=parent,level=parentLevel,effort,rejection,atDispatch,parentProvider=provider}={}) {
      const prompt = `PARENT_${label}`, seen = {parent:0,task:0,scout:0}
      const tasks = (rejection?['task']:['task','scout']).map(agent=>({agent,name:`Probe${label}${agent}`,effort,
        task:`CHILD_${label}_${agent}`,solutionSpace:'Answer only.'}))
      round = {label,parent,parentLevel,child,level,prompt,tasks,seen,requests:0,rejection,atDispatch}
      const deadline = Date.now()+20000
      await rpc('prompt',{message:prompt},deadline)
      for(;;) {
        const state = await rpc('get_state',{},deadline)
        assert.equal(state.model.provider,parentProvider)
        assert.equal(state.model.id,parent,`${label}: main model changed`)
        const delivered = rejection?seen.rejection:seen.task && seen.scout
        if(seen.parent>=2 && delivered && state.isSettled && !state.hasPendingAsyncWork) break
        if(Date.now()>deadline) throw Error(`${label}: timeout ${JSON.stringify(seen)}`)
        await delay(50)
      }
    }
    await rpc('set_model',{provider,modelId:parent})
    await probe('Initial')
    parent = 'demo-second'
    parentLevel = 'medium'
    await rpc('set_model',{provider,modelId:parent})
    await rpc('set_thinking_level',{level:parentLevel})
    await probe('Follow')
    update({subagentModel:'demo-local/demo-worker'})
    await probe('Custom',{child:'demo-worker',effort:'hi',level:'high'})
    // Change only the level after the parent request, before task dispatch.
    await probe('Override',{child:'demo-worker',effort:'hi',level:'low',
      atDispatch:()=>update({subagentThinkingLevel:'low'})})
    update({subagentThinkingLevel:'high'})
    await probe('Explicit',{child:'demo-worker',level:'high'})
    update({subagentThinkingLevel:'off'})
    await probe('Disabled',{child:'demo-worker',level:'off',effort:'hi'})
    update({subagentModel:'parent'})
    parentLevel = 'low'
    await rpc('set_thinking_level',{level:parentLevel})
    await probe('Reset',{effort:'hi'})
    update({subagentModel:'demo-local/demo-worker',subagentThinkingLevel:'medium'})
    await probe('Unsupported',{rejection:'demo-local/demo-worker 不支持思考强度 medium'})
    update({subagentModel:'demo-local/removed-model',subagentThinkingLevel:null})
    await probe('Removed',{rejection:'demo-local/removed-model 不可用'})
    // Offline FOMP restricts children to the parent provider. Switch the parent
    // to its static Magpie group before the gateway makes Flash available.
    parent = 'group/main'
    parentLevel = undefined
    await rpc('set_model',{provider:'magpie',modelId:parent})
    assert(!(await rpc('get_available_models')).models.some(m=>m.provider==='magpie' && m.id===flash))
    update({subagentModel:`magpie/${flash}`,subagentThinkingLevel:'low'})
    await probe('Recovered',{parentProvider:'magpie',child:flash,level:'low',atDispatch:()=>gateway.push({
      id:flash,reasoning_levels:['low','high'],context_window:128000,max_output_tokens:32768})})
    assert(servedFlash,'Missing gateway discovery for recovered child model')
    parent = 'demo-second'
    parentLevel = 'low'
    await rpc('set_model',{provider,modelId:parent})
    await rpc('set_thinking_level',{level:parentLevel})
    update({subagentModel:'demo-local/demo-worker',subagentThinkingLevel:'low'})
    const scope = {scope:'session',id,sid:id,cwd}
    const {config} = await bridge.fuseSettings(scope)
    await bridge.fuseSettings({...scope,save:{...config,enabled:true,strategy:'direct',
      worker:{model:{provider,id:'demo-second'},level:'high'}}})
    await probe('Fuse',{child:'demo-second',level:'high'})
    console.log('Native task and scout HTTP models and efforts OK: inherit, switch, custom, live override, off, reset, unsupported, unavailable, gateway recovery, Fuse')
  } finally {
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
