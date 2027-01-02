'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { execFileSync, spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const { join, dirname, basename, sep } = require('node:path')
const { pathToFileURL } = require('node:url')

function write(file, body) {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body))
}
function plugin(dir, panel) {
  write(join(dir, 'plugin.json'), { name: basename(dir) })
  if (panel) write(join(dir, 'sidecars', panel, 'sidecar.json'), { has_web_ui: true, command: 'node', args: ['./main.mjs'] })
  return dir
}
function fixture(t, initialLocal) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'forge plugin-')))
  // The panel child may still be releasing its working directory on Windows.
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8 }))
  const privateRoot = join(root, 'install', 'revar_forge-data'), localFile = join(dirname(privateRoot), 'forge.local.json')
  const dataDir = join(privateRoot, 'data'), cwd = join(root, 'project'), gem = join(root, 'gemini')
  const forge = join(root, 'forge', 'plugins'), backend = join(root, 'forge', 'backend')
  const env = { FORGE_PRIVATE_ROOT: privateRoot, HOME: root, USERPROFILE: root, ANTIGRAVITY_GEMINI_DIR: gem,
    FORGE_COMFY_ROOT: '', FORGE_COMFY_OUTPUT_DIR: '', FORGE_COMFY_PORT: '',
    FORGE_FLOW_ENTRY:'', FORGE_PROJECTS_ROOT:'', FLOW_MCP_PORT:'', FORGE_DIRECTOR_PORT:'',
    FORGE_GEMINI_PLUGINS: join(root, 'ignored'), PI_CODING_AGENT_DIR: join(root, 'omp'), FORGE_NODE: process.execPath }
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key]
    process.env[key] = value
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before })
  }
  fs.mkdirSync(backend, { recursive: true })
  fs.mkdirSync(join(cwd, '.git'), { recursive: true })
  for (const name of ['plugins.cjs','plugin-catalog.cjs','plugin-paths.cjs','plugin-install.cjs','scopes.cjs','scope-store.mjs','effort.mjs','engine.cjs',
    'forge-plugins.mjs','panel-host.cjs','sidecars.cjs','monitor-library.cjs','panel-worker.mjs','mcp-services.cjs']) {
    fs.copyFileSync(join(__dirname, name), join(backend, name))
  }
  if (initialLocal) write(localFile,initialLocal(root))
  const ctx = { dataDir, broadcast() {} }
  const service = require(join(backend, 'plugins.cjs'))
  const scopes = require(join(backend, 'scopes.cjs'))(ctx)
  const create = (name, parentId) => scopes.projectEdit({ action: 'create', name, parentId }).projectId
  const parent = create('parent'), middle = create('middle', parent), leaf = create('leaf', middle)
  const id = 'target'
  scopes.projectEdit({ action: 'assign', projectId: leaf, id })
  const set = (projectId, patch) => scopes.scopeUpdate({ scope: 'project', projectId, patch })
  const paths = { work: join(root, '工作 #1'), image: join(root, 'pictures'), video: join(root, 'videos'), audio: join(root, 'audio') }
  scopes.scopeUpdate({ scope: 'global', patch: { pluginDirs: { image: paths.image, work: join(root, 'unused') } } })
  set(parent, { pluginDirs: { work: paths.work } })
  set(middle, { pluginDirs: { video: paths.video } })
  scopes.scopeUpdate({ scope: 'session', id, patch: { pluginDirs: { audio: paths.audio } } })
  const launch = target => service.workerOptions({ dataDir, id, cwd, ...target })
  return { root, localFile, cwd, dataDir, gem, forge, backend, paths, id, scopes, set, parent, middle, leaf, launch,
    ...service(ctx), ...require(join(backend, 'sidecars.cjs'))(ctx) }
}

function servers(result) {
  const dir = result.args[result.args.indexOf('--extension') + 1]
  return JSON.parse(fs.readFileSync(join(dir, 'mcp.json'), 'utf8')).mcpServers
}
function expected(paths) {
  return { COMFY_WORKSPACE: paths.work, FORGE_PLUGIN_WORK_DIR: paths.work, FORGE_IMAGE_DIR: paths.image,
    FORGE_VIDEO_DIR: paths.video, FORGE_AUDIO_DIR: paths.audio }
}

