'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const { join, resolve, dirname } = require('node:path')
const { pathToFileURL } = require('node:url')
const { setTimeout: delay } = require('node:timers/promises')

const flow = 'google-flow-agent', director = 'director-hub-agent'
const plugins = resolve(__dirname, '../plugins')
const optional = id => ({ skip: !fs.existsSync(join(plugins,id)) && `Optional plugin ${id} is not installed` })
async function freePort() {
  const socket = net.createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise(done => socket.close(done))
  return port
}
async function fixture(t, id) {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'forge 服务 #'))
  const work = join(root, '导演 工作区'), port = await freePort()
  fs.mkdirSync(work)
  const url = `http://127.0.0.1:${port}`
  const env = { SystemRoot: process.env.SystemRoot || '', PATH: dirname(process.execPath), USERPROFILE: root,
    HOME: root, APPDATA: root, LOCALAPPDATA: root, TMP: root, TEMP: root, FORGE_PLUGIN_WORK_DIR: work,
    FORGE_SERVICE_PORT: String(port), FORGE_VIDEO_DIR: join(root, '视频') }
  const guard = join(root, 'offline.cjs')
  fs.writeFileSync(guard, `
    const net = require('node:net'), listen = net.Server.prototype.listen, connect = net.Socket.prototype.connect
    net.Server.prototype.listen = function(...args) {
      if (args[1] !== '127.0.0.1' || String(args[0]) !== process.env.FORGE_SERVICE_PORT) throw Error('unexpected listener')
      return listen.apply(this,args)
    }
    net.Socket.prototype.connect = function(...args) {
      const o = Array.isArray(args[0]) ? args[0][0] : args[0]
      if (o?.host !== '127.0.0.1' || String(o?.port) !== process.env.FORGE_SERVICE_PORT) throw Error('unexpected connection')
      return connect.apply(this,args)
    }
    require('node:child_process').ChildProcess.prototype.spawn = () => { throw Error('unexpected subprocess') }
  `)
  const flags = ['--require', guard]
  if (process.allowedNodeEnvironmentFlags.has('--allow-net')) flags.push('--permission','--allow-net','--allow-fs-read=*',`--allow-fs-write=${root}`)
  const options = { cwd: work, env, windowsHide: true, timeout: 12000 }
  const children = []
  t.after(async () => {
    for (const { child, closed } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await closed
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  function launch(script = join(plugins, id, 'studio.mjs')) {
    const child = spawn(process.execPath, [...flags, script], { ...options, stdio: ['pipe','pipe','pipe','ipc'] })
    const closed = once(child, 'close')
    const state = { child, closed, errors: '' }
    children.push(state)
    child.stderr.on('data', chunk => { state.errors = (state.errors + chunk).slice(-1300) })
    return state
  }
  async function ready(state) {
    for (let i = 0; i < 100 && state.child.exitCode === null; i++) {
      const res = await fetch(url + '/api/health', { signal: AbortSignal.timeout(700) }).catch(() => null)
      if (res?.ok) return res.json()
      await delay(50)
    }
    assert.fail(state.errors || 'service unavailable')
  }
  async function stop(state, ipc = false) {
    if (ipc) state.child.send('shutdown')
    else state.child.stdin.end('shutdown\n')
    const [code] = await state.closed
    assert.equal(code, 0, state.errors)
    await assert.rejects(fetch(url + '/api/health', { signal: AbortSignal.timeout(500) }))
  }
  function invoke(input, script = join(plugins, id, 'main.mjs')) {
    return spawnSync(process.execPath, [...flags, script], { ...options, encoding: 'utf8', input })
  }
  return { root, work, url, port, env, launch, ready, stop, invoke }
}

for (const [id, port] of [[flow,8787],[director,17920]]) test(`${id} studio manifest`, optional(id), () => {
  const { webService } = require(join(plugins,id,'plugin.json'))
  assert.deepEqual(webService, { port, entry:'studio.mjs', health:'/api/health' })
  assert.ok(fs.statSync(join(plugins,id,webService.entry)).isFile())
})
test('Flow standalone discovery', optional(flow), async () => {
  const { defaultEntry } = await import(pathToFileURL(join(plugins,flow,'config.mjs')))
  assert.equal(defaultEntry(), resolve(plugins,'../../flow-mcp/dist/index.js'))
  assert.equal(defaultEntry(resolve(plugins,'../.forge-runtime-standalone')), defaultEntry())
})

test('director UI and MCP share plans, all stages and knowledge without importing old data', optional(director), async t => {
  const { work, url, port, env, launch, ready, stop, invoke } = await fixture(t,director)
  function call(name, args) {
    const input = JSON.stringify({ id:1, jsonrpc:'2.0', method:'tools/call', params:{ name, arguments:args } }) + '\n'
    const child = invoke(input)
    assert.equal(child.status, 0, child.stderr)
    const { result } = JSON.parse(child.stdout)
    assert.ok(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  async function api(path, data, status = 200) {
    const res = await fetch(url + '/api/' + path, data && { method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify(data) })
    assert.equal(res.status, status, path)
    return res.json()
  }
  const old = join(work, 'director-kb', 'data')
  fs.mkdirSync(old, { recursive:true })
  fs.writeFileSync(join(old,'sessions.json'), 'legacy')
  const state = launch()
  assert.deepEqual(await ready(state), { name:director, ok:true, port, pid:state.child.pid })
  assert.match(await (await fetch(url)).text(), /导演台/)
  assert.match(await (await fetch(url + '/client.mjs')).text(), /session\/start/)
  assert.deepEqual((await api('bootstrap')).sessions, [])
  const first = call('kb_start', { mode:'explore', goal:'短片 A' })
  const second = await api('session/start', { mode:'reuse', goal:'短片 B' })
  const boot = await api('bootstrap')
  assert.equal(boot.root, join(work,'director-hub'))
  assert.deepEqual(boot.sessions.map(s => s.id).sort(), [first.session_id,second.session_id].sort())
  for (const stage of first.stages) {
    const row = await api(`stage?stage_id=${stage}&session_id=${first.session_id}`)
    assert.equal(row.goal, first.goal)
    assert.equal(row.task, boot.stages[stage])
  }
  assert.equal(call('kb_stage',{ stage_id:'S7', session_id:second.session_id }).goal, second.goal)
  const entry = await api('learn',{ category:'pitfall', title:'转场', content:'视线方向' })
  assert.equal(call('kb_lookup',{ query:'方向' }).entries[0].id, entry.id)
  const learned = call('kb_learn',{ category:'style', title:'雨夜', content:'低饱和' })
  assert.equal((await api('lookup?category=style&query=雨')).entries[0].id, learned.id)
  assert.equal((await api('lookup?offset=1')).entries.length, 1)
  await api('stage?session_id=../legacy&stage_id=S0', null, 400)
  await api('learn',{category:'unknown'},400)
  assert.equal((await fetch(url+'/api/learn',{method:'POST',headers:{Origin:'https://other.invalid'}})).status,403)
  assert.equal(fs.readFileSync(join(old,'sessions.json'),'utf8'),'legacy')
  await stop(state)
  env.FORGE_PLUGIN_WORK_DIR = join(work,'other')
  const other = launch()
  await ready(other)
  assert.deepEqual((await api('bootstrap')).sessions, [])
  assert.equal((await api('lookup')).total,0)
  await stop(other,true)
})

test('Flow fallback and override use identical port, workspace and output in Studio and MCP', optional(flow), async t => {
  const { root, url, port, env, work, invoke, launch, ready, stop } = await fixture(t,flow)
  const copy = join(root,'forge','plugins',flow)
  fs.cpSync(join(plugins,flow),copy,{ recursive:true })
  const report = `({cwd:process.cwd(), output:process.env.FLOW_MCP_OUTPUT, home:process.env.FLOW_MCP_HOME, port:process.env.FLOW_MCP_PORT, inherited:process.env.FLOW_MCP_OUTPUT_B64})`
  for (const name of ['flow-mcp','custom']) {
    const dist = join(root,name,'dist')
    fs.mkdirSync(dist,{recursive:true})
    fs.writeFileSync(join(dist,'package.json'),'{"type":"module"}')
    fs.writeFileSync(join(dist,'index.js'),`console.log(JSON.stringify(${report}))`)
    fs.writeFileSync(join(dist,'studio.js'),`throw Error('must not open a window')`)
    fs.writeFileSync(join(dist,'core.js'),'export class LocalCore {}')
    fs.writeFileSync(join(dist,'server.js'),`import {createServer} from 'node:http'
      export const PORT=Number(process.env.FLOW_MCP_PORT)
      export function startServer(){return new Promise(done=>createServer((req,res)=>{
        if(req.url==='/pending'){res.write('started');setTimeout(()=>res.end(' finished'),300);return}
        res.end(JSON.stringify(req.url==='/api/health'?{name:'flow-mcp'}:${report}))
      }).listen(PORT,'127.0.0.1',()=>done('owner')))} `)
    if (name === 'custom') {
      env.FORGE_FLOW_ENTRY = join(dist,'index.js')
      env.FORGE_FLOW_MEDIA = 'image'
      env.FORGE_IMAGE_DIR = join(root,'图片')
      fs.rmSync(join(root,'flow-mcp'),{recursive:true})
    }
    env.FLOW_MCP_OUTPUT_B64 = 'ignored'
    env.FLOW_MCP_PORT = '1'
    const mcp = invoke('',join(copy,'main.mjs'))
    assert.equal(mcp.status,0,mcp.stderr)
    const expected = {cwd:work,output:env.FORGE_IMAGE_DIR || env.FORGE_VIDEO_DIR,home:join(work,'flow-mcp'),port:String(port)}
    assert.deepEqual(JSON.parse(mcp.stdout),expected)
    const service = launch(join(copy,'studio.mjs'))
    assert.equal((await ready(service)).name, 'flow-mcp')
    assert.deepEqual(await (await fetch(url)).json(),expected)
    const pending = await fetch(url+'/pending')
    const drained = pending.text()
    await Promise.all([stop(service),drained])
    assert.equal(await drained,'started finished')
  }
  env.FORGE_FLOW_ENTRY = 'relative'
  assert.match(invoke('').stderr,/FORGE_FLOW_ENTRY/)
})

for (const id of [flow,director]) test(`${id} rejects invalid service ports before writing`, optional(id), async t => {
  const { env, work, invoke, root } = await fixture(t,id)
  env.FORGE_SERVICE_PORT = '65536'
  if (id === flow) env.FORGE_FLOW_ENTRY = join(root,'offline.cjs')
  assert.match(invoke('',join(plugins,id,'studio.mjs')).stderr,/端口无效/)
  assert.deepEqual(fs.readdirSync(work),[])
})

test('installed Flow Studio serves its actual HTML alongside an MCP handshake', {skip:optional(flow).skip || process.env.FORGE_TEST_INSTALLED_FLOW !== '1'}, async t => {
  const { env, port, url, launch, ready, stop, invoke } = await fixture(t,flow)
  env.FLOW_MCP_PORT = String(port)
  const service = launch()
  assert.deepEqual(await ready(service),{ name:'flow-mcp' })
  assert.match(await (await fetch(url)).text(), /<title>Flow Studio<\/title>/)
  const init = {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',clientInfo:{name:'offline',version:'1'},capabilities:{}}}
  const mcp = invoke(JSON.stringify(init)+'\n')
  assert.equal(mcp.status,0,mcp.stderr)
  assert.equal(JSON.parse(mcp.stdout).result.serverInfo.name,'flow-mcp')
  await stop(service)
})
