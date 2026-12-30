// node backend/model-refresh-smoke.cjs — two live FOMP workers and a loopback-only Magpie catalog.
'use strict'
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto'), {once} = require('node:events')
const ompPath = process.env.FORGE_OMP ||= path.resolve(__dirname,'../revar_forge/runtime/omp/fomp.exe')
const {profile} = require('./fuse-smoke.cjs')
const primary = ['group/main','group/second'], flash = 'opencode-go/deepseek-v4.1-flash'

function setup(base,cwd,dataDir,port) {
  for(const key of Object.keys(process.env)) {
    if(!/^(SystemRoot|SystemDrive|WINDIR|ComSpec|PATH|PATHEXT|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA)$/i.test(key)) delete process.env[key]
  }
  profile(base,cwd,dataDir,port)
  Object.assign(process.env,{FORGE_PRIVATE_ROOT:base,APPDATA:base,LOCALAPPDATA:base,TEMP:base,TMP:base,TMPDIR:base,
    XDG_CONFIG_HOME:base,XDG_CACHE_HOME:base,XDG_DATA_HOME:base,XDG_STATE_HOME:base,
    OMP_DAEMON_DIR:path.join(base,'daemon'),OMP_DAEMON_IDLE_GRACE_MS:'1000',npm_config_offline:'true',
    HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
  const agent = process.env.PI_CODING_AGENT_DIR, file = path.join(agent,'config.yml')
  const config = JSON.parse(fs.readFileSync(file,'utf8'))
  for(const role of Object.keys(config.modelRoles)) config.modelRoles[role] = `magpie/${primary[0]}`
  config.models = {offline:true}
  config.startup.checkUpdate = false
  config.update = {auto:false}
  config.marketplace = {autoUpdate:'off'}
  fs.writeFileSync(file,JSON.stringify(config))
  // Only the gateway can supply Flash. Do not rewrite models.yml between refreshes.
  const catalog = path.join(agent,'models.yml')
  const magpie = JSON.parse(fs.readFileSync(catalog,'utf8')).providers['demo-local']
  magpie.models = primary.map(id=>({...magpie.models[0],id,name:id}))
  fs.writeFileSync(catalog,JSON.stringify({providers:{magpie}}))
}

async function run() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-model-refresh-'))
  const cwd = path.join(base,'project'), other = path.join(base,'other'), dataDir = path.join(base,'data')
  const first = randomUUID(), second = randomUUID()
  let bridge, available = false, offline = false, posts = 0, gets = 0
  const updates=[]
  const server = http.createServer((req,res)=>{
    if(req.method==='POST') posts++
    if(req.method!=='GET' || req.url!=='/v1/models') return res.writeHead(404).end()
    gets++
    if(offline) return res.writeHead(503).end()
    const data = (available ? [...primary,flash] : primary).map(id=>({
      id,object:'model',context_window:128000,max_output_tokens:32768,reasoning:id===flash
    }))
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({object:'list',data}))
  })
  try {
    server.listen(0,'127.0.0.1'); await once(server,'listening')
    setup(base,cwd,dataDir,server.address().port)
    fs.mkdirSync(other)
    bridge = require('./omp.cjs')({broadcast(event){if(event.type==='modelCatalogChanged')updates.push(event)},ompPath,dataDir,modes:new Map()})
    const scopes = require('./scopes.cjs')({dataDir,broadcast(){}})
    scopes.scopeUpdate({scope:'session',id:second,cwd:other,patch:{model:{provider:'magpie',id:primary[1]}}})
    await bridge.connect({id:first,cwd})
    await bridge.connect({id:second,cwd:other})
    const workers = await bridge.workers()
    assert.equal(workers.length,2)
    assert.notEqual(workers[0].pid,workers[1].pid)
    function checkCatalog(models,label) {
      assert.equal(models.some(m=>m.provider==='magpie' && m.id===flash),available,`${label} expected ${flash} present=${available}`)
    }
    async function checkWorkers(stage) {
      // Check the other worker first, without opening its picker or requesting another refresh.
      for(const [id,main] of [[second,primary[1]],[first,primary[0]]]) {
        const expected = workers.find(w=>w.id===id)
        assert.equal(expected?.sid,id)
        const rpc = type=>bridge.rpc({id,expected,cmd:{type}})
        const label = `${stage} (${main})`
        checkCatalog((await bridge.modelCatalog({id,action:'snapshot'})).models,`${label} snapshot`)
        checkCatalog((await rpc('get_available_models')).models,`${label} registry`)
        const state = await rpc('get_state')
        assert.equal(state.sessionId,id,label)
        assert.equal(state.model.provider,'magpie',label)
        assert.equal(state.model.id,main,label)
      }
    }
    await checkWorkers('initial')
    available = true
    const prior=gets
    const refresh=()=>bridge.modelCatalog({id:first,action:'refresh',provider:'magpie'})
    for(const result of await Promise.all([refresh(),refresh()])) checkCatalog(result.models,'provider refresh')
    await checkWorkers('provider refresh')
    assert.equal(gets-prior,1,'repeated clicks or peer synchronization must not multiply gateway discovery')
    checkCatalog(await bridge.restoreCatalog({cwd}),'offline cache after provider refresh')
    offline=true
    await assert.rejects(refresh(),/503/)
    await assert.rejects(bridge.restoreCatalog({cwd,refresh:true}),/503/)
    await checkWorkers('failed gateway refresh preserves previous catalog')
    checkCatalog(await bridge.restoreCatalog({cwd}),'cache after failure')
    offline=false
    available = false
    checkCatalog((await bridge.modelCatalog({id:first,action:'refresh'})).models,'full refresh')
    await checkWorkers('full refresh')
    available = true
    checkCatalog(await bridge.restoreCatalog({cwd,refresh:true}),'offline refresh')
    await checkWorkers('offline refresh')
    assert.deepEqual(updates.map(event=>event.failed),[0,0,0])
    const third=randomUUID()
    await bridge.connect({id:third,cwd})
    checkCatalog((await bridge.modelCatalog({id:third,action:'snapshot'})).models,'new worker after global refresh')
    assert.equal(posts,0,'Unexpected model request')
    console.log('Model refresh OK: provider add, full removal and offline restore reached both live workers, preserving PIDs and main models')
  } finally {
    try { await bridge?.drain() }
    finally {
      server.close(); server.closeAllConnections()
      process.chdir(original)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:200})
    }
  }
}
run().catch(error=>{console.error(error);process.exitCode=1})