test('standalone excludes legacy roots and settings, compatibility mode retains them', async t => {
  const { root, cwd, dataDir, gem, forge, pluginCatalog } = fixture(t)
  plugin(join(forge, 'built-in'))
  plugin(join(dataDir, 'plugins', 'installed'))
  plugin(join(gem, 'config', 'plugins', 'legacy'))
  plugin(join(gem, 'plugin-pool', 'pooled'))
  plugin(join(cwd, '.agents', 'plugins', 'workspace'))
  plugin(join(root, 'ignored', 'config', 'plugins', 'wrong-root'))
  const dir = plugin(join(root, 'custom', 'explicit'))
  write(join(gem, 'config', 'config.json'), { plugins: { 'built-in': { enabled: true } } })
  write(join(gem, 'config', 'mcp_config.json'), { mcpServers: { old: { command: 'old' } } })
  write(join(gem, 'config', 'rules', 'old.md'), 'legacy')
  write(join(cwd, '.agents', 'rules', 'legacy.md'), 'legacy')
  const load = () => pluginCatalog({ cwd, config: { plugins: { explicit: { path: dir, ai: true }, legacy: { ai: true } } } })
  const calls = ['readFileSync', 'readdirSync', 'existsSync'].map(key => t.mock.method(fs, key))
  const result = await load()
  const legacyRoots = [gem, join(cwd, '.agents'), join(root, 'ignored')]
  for (const spy of calls) {
    const touched = spy.mock.calls.map(c => String(c.arguments[0])).filter(file => legacyRoots.some(dir => file.startsWith(dir)))
    spy.mock.restore()
    assert.deepEqual(touched, [])
  }
  assert.deepEqual(result.plugins.filter(p => !p.nativeMemo).map(p => p.id).sort(), ['built-in','explicit','installed'])
  assert.equal(result.plugins.find(p => p.id === 'explicit').ai, true)
  assert.equal(result.plugins.find(p => p.id === 'built-in').original, undefined)
  assert.deepEqual(result.optional, { mcp: [], rules: [], skills: [], agents: [] })
  delete process.env.FORGE_PRIVATE_ROOT
  const compatible = await load()
  assert.deepEqual(compatible.plugins.filter(p => !p.nativeMemo).map(p => p.id).sort(), ['built-in','explicit','installed','legacy','pooled','workspace'])
  assert.equal(compatible.plugins.find(p => p.id === 'legacy').ai, true)
  assert.equal(compatible.plugins.find(p => p.id === 'built-in').original, true)
  assert.equal(compatible.optional.mcp[0].name, 'old')
  assert.equal(compatible.optional.rules[0].name, 'old')
})

test('grants follow each ancestor, explicit projectId or inferred project without cwd, and exclude session overrides at project scope', async t => {
  const { root, forge, id, scopes, set, parent, middle, leaf, pluginCatalog, sidecars, launch } = fixture(t)
  const a = plugin(join(root, 'external', 'same'), 'view'), b = plugin(join(forge, 'same'), 'view')
  write(join(b, 'mcp.json'), { mcpServers: { example: { command: 'example' } } })
  const patch = state => ({ plugins: { same: state } })
  scopes.scopeUpdate({ scope: 'global', patch: patch({ path: a, ai: true, panel: true }) })
  set(parent, patch({ path: b, ai: true, panel: true }))
  set(middle, patch({ ai: true })) // Old flag cannot borrow its parent's source pin.
  set(leaf, patch({ path: b }))
  scopes.scopeUpdate({ scope: 'session', id, patch: patch({ path: a, ai: false, panel: false }) })
  const config = scopes.scopeGet({ id }).projectConfig
  for (const target of [{ id }, { projectId: leaf }, { projectId: leaf, id: 'other' }]) {
    const params = { ...target, scope: 'project', config }
    const [entry] = (await pluginCatalog(params)).plugins
    assert.equal(entry.path, b)
    assert.equal(entry.panel, true)
    assert.equal(entry.ai, false)
    assert.match(entry.diagnostics.join(' '), /旧开关/)
    assert.equal(sidecars(params)[0].enabled, true)
    assert.deepEqual(launch({ id: undefined, cwd: undefined, ...params }).args, [])
  }
  assert.equal(sidecars({ id })[0].enabled, false)
  set(middle, patch({ path: b, ai: true, panel: true }))
  assert.equal(servers(launch({ cwd: undefined, scope: 'project' })).example.cwd, config.pluginDirs.work)
  set(leaf, patch({ path: a }))
  assert.equal(sidecars({ projectId: leaf, scope: 'project' })[0].enabled, false)
  set(leaf, patch({ path: a, panel: true }))
  assert.equal(sidecars({ id, scope: 'project' })[0].enabled, true)
})

test('reload without cwd requires the live session to belong to the requested project', async t => {
  const { backend, dataDir, id, parent, leaf, cwd } = fixture(t)
  const released = []
  const api = require(join(backend, 'plugins.cjs'))({ dataDir, broadcast() {}, call(method, params) {
    if (method === 'workers') return [{ id: 'worker', sid: id, cwd }]
    assert.equal(method, 'release')
    released.push(params.id)
  } })
  const target = { id: 'worker', sid: id, projectId: leaf }
  await assert.rejects(api.pluginReload({ ...target, projectId: parent }), /会话已更改/)
  await assert.rejects(api.pluginReload({ ...target, cwd: dataDir }), /会话已更改/)
  await assert.rejects(api.pluginReload({ ...target, sid: 'old' }), /会话已更改/)
  assert.deepEqual(await api.pluginReload(target), { reloading: true })
  assert.deepEqual(released, ['worker'])
})

