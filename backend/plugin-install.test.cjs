'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { join } = path

const name = 'conversation-memo'
function fixture(root, title) {
  const dir = join(root, name)
  const panel = join(dir, 'sidecars', 'memo_panel')
  fs.mkdirSync(panel, { recursive: true })
  fs.writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name, displayName: title }))
  fs.writeFileSync(join(panel, 'sidecar.json'), JSON.stringify({ has_web_ui: true, command: 'node', args: ['main.mjs'] }))
  fs.writeFileSync(join(panel, 'main.mjs'), `// ${title}`)
  fs.mkdirSync(join(dir, 'rules'))
  fs.writeFileSync(join(dir, 'rules', 'sample.md'), title)
  return dir
}

test('Forge plugin source selection and independent installation', async t => {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'forge-plugins-'))
  const dataDir = join(root, 'profile'), cwd = join(root, 'project'), id = 'session-test'
  const gem = join(root, 'gemini')
  const env = { HOME: root, USERPROFILE: root, ANTIGRAVITY_GEMINI_DIR: gem, PI_CODING_AGENT_DIR: join(root, 'omp'), FORGE_PRIVATE_ROOT: '' }
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key]
    process.env[key] = value
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before })
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  // Load the real discovery code relative to a disposable Forge project.
  const backend = join(root, 'forge', 'backend')
  fs.mkdirSync(backend, { recursive: true })
  for (const file of ['engine.cjs','plugin-catalog.cjs','plugin-paths.cjs','plugins.cjs','sidecars.cjs','monitor-library.cjs','scopes.cjs','scope-store.mjs','effort.mjs','plugin-install.cjs','forge-plugins.mjs']) {
    fs.copyFileSync(join(__dirname, file), join(backend, file))
  }
  const context = { dataDir, broadcast() {} }
  const service = require(join(backend, 'plugins.cjs'))
  const api = service(context)
  const { sidecars, sidecarOpen } = require(join(backend, 'sidecars.cjs'))(context)
  const scopes = require(join(backend, 'scopes.cjs'))(context)
  const target = { id, cwd }
  const config = () => scopes.scopeGet(target).config
  const select = (scope, value) => scopes.scopeUpdate({ ...target, scope, patch: { plugins: { [name]: value } } })
  const catalog = async () => (await api.pluginCatalog({ ...target, config: config() })).plugins.find(p => p.id === name)
  const panel = () => sidecars(target).find(p => p.pluginId === name)
  const launch = () => service.workerOptions({ ...target, dataDir, config: config() })
  const legacy = fixture(join(gem,'config','plugins'), 'legacy')
  select('project', { panel: true, ai: true })
  assert.equal(panel().kind, 'memo')
  assert.equal(panel().enabled, true)
  const dev = fixture(join(root,'forge','plugins'), 'development')
  assert.equal((await catalog()).source, 'forge')
  assert.equal(panel().dynamic, true)
  assert.equal(panel().enabled, false)
  assert.deepEqual(launch().args, [])
  assert.throws(() => sidecarOpen({ ...target, pluginId: name, sidecarId: 'memo_panel' }), /确认来源/)
  const dir = fixture(join(root,'download'), 'independent')
  assert.equal(api.pluginImport({ path: dir }).exists, false)
  const copy = await api.pluginInstall({ path: dir })
  assert.equal(copy.path, join(dataDir, 'plugins', name))
  assert.equal(api.pluginImport({ path: dir }).exists, true)
  assert.deepEqual((await catalog()).alternatives.map(p => p.path), [dev, legacy])
  assert.equal((await catalog()).source, 'installed')
  select('global', { path: copy.path, ai: false, panel: false })
  assert.equal(panel().enabled, false, 'old project override must not grant access to the new global source')
  assert.deepEqual(launch().args, [])
  select('project', null)
  select('global', { ai: true, panel: true })
  assert.equal(panel().enabled, true)
  assert.equal((await catalog()).rules[0].active, true)
  const args = launch().args
  const rules = join(args[args.indexOf('--extension') + 1], 'rules')
  assert.match(fs.readFileSync(join(rules,fs.readdirSync(rules)[0]),'utf8'),/independent/)
  select('session', { path: legacy, panel: true, ai: false })
  assert.equal(panel().kind, 'memo')
  select('session', { path: dev, panel: true })
  assert.equal((await catalog()).source, 'forge')
  assert.ok(panel().file.startsWith(dev))
  select('session', { path: dir, panel: true })
  assert.equal((await catalog()).source, 'import')
  assert.equal(panel().kind, 'sidecar')
  select('session', null)
  assert.ok(panel().file.startsWith(copy.path))
  const source = join(dir,'rules','sample.md')
  assert.equal(fs.readFileSync(source,'utf8'),'independent')
  fs.writeFileSync(source,'changed')
  await assert.rejects(api.pluginInstall({path: dir}), /未覆盖/)
  assert.equal(fs.readFileSync(join(copy.path,'rules','sample.md'),'utf8'),'independent')
  assert.equal(fs.readFileSync(source,'utf8'),'changed')
  fs.rmSync(copy.path,{recursive:true})
  assert.equal(panel(), undefined, 'missing pinned source must not execute an alternative')
  select('global',null)
  assert.equal((await catalog()).source, 'forge')
  fs.rmSync(dev,{recursive:true})
  assert.equal(panel().kind,'memo')
  fs.symlinkSync(legacy,join(dir,'linked'),'junction')
  await assert.rejects(api.pluginInstall({path:dir}), /链接或特殊文件/)
  assert.deepEqual(fs.readdirSync(join(dataDir,'plugins')),[])
})
