'use strict'
// node backend/rpc-latency-smoke.cjs — installed Windows build, no prompts or model traffic.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const net = require('node:net'), {once} = require('node:events')
const {spawn} = require('node:child_process'), {createInterface} = require('node:readline')
const {randomUUID} = require('node:crypto'), {performance} = require('node:perf_hooks')
const {privateProfile,openDaemon,until} = require('./empty-chat-smoke.cjs')

const pkg = path.resolve(__dirname,'../.forge-runtime-standalone')
const backend = path.join(pkg,'backend')
const warmup = 15, samples = 150
const now = () => performance.now()
const ms = n => Number(n.toFixed(4))

// models.offline restricts model routing, but this build still refreshes
// unauthenticated catalogs on launch and fingerprints untyped endpoints.
function disableDiscovery(agent) {
  const config = path.join(agent,'config.yml'), models = path.join(agent,'models.yml')
  const settings = JSON.parse(fs.readFileSync(config,'utf8'))
  settings.disabledProviders = `alibaba-coding-plan amazon-bedrock anthropic apple azure bifrost cerebras
    charm-hyper cline-pass cloudflare-ai-gateway cloudflare-workers-ai commandcode coreweave deepinfra deepseek
    factory-droid github-copilot google google-vertex groq huggingface kilo litellm llama.cpp lm-studio local
    minimax minimax-cn minimax-code minimax-code-cn mistral modular moonshot nanogpt novita nvidia ollama
    ollama-cloud openai openrouter qwen-portal synthetic together umans venice vercel-ai-gateway vllm web xai
    xiaomi xiaomi-token-plan-ams xiaomi-token-plan-cn xiaomi-token-plan-sgp xinference zai zenmux zhipu-coding-plan`.split(/\s+/)
  fs.writeFileSync(config,JSON.stringify(settings))
  const catalog = JSON.parse(fs.readFileSync(models,'utf8'))
  catalog.providers['demo-local'].type = 'vllm'
  fs.writeFileSync(models,JSON.stringify(catalog))
}

function stats(values) {
  assert.equal(values.length,samples)
  const sorted = values.toSorted((a,b)=>a-b)
  const percentile = p => ms(sorted[Math.ceil(p*sorted.length)-1])
  return {n:values.length,p50:percentile(0.5),p95:percentile(0.95)}
}

// Keep validation and reporting outside the timed intervals. Rotate the first
// operation each round so no route always follows the same scheduling pause.
async function measure(cases,raw) {
  const rows = Object.entries(cases).map(([name,[run,check]])=>({name,run,check,times:[]}))
  for (let i=0;i<1+warmup+samples;i++) {
    for (const row of rows) {
      const start = now()
      const value = await row.run()
      const elapsed = now()-start
      row.check(value)
      if (i===0) {
        row.first = ms(elapsed)
        row.bytes = Buffer.byteLength(JSON.stringify(value))
      }
      if (i>warmup) row.times.push(elapsed)
    }
    rows.push(rows.shift())
  }
  if (raw) for (const row of rows) raw[row.name]=row.times
  return Object.fromEntries(rows.map(row=>[row.name,{first:row.first,firstResultBytes:row.bytes,...stats(row.times)}]))
}

async function within(promise,label,timeout=30000) {
  let timer
  const failure = new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timed out')),timeout)})
  try { return await Promise.race([promise,failure]) } finally { clearTimeout(timer) }
}

// Only one outstanding request. Ignore events, require the exact reply and fail
// on EOF. The small get_state frames here fit a single rpc-ui physical record.
function directOmp(ompPath,cwd,id) {
  const child = spawn(ompPath,['--mode','rpc-ui','--offline','--session-id',id],{cwd,windowsHide:true,stdio:'pipe'})
  let seq=0, stderr='', failure
  const closed = new Promise(resolve=>child.once('close',resolve))
  const fail = error=>{failure??=error;if (child.pid && !child.killed) child.kill()}
  child.on('error',fail)
  child.stdin.on('error',fail)
  child.stderr.setEncoding('utf8').on('data',s=>{stderr=(stderr+s).slice(-1500)})
  const lines = createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
  async function next(type) {
    for (;;) {
      const {value,done} = await lines.next()
      if (done) throw failure || Error(`OMP exited before ${type}: ${stderr}`)
      const frame = JSON.parse(value)
      if (frame.type===type) return frame
      if (frame.type==='extension_ui_request') assert(!['select','confirm','input','editor','ask','form'].includes(frame.method),frame.method)
      assert(!['rpc_chunk','response'].includes(frame.type),`Unexpected ${frame.type}`)
    }
  }
  async function send(type,fields={}) {
    const id = `probe-${++seq}`
    child.stdin.write(JSON.stringify({type,...fields,id})+'\n')
    const frame = await next('response')
    assert.equal(frame.id,id)
    assert.equal(frame.command,type)
    assert.equal(frame.success,true,frame.error)
    return frame.data
  }
  async function start() {
    const ready = await next('ready')
    assert(ready.supportedProtocolVersions.includes(2))
    await send('negotiate_protocol',{protocolVersion:2})
    await send('set_ask_dialog',{enabled:true})
    await send('set_subagent_subscription',{level:'progress'})
  }
  async function close() {
    child.stdin.end()
    const timer = setTimeout(()=>child.kill(),10000)
    try {
      const code = await closed
      if (failure) throw failure
      assert.equal(code,0,`Direct OMP exit ${code}: ${stderr}`)
    } finally { clearTimeout(timer) }
  }
  return {start,close,send}
}