test('本机预设可覆盖、清空和恢复，不会随其他设置写入个人作用域', t => {
  const defaults = root => ({modelDirs:[{name:'本机库',path:join(root,'weights')}]})
  const { launch, scopes, dataDir, root } = fixture(t,defaults)
  const preset = defaults(root).modelDirs
  const custom = [{name:'新模型',path:join(root,'other')}]
  const save = modelDirs => scopes.scopeUpdate({scope:'global',patch:{modelDirs}})
  assert.equal(scopes.scopeGet().modelDirsDefault,true)
  assert.equal(launch().env.FORGE_MODEL_DIR,preset[0].path)
  assert.equal(JSON.parse(fs.readFileSync(join(dataDir,'scopes.json'),'utf8')).global.modelDirs,undefined)
  assert(!save(custom).modelDirsDefault)
  assert.equal(launch().env.FORGE_MODEL_DIR,custom[0].path)
  assert.deepEqual(save([]).config.modelDirs,[])
  assert.equal(launch().env.FORGE_MODEL_DIR,undefined)
  assert.deepEqual(scopes.scopePreview({scope:'global',patch:{modelDirs:null}}).after.modelDirs,preset)
  assert.deepEqual(save(null).global.modelDirs,preset)
  assert.equal(launch().env.FORGE_MODEL_DIR,preset[0].path)
})

test('scripts inherit effective directories without enabling a plugin or creating its output folders', t => {
  const { launch, paths } = fixture(t)
  const { env } = launch()
  const read = overrides => JSON.parse(execFileSync(process.execPath, ['-p',
    `JSON.stringify([process.env.FORGE_PLUGIN_WORK_DIR,process.env.FORGE_IMAGE_DIR,process.env.FORGE_VIDEO_DIR,process.env.FORGE_AUDIO_DIR])`],
    { env:{ FORGE_AUDIO_DIR:'old', ...overrides }, encoding:'utf8', windowsHide:true }))
  assert.deepEqual(read(env), [paths.work, paths.image, paths.video, paths.audio])
  assert.deepEqual(read(launch({config:{pluginDirs:{work:paths.work}}}).env), [paths.work, null, null, null])
  for (const dir of Object.values(paths)) assert.equal(fs.existsSync(dir), false)
})

test('模型目录整组继承，首项决定新下载位置，空列表和还原不泄露其他作用域的路径', t => {
  const { launch, scopes, id, parent, set, root } = fixture(t)
  const fast = { name:'高速盘', path:join(root,'模型 A') }, archive = { name:'旧模型', path:join(root,'模型 B') }
  const read = () => launch().env
  const session = modelDirs => scopes.scopeUpdate({scope:'session',id,patch:{modelDirs}})
  scopes.scopeUpdate({scope:'global',patch:{modelDirs:[fast,archive]}})
  assert.equal(read().FORGE_MODEL_DIR,fast.path)
  assert.deepEqual(JSON.parse(read().FORGE_MODEL_DIRS),[fast,archive])
  set(parent,{modelDirs:[archive,fast]})
  assert.equal(read().FORGE_MODEL_DIR,archive.path)
  session([fast])
  assert.deepEqual(JSON.parse(read().FORGE_MODEL_DIRS),[fast])
  for (const invalid of ['models','C:models','',fast.path+'\nother']) {
    assert.throws(()=>session([{name:'错误',path:invalid}]),/配置值无效/)
  }
  assert.throws(()=>session([fast,{...archive,path:fast.path+sep}]),/重复/)
  assert.throws(()=>session([fast,{...archive,name:fast.name}]),/重复/)
  assert.throws(()=>session([{...fast,name:' '}]),/配置值无效/)
  assert.equal(read().FORGE_MODEL_DIR,fast.path)
  session([])
  const clean = execFileSync(process.execPath,['-p','JSON.stringify([process.env.FORGE_MODEL_DIR,process.env.FORGE_MODEL_DIRS])'],
    {env:{FORGE_MODEL_DIR:'old',FORGE_MODEL_DIRS:'old',...read()},encoding:'utf8',windowsHide:true})
  assert.deepEqual(JSON.parse(clean),[null,null])
  session(null)
  assert.equal(read().FORGE_MODEL_DIR,archive.path)
  set(parent,{modelDirs:null})
  assert.equal(read().FORGE_MODEL_DIR,fast.path)
  for (const item of [fast,archive]) assert(!fs.existsSync(item.path))
})

