'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { execFileSync } = require('node:child_process')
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
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'forge plugin-')))
  // The panel child may still be releasing its working directory on Windows.
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8 }))
  const dataDir = join(root, 'profile'), cwd = join(root, 'project'), gem = join(root, 'gemini')
  const forge = join(root, 'forge', 'plugins'), backend = join(root, 'forge', 'backend')
  const env = { FORGE_PRIVATE_ROOT: root, HOME: root, USERPROFILE: root, ANTIGRAVITY_GEMINI_DIR: gem,
    FORGE_COMFY_ROOT: '', FORGE_COMFY_OUTPUT_DIR: '', FORGE_COMFY_PORT: '',
    FORGE_GEMINI_PLUGINS: join(root, 'ignored'), PI_CODING_AGENT_DIR: join(root, 'omp'), FORGE_NODE: process.execPath }
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key]
    process.env[key] = value
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before })
  }
  fs.mkdirSync(backend, { recursive: true })
  fs.mkdirSync(join(cwd, '.git'), { recursive: true })
  for (const name of ['plugins.cjs','plugin-catalog.cjs','plugin-paths.cjs','plugin-install.cjs','scopes.cjs','scope-store.mjs','effort.mjs','engine.cjs',
    'forge-plugins.mjs','panel-host.cjs','sidecars.cjs','monitor-library.cjs','panel-worker.mjs']) {
    fs.copyFileSync(join(__dirname, name), join(backend, name))
  }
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
  return { root, cwd, dataDir, gem, forge, backend, paths, id, scopes, set, parent, middle, leaf, launch,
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
  assert.deepEqual(result.plugins.map(p => p.id).sort(), ['built-in','explicit','installed'])
  assert.equal(result.plugins.find(p => p.id === 'explicit').ai, true)
  assert.equal(result.plugins.find(p => p.id === 'built-in').original, undefined)
  assert.deepEqual(result.optional, { mcp: [], rules: [], skills: [], agents: [] })
  delete process.env.FORGE_PRIVATE_ROOT
  const compatible = await load()
  assert.deepEqual(compatible.plugins.map(p => p.id).sort(), ['built-in','explicit','installed','legacy','pooled','workspace'])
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
  assert.equal(result.env.FORGE_PLUGIN_WORK_DIR, undefined)
  const fallback = servers(launch({ config: { plugins: { 'local-comfyui-agent': { path: dir, ai: true } } } })).comfy
  assert.equal(fallback.cwd, dir)
  assert.equal(fallback.env.COMFY_WORKSPACE, cwd)
})

test('a real panel child sees scoped paths, while project identity and the host cwd remain unchanged', async t => {
  const { backend, root, cwd, id, leaf, dataDir, paths, set, sidecars, sidecarOpen } = fixture(t)
  const dir = plugin(join(root, 'custom', 'demo'), 'preview')
  write(join(dir, 'sidecars', 'preview', 'main.mjs'), `
    import { SidecarApp } from 'sidecar_sdk'
    const app = new SidecarApp()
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
  const w = Object.assign(new EventEmitter(), { webContents: new EventEmitter(), isDestroyed: () => false })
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
  } finally { host.stop(w, opened.handle) }
  assert.equal(host.inUse(dir), false)
})

test('native Forge context and monitor fallback preserve dynamic ComfyUI and external panels', t => {
  const { root, forge, set, leaf, sidecarOpen, sidecars } = fixture(t)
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
      assert.equal(entry.data, join(root, 'data', 'plugin-data', pluginId))
    }
    const other = plugin(join(root, 'external', pluginId), sidecarId)
    write(join(other, 'sidecars', sidecarId, 'main.mjs'), '')
    enable(other)
    const imported = sidecarOpen(target)
    assert.equal(imported.dynamic, true)
    assert.equal(imported.file, join(other, 'sidecars', sidecarId, 'main.mjs'))
  }
})

test('ComfyUI monitor uses only local configuration, a detected sibling install and the private gallery', async t => {
  const { root, forge, set, leaf, sidecarOpen, monitorLibrary } = fixture(t)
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
  process.env.FORGE_COMFY_OUTPUT_DIR = dirname(explicit)
  assert.deepEqual((await monitorLibrary(params)).items.map(item => item.path).sort(), [explicit, privateImage].sort())

  const sibling = join(root, 'ComfyUI_windows_portable')
  write(join(sibling, 'ComfyUI', 'main.py'), '')
  assert.equal(sidecarOpen(params).logFile, join(sibling, 'ComfyUI', 'user', 'comfyui.log'))
  process.env.FORGE_COMFY_PORT = '18188'
  assert.equal(sidecarOpen(params).endpoint, 'http://127.0.0.1:18188')
  assert.equal(sidecarOpen(params).logFile, '')
  process.env.FORGE_COMFY_ROOT = join(root, 'my install')
  assert.equal(sidecarOpen(params).logFile, join(root, 'my install', 'ComfyUI', 'user', 'comfyui.log'))
  process.env.FORGE_COMFY_ROOT = '../relative'
  assert.throws(() => sidecarOpen(params), /FORGE_COMFY_ROOT/)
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