function corpus(cwd) {
  const dir = path.join(cwd,'corpus')
  fs.mkdirSync(dir)
  const files = fs.readdirSync(backend).filter(name=>name.endsWith('.cjs'))
  const needle = 'this.child.stdin.write(line)'
  const hits = []
  let bytes=0
  for (const name of files) {
    const data = fs.readFileSync(path.join(backend,name))
    fs.writeFileSync(path.join(dir,name),data)
    bytes+=data.length
    data.toString().split(/\r?\n/).forEach((line,i)=>{
      if (line.includes(needle)) hits.push(`corpus/${name}:${i+1}:${line}`)
    })
  }
  assert.equal(hits.length,1)
  return {files:files.length,bytes,command:`rg -n --no-heading --color never -F '${needle}' corpus`,hit:hits[0]}
}

function checkState(id,state) {
  assert.equal(state.sessionId,id)
  assert.equal(state.model.provider,'demo-local')
  assert.equal(state.model.id,'demo-root')
  assert.equal(state.isSettled,true)
  assert(!state.isCompacting)
}

function checkOutput(expected) {
  return result=>{
    assert.equal(result.exitCode,0,result.output)
    assert(!result.cancelled && !result.truncated)
    assert.equal(result.output.trim().replaceAll('\\','/'),expected)
  }
}

function exited(pid) {
  try { process.kill(pid,0); return false }
  catch (error) { if (error.code==='ESRCH') return true; throw error }
}

async function openPrivate(dataDir) {
  const pids = new Set()
  const daemon = await openDaemon(dataDir,event=>{
    if (event.type==='worker' && event.pid) pids.add(event.pid)
  })
  pids.add(JSON.parse(fs.readFileSync(path.join(dataDir,'broker.json'),'utf8')).pid)
  return {call:daemon.call,async close() {
    await daemon.close()
    for (const pid of pids) await until(`exit of ${pid}`,()=>exited(pid),10000)
  }}
}

// A separate pass times the installed daemon's public omp.rpc method in memory.
// Preserve the frames and write the observations only at shutdown, outside the
// measurements. The ordinary client, stdio and Bash runs never load this probe.
const probeFile = 'rpc-times.json'
function installProbe(id) {
  process.env.NODE_OPTIONS = '' // do not preload into any descendants
  delete process.env.FORGE_RPC_PROBE_ID
  const output = path.join(process.env.FORGE_PRIVATE_ROOT,'data',probeFile)
  const file = require.resolve(path.join(backend,'omp.cjs'))
  const factory = require(file)
  const elapsed = {get_state:[],get_last_assistant_text:[]}
  require.cache[file].exports = context=>{
    const api = factory(context), rpc = api.rpc
    api.rpc = async function(params) {
      const start = now()
      const result = await rpc.call(this,params)
      const duration = now()-start
      if (params.id===id) elapsed[params.cmd.type]?.push(duration)
      return result
    }
    return api
  }
  process.once('exit',()=>fs.writeFileSync(output,JSON.stringify(elapsed),{flag:'wx'}))
}

async function probeDaemon(dataDir,cwd) {
  const id = randomUUID(), outer = {}
  let daemon
  process.env.FORGE_RPC_PROBE_ID = id
  process.env.NODE_OPTIONS = `--require "${__filename.replaceAll('\\','/')}"`
  try { daemon = await openPrivate(dataDir) }
  finally {
    process.env.NODE_OPTIONS = ''
    delete process.env.FORGE_RPC_PROBE_ID
  }
  const {call} = daemon
  try {
    const session = await within(call('connect',{id,cwd}),'probe connect',90000)
    checkState(id,session.state)
    const run = type=>()=>call('rpc',{id,cmd:{type}})
    await within(measure({
      get_state:[run('get_state'),state=>checkState(id,state)],
      get_last_assistant_text:[run('get_last_assistant_text'),value=>assert.deepEqual(value,{})]
    },outer),'daemon probe')
    await call('release',{id})
  } finally { await daemon.close() }
  const elapsed = JSON.parse(fs.readFileSync(path.join(dataDir,probeFile),'utf8'))
  const report = {}
  for (const [name,total] of Object.entries(outer)) {
    assert.equal(elapsed[name].length,1+warmup+samples)
    const inner = elapsed[name].slice(1+warmup)
    const outside = total.map((time,i)=>time-inner[i])
    assert(outside.every(t=>t>=0),'Mismatched RPC intervals')
    report[name] = {client:stats(total),insideRpc:stats(inner),outsideRpc:stats(outside)}
  }
  return report
}