test('stdio runs relative scripts in the selected work directory and preserves explicit cwd, HTTP and secret references', t => {
  const { cwd, forge, paths, parent, set, launch } = fixture(t)
  const dir = plugin(join(forge, 'local-comfyui-agent'))
  write(join(dir, 'src', 'test.cjs'), `console.log(JSON.stringify({ cwd: process.cwd(), arg: process.argv[2],
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('FORGE_') || k.startsWith('COMFY_'))) }))`)
  write(join(dir, 'mcp.json'), { mcpServers: {
    comfy: { command: process.execPath, args: ['./src/test.cjs', 'out.png'], env: { FORGE_IMAGE_DIR: 'old' } },
    explicit: { command: 'node', cwd: './src', args: ['test.cjs'], env: { TOKEN: 'sensitive-value' } },
    module: { command: 'python', args: ['-m', 'some_module'] },
    remote: { url: 'https://example.invalid/mcp', headers: { Authorization: 'sensitive-value' } }
  } })
  set(parent, { plugins: { 'local-comfyui-agent': { path: dir, ai: true } } })
  const before = process.cwd(), result = launch({ sid: 'running' })
  assert.deepEqual(result.pluginPaths,[dir])
  const all = servers(result), { comfy, explicit, remote } = all
  const env = { ...expected(paths), COMFY_SESSION_ID: 'running' }
  assert.deepEqual(comfy.env, env)
  const output = execFileSync(comfy.command, comfy.args, { cwd: comfy.cwd, env: comfy.env, encoding: 'utf8' })
  assert.deepEqual(JSON.parse(output), { ...env, cwd: paths.work, arg: 'out.png' })
  assert.equal(process.cwd(), before)
  assert.deepEqual(fs.readdirSync(cwd), ['.git'])
  for (const dir of Object.values(paths)) assert.ok(fs.statSync(dir).isDirectory())
  assert.equal(explicit.cwd, join(dir, 'src'))
  assert.deepEqual(explicit.args, ['test.cjs'])
  assert.equal(explicit.env.FORGE_AUDIO_DIR, paths.audio)
  assert.equal(all.module.cwd, dir)
  assert.equal(all.module.env.COMFY_WORKSPACE, paths.work)
  assert.match(explicit.env.TOKEN, /^!node /)
  assert.match(remote.headers.Authorization, /^!node /)
  assert.equal(remote.env, undefined)
  assert.equal(remote.cwd, undefined)
  assert.doesNotMatch(JSON.stringify([all, result]), /sensitive-value/)
  assert.equal(result.env.FORGE_PLUGIN_WORK_DIR, paths.work)
  assert.equal(result.env.FORGE_AUDIO_DIR, paths.audio)
  const fallback = servers(launch({ config: { plugins: { 'local-comfyui-agent': { path: dir, ai: true } } } })).comfy
  assert.equal(fallback.cwd, dir)
  assert.equal(fallback.env.COMFY_WORKSPACE, cwd)
})

test('native memo needs no optional files and a same-name panel cannot claim its identity', t => {
  const { dataDir, sidecars, sidecarOpen, set, leaf } = fixture(t)
  const target = { projectId:leaf, pluginId:'builtin/memo', sidecarId:'memo_panel' }
  const memo = sidecarOpen(target)
  assert.equal(memo.kind, 'memo')
  assert.equal(memo.dynamic, undefined)
  const copy = plugin(join(dataDir,'plugins','conversation-memo'), 'memo_panel')
  write(join(copy,'sidecars','memo_panel','main.mjs'), '')
  set(leaf, { plugins: { 'conversation-memo': { path:copy, panel:true } } })
  assert.equal(sidecars(target).filter(panel => panel.kind === 'memo').length, 1)
  assert.equal(sidecarOpen({ ...target, pluginId:'conversation-memo' }).kind, 'sidecar')
  assert.equal(sidecarOpen(target).kind, 'memo')
})

test('installed Studio launch requires its selected source and live MCP grant through start and restart', async t => {
  const { backend, root, cwd, id, leaf, dataDir, paths, set, launch, pluginCatalog, pluginInstall } = fixture(t)
  const name = 'director-hub-agent'
  const source = plugin(join(root, 'custom', name))
  const manifest = { name, webService:{ port:17920, health:'/api/health', entry:'studio.mjs' } }
  write(join(source,'plugin.json'), manifest)
  write(join(source,'studio.mjs'), `process.stdin.once('data', () => process.exit(0))`)
  write(join(source,'mcp.json'), { mcpServers:{ director:{ command:'node', args:['${PLUGIN_ROOT}/main.mjs'] } } })
  write(join(source,'main.mjs'), '')
  const { path:dir } = await pluginInstall({ path:source })
  const select = state => set(leaf,{plugins:{ [name]:state }})
  const target = { id, cwd, plugin:name, path:source, config:{ plugins:{ [name]:{ path:source, ai:true } } } }
  let revoke = false, child
  const manager = require(join(backend,'mcp-services.cjs')).createManager({ dataDir }, { fuseParent(){}, mcpSessions:() => [] }, {
    probe(){
      if (revoke) { revoke = false; select({ path:dir, ai:false }) }
      return child?.exitCode === null ? 'ready' : 'offline'
    },
    launch(command,args,options){
      assert.deepEqual(args,[join(dir,'studio.mjs')])
      assert.equal(options.cwd,paths.work)
      return child = spawn(command,args,options)
    }
  })
  t.after(() => { if (child?.exitCode === null) child.kill() })
  const site = async () => (await manager.api.mcpOverview(target)).sites[name]
  const control = (action, owner) => manager.api.mcpService({...target, action, owner})
  for (const state of [{ai:true}, {path:source, ai:true}, {path:dir, ai:false, panel:true}]) {
    select(state)
    assert.equal(await site(), undefined)
    await assert.rejects(control('start'), /不由 Forge/)
  }
  select({path:dir, ai:true})
  const key = (await pluginCatalog({id,cwd})).plugins.find(p => p.id === name).mcp[0].key
  set(leaf,{mcp:{[key]:false}})
  assert.equal(await site(), undefined)
  assert.deepEqual(launch().args, [])
  set(leaf,{mcp:{[key]:true}})
  write(join(dir,'plugin.json'),{...manifest,name:'other'})
  assert.equal(await site(), undefined)
  write(join(dir,'plugin.json'),manifest)
  fs.renameSync(dir, dir + '-original')
  fs.symlinkSync(source,dir,'junction')
  assert.equal(await site(), undefined)
  assert.deepEqual(launch().args, [])
  fs.unlinkSync(dir)
  fs.renameSync(dir + '-original',dir)
  fs.unlinkSync(join(dir,'studio.mjs'))
  fs.linkSync(join(source,'studio.mjs'),join(dir,'studio.mjs'))
  assert.equal((await site()).canStart,false)
  await assert.rejects(control('start'),/网页入口/)
  fs.unlinkSync(join(dir,'studio.mjs'))
  fs.copyFileSync(join(source,'studio.mjs'),join(dir,'studio.mjs'))
  assert.equal((await site()).canStart,true)
  assert.equal(fs.existsSync(paths.work),false)
  revoke = true
  await assert.rejects(control('start'), /授权/)
  assert.equal(child,undefined)
  select({path:dir,ai:true})
  assert.equal(fs.realpathSync.native(servers(launch()).director.args[0]),join(dir,'main.mjs'))
  await control('start')
  const {owner} = await site()
  assert.ok(owner)
  select({path:dir,ai:false})
  assert.equal((await site()).mismatch,true)
  await assert.rejects(control('restart',owner), /工作目录或入口已变化/)
  await assert.rejects(control('stop','stale'), /同一实例/)
  await control('stop',owner)
  assert.equal(manager.live(),false)
  assert.equal(await site(),undefined)
})

