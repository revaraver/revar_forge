// node backend/subagent-model-smoke.cjs — one ordinary FOMP session, loopback provider only.
'use strict'
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto'), {once} = require('node:events')
const {setTimeout:delay} = require('node:timers/promises')
const ompPath = process.env.FORGE_OMP = path.resolve(__dirname,'../.forge-runtime-standalone/runtime/omp/fomp.exe')
const {profile,respond,text,tools,call} = require('./fuse-smoke.cjs')
const provider = 'demo-local'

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
  fs.writeFileSync(file,JSON.stringify(config))

  // Keep both parent choices distinct from @default and the explicit worker.
  const catalog = path.join(agent,'models.yml'), models = JSON.parse(fs.readFileSync(catalog,'utf8'))
  const list = models.providers[provider].models
  list.push({...list[0],id:'demo-second',name:'demo-second'})
  fs.writeFileSync(catalog,JSON.stringify(models))
}

async function run() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-subagent-model-'))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data'), id = randomUUID()
  let bridge, round, failure
  function reply(body) {
    if(!body.tools?.length) return text('Offline title')
    const {label,parent,child,tasks,seen} = round
    assert(++round.requests <= 16,`${label}: request loop`)
    // Search user messages only. The parent's assistant history echoes both assignments.
    const users = JSON.stringify(body.messages.filter(m=>m.role==='user').map(m=>m.content))
    const names = new Set(body.tools.map(t=>t.function?.name))
    if(users.includes(round.prompt) && names.has('task')) {
      assert(!names.has('fuse_dispatch'),`${label}: expected an ordinary session`)
      assert.equal(body.model,parent,`${label}: parent request`)
      if(++seen.parent > 1) {
        if(label==='Removed' && JSON.stringify(body.messages).includes('demo-local/removed-model 不可用'))seen.rejection=true
        return text('Parent complete')
      }
      return tools(call(`call_${label}`,'task',{context:'Offline test. No file changes.',tasks}))
    }
    const matches = tasks.filter(item=>users.includes(item.task))
    assert.equal(matches.length,1,`${label}: cannot identify child request`)
    const {agent} = matches[0]
    assert.equal(body.model,child,`${label}: ${agent} request`)
    seen[agent]++
    if(agent==='scout') {
      assert(names.has('read') && !names.has('edit'),`${label}: expected read-only scout`)
      return text(JSON.stringify({summary:'Done',files:[],architecture:'Empty project'}))
    }
    return text('Task complete')
  }
  const server = http.createServer(async(req,res)=>{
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
    async function probe(label,parent,child=parent) {
      const prompt = `PARENT_${label}`, seen = {parent:0,task:0,scout:0}
      const tasks = ['task','scout'].map(agent=>({agent,name:`Probe${label}${agent}`,
        task:`CHILD_${label}_${agent}`,solutionSpace:'Answer only.'}))
      round = {label,parent,child,prompt,tasks,seen,requests:0}
      const deadline = Date.now()+20000
      await rpc('prompt',{message:prompt},deadline)
      for(;;) {
        const state = await rpc('get_state',{},deadline)
        assert.equal(state.model.provider,provider)
        assert.equal(state.model.id,parent,`${label}: main model changed`)
        if(seen.parent>=2 && seen.task && seen.scout && state.isSettled && !state.hasPendingAsyncWork) break
        if(Date.now()>deadline) throw Error(`${label}: timeout ${JSON.stringify(seen)}`)
        await delay(50)
      }
    }
    await rpc('set_model',{provider,modelId:'demo-captain'})
    await probe('Initial','demo-captain')
    await rpc('set_model',{provider,modelId:'demo-second'})
    await probe('Follow','demo-second')
    scopes.scopeUpdate({scope:'session',id,cwd,patch:{subagentModel:'demo-local/demo-worker'}})
    await probe('Custom','demo-second','demo-worker')
    scopes.scopeUpdate({scope:'session',id,cwd,patch:{subagentModel:'parent'}})
    await probe('Reset','demo-second')
    scopes.scopeUpdate({scope:'session',id,cwd,patch:{subagentModel:'demo-local/removed-model'}})
    round = {label:'Removed',parent:'demo-second',prompt:'PARENT_Removed',requests:0,seen:{parent:0},
      tasks:[{agent:'task',name:'RemovedModel',task:'CHILD_Removed',solutionSpace:'Answer only.'}]}
    await rpc('prompt',{message:round.prompt})
    const deadline=Date.now()+15000
    // The initial task result is just a launch receipt. Check the failure actually delivered to the parent.
    while(!round.seen.rejection || !(await rpc('get_state',{},deadline)).isSettled){
      if(failure)throw failure
      if(Date.now()>deadline)throw Error('Missing unavailable-model response')
      await delay(50)
    }
    console.log('Native task and scout HTTP models OK: inherit, switch, custom, parent, unavailable')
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