async function benchmark(dataDir,cwd,search) {
  const id = randomUUID(), directId = randomUUID(), startup = {}
  let direct, workerPid, start = now()
  const daemon = await openPrivate(dataDir)
  startup.daemonAndDial = ms(now()-start)
  try {
    const {call} = daemon
    start = now()
    const session = await within(call('connect',{id,cwd}),'connect',90000)
    startup.connectAndSnapshot = ms(now()-start)
    checkState(id,session.state)
    const rpc = cmd=>call('rpc',{id,cmd})
    const workers = ()=>call('workers') // brokerStatus is answered locally by client.cjs.
    const checkWorker = list=>{
      assert.equal(list.length,1)
      const [worker] = list
      assert.equal(worker.sid,id)
      assert(!worker.busy)
      assert(Number.isInteger(worker.pid) && worker.pid>0)
      workerPid??=worker.pid
      assert.equal(worker.pid,workerPid)
    }
    start = now()
    direct = directOmp(process.env.FORGE_OMP,cwd,directId)
    await within(direct.start(),'stdio startup',60000)
    startup.stdioSpawnAndHandshake = ms(now()-start)
    // In a fresh session there is no assistant text. This tiny response avoids
    // most of the state construction and serialization work of get_state.
    const tiny = 'get_last_assistant_text', empty = value=>assert.deepEqual(value,{})
    const queries = await within(measure({
      workers:[workers,checkWorker],
      rpc_get_state:[()=>rpc({type:'get_state'}),state=>checkState(id,state)],
      stdio_get_state:[()=>direct.send('get_state'),state=>checkState(directId,state)],
      rpc_get_last_assistant_text:[()=>rpc({type:tiny}),empty],
      stdio_get_last_assistant_text:[()=>direct.send(tiny),empty]
    }),'queries')
    const bash = command=>()=>rpc({type:'bash',command,excludeFromContext:true})
    const commands = await within(measure({
      bash_echo:[bash('echo RPC_OK'),checkOutput('RPC_OK')],
      bash_search:[bash(search.command),checkOutput(search.hit)]
    }),'Bash',120000)
    checkWorker(await workers())
    await call('release',{id})
    assert.deepEqual(await workers(),[])
    return {startup,...queries,...commands}
  } finally {
    const stops = await Promise.allSettled([direct?.close(),daemon.close()])
    for (const stop of stops) if (stop.status==='rejected') throw stop.reason
  }
}

async function main() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-rpc-'))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data')
  let connections=0
  // Neither the configured model endpoint nor the rejecting proxy forwards traffic.
  const sink = net.createServer(socket=>{connections++;socket.destroy()})
  try {
    sink.listen(0,'127.0.0.1')
    await once(sink,'listening')
    const port = sink.address().port
    delete process.env.BUN_OPTIONS
    privateProfile(base,cwd,dataDir,port)
    disableDiscovery(process.env.PI_CODING_AGENT_DIR)
    const proxy = `http://127.0.0.1:${port}`
    Object.assign(process.env,{HTTP_PROXY:proxy,HTTPS_PROXY:proxy,ALL_PROXY:proxy,NO_PROXY:''})
    const lock = JSON.parse(fs.readFileSync(path.join(pkg,'runtime','lock.json'),'utf8'))
    const search = corpus(cwd)
    const measurements = await benchmark(dataDir,cwd,search)
    const probe = await probeDaemon(dataDir,cwd)
    assert.equal(connections,0,'Unexpected connection to model endpoint or proxy')
    return {node:process.version,engine:lock.version,sha256:lock.sha256,search,
      timing:`ms, serial wall time; first per operation, then ${warmup} warmups excluded, nearest-rank percentiles`,
      ...measurements,probe}
  } finally {
    sink.close()
    process.chdir(original)
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:200})
  }
}

if (process.argv[1]===path.join(backend,'daemon.cjs') && process.env.FORGE_RPC_PROBE_ID) installProbe(process.env.FORGE_RPC_PROBE_ID)
if (require.main===module) main().then(report=>{
  console.log(JSON.stringify(report,null,2))
  console.log('workers = client ↔ daemon. rpc_* and bash_* = client ↔ daemon ↔ OMP. stdio_* = client ↔ separate rpc-ui OMP without daemon extensions.')
  console.log('First = first explicit call (connect already reads state). Bytes = JSON value only. Empty get_last_assistant_text approximates a minimal RPC round trip.')
  console.log('Probe = second daemon, insideRpc times omp.rpc on the daemon. outsideRpc = client time minus insideRpc per request, including the probe overhead.')
  console.log('Includes JSON, scheduling and handler work. Bash also includes execution and session recording. Differences do not isolate pure IPC.')
  console.log('Model/proxy connections: 0. Private processes exited and temporary profile removed.')
}).catch(error=>{console.error(error);process.exitCode=1})