test('only installed Flow receives its configured service entry, including relative environment overrides', async t => {
  const { root, localFile, dataDir, id, cwd, leaf, set, backend, launch } = fixture(t)
  const name = 'google-flow-agent'
  const dir = plugin(join(dataDir,'plugins',name))
  const external = plugin(join(root,'external',name))
  for (const copy of [dir,external]) {
    write(join(copy,'plugin.json'), {name,webService:{port:8787,health:'/api/health',entry:'studio.mjs'}})
    write(join(copy,'mcp.json'), {mcpServers:{flow:{command:'node',args:['./main.mjs']}}})
    write(join(copy,'studio.mjs'),'')
    write(join(copy,'main.mjs'),'')
  }
  const { api } = require(join(backend,'mcp-services.cjs')).createManager({dataDir}, {fuseParent(){},mcpSessions:() => []}, {probe:()=>'offline'})
  const select = path => set(leaf,{plugins:{[name]:{path,ai:true}}})
  select(dir)
  assert.equal(servers(launch()).flow.env.FORGE_FLOW_ENTRY, undefined)
  write(localFile, {paths:{FORGE_FLOW_ENTRY:'../flow service/dist/index.js', FORGE_PROJECTS_ROOT:'../projects'}})
  write(join(root,'flow service','dist','index.js'), '')
  assert.equal((await api.mcpOverview({id,cwd})).sites[name].canStart, true)
  const {env} = servers(launch()).flow
  assert.equal(env.FORGE_FLOW_ENTRY,join(root,'flow service','dist','index.js'))
  assert.equal(env.FORGE_PROJECTS_ROOT,undefined)
  process.env.FORGE_FLOW_ENTRY = './custom.js'
  assert.equal(servers(launch()).flow.env.FORGE_FLOW_ENTRY,join(dirname(localFile),'custom.js'))
  select(external)
  assert.equal((await api.mcpOverview({id,cwd})).sites[name],undefined)
  assert.equal(servers(launch()).flow.env.FORGE_FLOW_ENTRY,undefined)
})

test('project-archive gets only its own root from the private profile configuration', t => {
  const { root, localFile, dataDir, leaf, set, launch } = fixture(t)
  const name = 'project-archive'
  const dir = plugin(join(dataDir,'plugins',name))
  write(join(dir,'mcp.json'), {mcpServers:{archive:{command:'node'}}})
  set(leaf,{plugins:{[name]:{path:dir,ai:true}}})
  write(localFile, {paths:{FORGE_PROJECTS_ROOT:'../项目', FORGE_FLOW_ENTRY:'../service.js', FORGE_COMFY_ROOT:'../portable'}})
  const {env} = servers(launch()).archive
  assert.equal(env.FORGE_PROJECTS_ROOT,join(root,'项目'))
  assert.equal(env.FORGE_COMFY_ROOT,undefined)
  assert.equal(env.FORGE_FLOW_ENTRY,undefined)
  process.env.FORGE_PROJECTS_ROOT = './other'
  assert.equal(servers(launch()).archive.env.FORGE_PROJECTS_ROOT,join(dirname(localFile),'other'))
  delete process.env.FORGE_PROJECTS_ROOT
  delete process.env.FORGE_PRIVATE_ROOT
  assert.equal(servers(launch()).archive.env.FORGE_PROJECTS_ROOT,undefined)
})

for (const source of ['installed','import']) test(`a real ${source} panel child sees scoped paths without changing project or host cwd`, async t => {
  const { backend, root, cwd, id, leaf, dataDir, paths, set, sidecars, sidecarOpen } = fixture(t)
  const dir = plugin(join(source === 'installed' ? join(dataDir,'plugins') : join(root, 'custom'), 'demo'), 'preview')
  write(join(dir, 'sidecars', 'preview', 'main.mjs'), `
    import { SidecarApp } from 'sidecar_sdk'
    const app = new SidecarApp()
    let calls = 0
    app.api('/count', () => ++calls)
    app.page('/', () => ({ cwd: process.cwd(), ...Object.fromEntries(Object.entries(process.env)
      .filter(([k]) => /^(FORGE_|COMFY_|ANTIGRAVITY_)/.test(k))) }))
    app.run()
  `)
  set(leaf, { plugins: { demo: { path: dir, panel: true } } })
  const target = { id: 'local', sid: id, cwd, pluginId: 'demo', sidecarId: 'preview' }
  assert.deepEqual(sidecars(target)[0].paths, paths)
  assert.deepEqual(sidecarOpen(target).paths, paths)
  assert.equal(fs.existsSync(paths.work), false)
  // Only replace the desktop API. The host, worker, SDK import and IPC are real.
  const electron = join(backend, 'node_modules', 'electron', 'index.js')
  write(electron, `
    const guest = { setPermissionCheckHandler(){}, setPermissionRequestHandler(){}, on(){},
      protocol: { handle(scheme, handler){ exports.serve = handler } } }
    exports.session = { fromPartition: () => guest }
    exports.protocol = { registerSchemesAsPrivileged(){} }
    exports.dialog = { showMessageBox: async () => ({ response: 1 }) }
    exports.app = { on(){} }
  `)
  const host = require(join(backend, 'panel-host.cjs'))({ dataDir })
  const makeWindow = () => Object.assign(new EventEmitter(), { webContents: new EventEmitter(), isDestroyed: () => false })
  const w = makeWindow(), popup = makeWindow()
  const navigate = win => {
    win.webContents.emit('did-start-navigation', {}, 'file:///index.html', false, true)
    win.webContents.emit('did-navigate')
  }
  const count = async panel => (await require(electron).serve(new Request(new URL('/count',panel.url)))).json()
  const before = process.cwd()
  assert.equal(host.inUse(dir), false)
  const opened = await host.start(w, target)
  try {
    assert.equal(host.inUse(dir), true)
    assert.equal(host.inUse(dirname(dir)), false)
    assert.deepEqual(opened.paths, paths)
    const url = new URL(opened.url)
    assert.equal(url.searchParams.get('workspaceUri'), pathToFileURL(paths.work).href)
    assert.equal(url.searchParams.get('workspace'), paths.work)
    assert.equal(url.searchParams.get('projectCwd'), cwd)
    for (const [key, dir] of Object.entries(paths)) assert.equal(url.searchParams.get(key+'Dir'), dir)
    const response = await require(electron).serve(new Request(url))
    assert.deepEqual(await response.json(), { ...expected(paths), cwd: paths.work, FORGE_WORKSPACE: cwd,
      FORGE_SESSION_ID: id, COMFY_SESSION_ID: id, FORGE_PANEL: 'demo/preview' })
    assert.equal(process.cwd(), before)
    assert.equal(await count(opened), 1)
    const other = await host.start(popup,target)
    const prompt = t.mock.method(require(electron).dialog,'showMessageBox')
    host.recover(w)
    host.stop(w, opened.handle)
    assert.equal((await require(electron).serve(new Request(url))).status, 403)
    await assert.rejects(host.start(w,target), /窗口正在恢复/)
    navigate(w)
    const resumed = await host.start(w,target)
    assert.notEqual(resumed.handle,opened.handle)
    host.stop(w, opened.handle)
    host.stop(popup, resumed.handle)
    assert.equal(await count(resumed), 2)
    assert.equal(await count(other), 1)
    assert.equal(host.accepts(w,{partition:resumed.partition,src:resumed.url}),true)
    assert.equal(host.accepts(popup,{partition:resumed.partition,src:resumed.url}),false)
    navigate(w)
    assert.equal((await require(electron).serve(new Request(resumed.url))).status, 403)

    host.recover(popup)
    navigate(popup)
    host.recover(popup,w)
    popup.emit('closed')
    navigate(w)
    assert.equal(host.inUse(dir),true)
    await assert.rejects(host.start(w,{...target,id:'different'}), /没有可恢复/)
    const panelDir = join(dir,'sidecars','preview'), file = join(panelDir,'main.mjs')
    const manifest = join(panelDir,'sidecar.json'), original = fs.readFileSync(file,'utf8')
    write(manifest,{has_web_ui:true,command:'node',args:['./main.mjs'],ui_config:{views:[{path:'/'},{path:'/other'}]}})
    await assert.rejects(host.start(w,{...target,page:'/other'}), /没有可恢复/)
    set(leaf,{plugins:{demo:{path:dir,panel:false}}})
    await assert.rejects(host.start(w,target), /启用此面板/)
    set(leaf,{plugins:{demo:{path:dir,panel:true}}})
    const trustFile = join(dataDir,'trusted-panels.json'), trust = fs.readFileSync(trustFile,'utf8')
    write(file,original+'\n')
    await assert.rejects(host.start(w,target), /未经信任/)
    // Trust granted to the new code elsewhere cannot replace a retained worker.
    const [entry] = sidecars(target)
    const hash = require('node:crypto').createHash('sha256').update(entry.file).update(JSON.stringify(entry.args)).update(fs.readFileSync(file))
    write(trustFile,{[entry.file]:hash.digest('hex')})
    await assert.rejects(host.start(w,target), /没有可恢复/)
    write(file,original)
    write(trustFile,{})
    await assert.rejects(host.start(w,target), /未经信任/)
    write(trustFile,trust)
    assert.equal(prompt.mock.callCount(),0)
    const moved = await host.start(w,target)
    host.stop(w,other.handle)
    assert.equal(await count(moved),2)
    t.mock.timers.enable({apis:['setTimeout']})
    host.recover(w)
    navigate(w)
    t.mock.timers.tick(60000)
    t.mock.timers.reset()
    assert.equal(host.inUse(dir),false)
  } finally { w.emit('closed'); popup.emit('closed') }
  assert.equal(host.inUse(dir), false)
})

test('native Forge context and monitor fallback preserve dynamic ComfyUI and external panels', t => {
  const { root, dataDir, forge, set, leaf, sidecarOpen, sidecars } = fixture(t)
  for (const [pluginId, sidecarId, kind] of [['local-comfyui','comfy_monitor','monitor'], ['desktop-context','context','context']]) {
    const target = { projectId: leaf, pluginId, sidecarId }
    const enable = path => set(leaf, { plugins: { [pluginId]: { path, panel: true } } })
    const dir = plugin(join(forge, pluginId), sidecarId)
    enable(dir)
    if (kind === 'monitor') {
      const panel = join(dir, 'sidecars', sidecarId)
      write(join(panel, 'main.mjs'), '')
      const dynamic = sidecars(target).find(p => p.pluginId === pluginId)
      assert.equal(dynamic.kind, 'sidecar')
      assert.equal(dynamic.dynamic, true)
      write(join(panel, 'sidecar.json'), { has_web_ui: true })
    }
    const entry = sidecarOpen(target)
    assert.equal(entry.kind, kind)
    assert.equal(entry.supported, true)
    assert.equal(entry.dynamic, undefined)
    if (kind === 'monitor') {
      assert.ok(entry.tools.includes('comfy_'))
      assert.equal(entry.data, join(dataDir, 'plugin-data', pluginId))
    }
    const other = plugin(join(root, 'external', pluginId), sidecarId)
    write(join(other, 'sidecars', sidecarId, 'main.mjs'), '')
    enable(other)
    const imported = sidecarOpen(target)
    assert.equal(imported.dynamic, true)
    assert.equal(imported.file, join(other, 'sidecars', sidecarId, 'main.mjs'))
  }
})

test('installed monitor is dynamic, the compact host uses only data and denies redirected or imported panels', async t => {
  t.mock.method(require('node:http'),'request', () => { throw Object.assign(Error('offline'),{ code:'ECONNREFUSED' }) })
  const { root, localFile, dataDir, set, leaf, sidecars, sidecarOpen, monitorAction, monitorLibrary, launch } = fixture(t)
  const pluginId = 'local-comfyui', sidecarId = 'comfy_monitor'
  const dir = plugin(join(dataDir,'plugins',pluginId),sidecarId)
  const params = { projectId:leaf, pluginId, sidecarId, confirmed:true, action:'start' }
  const enable = path => set(leaf,{plugins:{ [pluginId]:{ path, panel:true, ai:true } }})
  const panel = join(dir,'sidecars',sidecarId)
  write(join(panel,'main.mjs'),'')
  write(join(dir,'local.mjs'), `throw Error('must not import plugin code')`)
  write(join(dir,'mcp.json'), {mcpServers:{comfy:{command:'node'}}})
  write(join(dir,'sidecars','comfy.local'),{ launchScript:'../outside.cmd' })
  enable(dir)
  const remote = servers(launch()).comfy.env
  assert.equal(remote.FORGE_COMFY_ROOT,undefined)
  assert.equal(remote.FORGE_COMFY_PORT,'8188')
  write(localFile, {paths:{FORGE_COMFY_ROOT:'../portable'}})
  const entry = sidecars(params).find(item => item.pluginId === pluginId)
  assert.equal(entry.kind,'sidecar')
  assert.equal(entry.dynamic,true)
  const compact = sidecarOpen(params)
  assert.equal(compact.kind,'monitor')
  const {env} = servers(launch()).comfy
  assert.equal(env.FORGE_COMFY_DATA_DIR,join(dataDir,'plugin-data',pluginId))
  assert.equal(env.FORGE_COMFY_ROOT,join(root,'portable'))
  assert.equal(compact.logFile,join(env.FORGE_COMFY_ROOT,'ComfyUI','user','comfyui.log'))
  await assert.rejects(monitorAction(params), /launchScript/)
  const external = plugin(join(root,'external',pluginId),sidecarId)
  const externalPanel = join(external,'sidecars',sidecarId)
  write(join(externalPanel,'main.mjs'),'')
  write(join(external,'mcp.json'),{mcpServers:{comfy:{command:'node'}}})
  enable(external)
  assert.equal(sidecarOpen(params).kind,'sidecar')
  const other = servers(launch()).comfy.env
  assert.equal(other.FORGE_COMFY_DATA_DIR,undefined)
  assert.equal(other.FORGE_COMFY_ROOT,undefined)
  await assert.rejects(monitorLibrary(params), /确认来源/)
  enable(dir)
  fs.renameSync(panel,panel+'-original')
  fs.symlinkSync(externalPanel,panel,'junction')
  assert.throws(() => sidecarOpen(params), /链接/)
  await assert.rejects(monitorAction(params), /确认来源/)
})

test('ComfyUI monitor supports remote-only operation, explicit installation paths and a private gallery', async t => {
  const { root, localFile, forge, set, leaf, sidecarOpen, monitorLibrary } = fixture(t)
  const pluginId = 'local-comfyui', sidecarId = 'comfy_monitor'
  const dir = plugin(join(forge, pluginId), sidecarId)
  write(join(dir, 'sidecars', sidecarId, 'sidecar.json'), { has_web_ui: true })
  set(leaf, { plugins: { [pluginId]: { path: dir, panel: true } } })
  const params = { projectId: leaf, pluginId, sidecarId, scope: 'all' }
  const entry = sidecarOpen(params)
  assert.equal(entry.logFile, '')
  const privateImage = join(entry.data, 'outputs', 'private.png')
  write(privateImage, 'private')
  const scan = t.mock.method(fs.promises, 'readdir')
  const gallery = await monitorLibrary(params)
  assert.deepEqual(gallery.items.map(item => item.path), [privateImage])
  assert.ok(scan.mock.calls.every(c => c.arguments[0].startsWith(entry.data + sep)))
  scan.mock.restore()
  const explicit = join(root, 'custom', 'image.png')
  write(explicit, 'custom')
  process.env.FORGE_COMFY_OUTPUT_DIR = '../custom'
  assert.deepEqual((await monitorLibrary(params)).items.map(item => item.path).sort(), [explicit, privateImage].sort())

  process.env.FORGE_COMFY_PORT = '18188'
  assert.equal(sidecarOpen(params).endpoint, 'http://127.0.0.1:18188')
  assert.equal(sidecarOpen(params).logFile, '')
  write(localFile, {paths:{FORGE_COMFY_ROOT:'../configured'}})
  assert.equal(sidecarOpen(params).logFile, join(root, 'configured', 'ComfyUI', 'user', 'comfyui.log'))
  process.env.FORGE_COMFY_ROOT = join(root, 'my install')
  assert.equal(sidecarOpen(params).logFile, join(root, 'my install', 'ComfyUI', 'user', 'comfyui.log'))
  process.env.FORGE_COMFY_ROOT = './relative'
  assert.equal(sidecarOpen(params).logFile, join(dirname(localFile), 'relative', 'ComfyUI', 'user', 'comfyui.log'))
  process.env.FORGE_COMFY_ROOT = '//server/share'
  assert.throws(() => sidecarOpen(params), /FORGE_COMFY_ROOT/)
  delete process.env.FORGE_COMFY_ROOT
  process.env.FORGE_COMFY_PORT = '8188@example.com'
  assert.throws(() => sidecarOpen(params), /端口无效/)
})

test('monitor filters history by plugin workspace but queries artifacts by project cwd and rechecks grants', async t => {
  const { id, cwd, paths, dataDir, forge, backend, leaf, set, sidecarOpen } = fixture(t)
  const pluginId = 'local-comfyui', sidecarId = 'comfy_monitor'
  const dir = plugin(join(forge, pluginId), sidecarId)
  write(join(dir, 'sidecars', sidecarId, 'sidecar.json'), { has_web_ui: true })
  set(leaf, { plugins: { [pluginId]: { path: dir, panel: true } } })
  const params = { id: 'worker', sid: id, cwd, pluginId, sidecarId, scope: 'workspace', historyOnly: true }
  const { data } = sidecarOpen(params)
  write(join(data, 'history.jsonl'), [cwd, paths.work].map(workspace => JSON.stringify({ workspace, workflow: basename(workspace) })).join('\n'))
  let query
  const api = require(join(backend, 'sidecars.cjs'))({ dataDir, call(method, target) {
    assert.equal(method, 'artifacts')
    query = target
    return []
  } })
  const { history } = await api.monitorLibrary(params)
  assert.deepEqual(history.map(row => row.workflow), [basename(paths.work)])
  assert.equal(query.cwd, cwd)
  set(leaf, { plugins: { [pluginId]: { path: null } } })
  await assert.rejects(api.monitorLibrary(params), /确认来源/)
})
