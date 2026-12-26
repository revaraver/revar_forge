'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { join } = path
const { installCopy, uninstallCopy } = require('./plugin-install.cjs')

const id = 'sample-plugin'
const manifest = dir => join(dir, 'plugin.json')
function plugin(dir, title = 'Sample') {
  fs.mkdirSync(join(dir, 'rules'), { recursive: true })
  fs.writeFileSync(manifest(dir), JSON.stringify({ name: 'sample', displayName: title }))
  fs.writeFileSync(join(dir, 'rules', 'sample.md'), title)
  return dir
}
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'forge-uninstall-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const dataDir = join(root, 'data'), installed = join(dataDir, 'plugins')
  const source = plugin(join(root, 'downloads', id), 'Original')
  return { root, source, dataDir, installed, target: join(installed, id) }
}

function sandbox(t, root) {
  const before = process.env.FORGE_PRIVATE_ROOT
  process.env.FORGE_PRIVATE_ROOT = root
  t.after(() => {
    if (before === undefined) delete process.env.FORGE_PRIVATE_ROOT
    else process.env.FORGE_PRIVATE_ROOT = before
  })
  // Resolve the project package root relative to a disposable Forge backend.
  const project = join(root, 'forge'), backend = join(project, 'backend')
  fs.mkdirSync(backend, { recursive: true })
  const files = ['plugin-install.cjs', 'plugin-catalog.cjs', 'scopes.cjs', 'scope-store.mjs', 'effort.mjs']
  if (fs.existsSync(join(__dirname, 'plugin-paths.cjs'))) files.push('plugin-paths.cjs')
  for (const file of files) fs.copyFileSync(join(__dirname, file), join(backend, file))
  const api = require(join(backend, 'plugin-install.cjs'))
  const { discover } = require(join(backend, 'plugin-catalog.cjs'))
  return { project, api, discover, scopes: require(join(backend, 'scopes.cjs')) }
}

test('uninstall removes only the copy and keeps a missing source pinned across discovery', async t => {
  const { root, source, dataDir, installed } = fixture(t)
  const { project, api, discover, scopes: open } = sandbox(t, root)
  const bundled = plugin(join(project, 'plugins', id), 'Project')
  const external = plugin(join(root, 'external', id), 'Reference')
  const data = plugin(join(dataDir, 'plugin-data', id), 'User data')
  const sibling = plugin(join(installed, 'other'))
  const copy = await api.installCopy(source, dataDir)
  const state = dir => ({ plugins: { [id]: { path: dir, ai: true, panel: true } } })
  const settings = join(dataDir, 'scopes.json')
  const text = JSON.stringify({ global: state(copy.path), projects: {}, sessions: { 'sid:other': state(external) }, templates: [] })
  fs.writeFileSync(settings, text)
  const scopes = open({ dataDir })
  const selected = (options = {}) => {
    const config = options.config || scopes.scopeGet(options).config
    return discover({ dataDir, ...options, config }).find(p => p.id === id)
  }
  assert.equal(selected().source, 'installed')
  assert.equal(selected().panel, true)
  assert.equal(selected({ id: 'other' }).path, external)
  await assert.rejects(api.uninstallCopy(bundled, project), /安装目录/)
  for (const dir of [source, external, bundled, data]) await assert.rejects(api.uninstallCopy(dir, dataDir), /安装目录/)
  assert.deepEqual(await api.uninstallCopy(copy.path, dataDir), copy)
  assert.deepEqual(fs.readdirSync(installed), ['other'])
  for (const dir of [source, external, bundled, data, sibling]) assert.ok(fs.existsSync(manifest(dir)))
  assert.equal(fs.readFileSync(settings, 'utf8'), text)
  const missing = selected()
  assert.equal(missing.path, copy.path)
  assert.equal(missing.invalid, true)
  assert.equal(missing.panel, false)
  assert.equal(missing.ai, false)
  assert.ok(missing.alternatives.some(item => item.path === bundled))
  assert.equal(selected({ id: 'other' }).path, external)
  const fallback = selected({ config: { plugins: { [id]: { ai: true, panel: true } } } })
  assert.equal(fallback.path, bundled)
  assert.equal(fallback.panel, false)
  assert.equal(fallback.ai, false)
  await assert.rejects(api.uninstallCopy(copy.path, dataDir), { code: 'ENOENT' })
})

test('整个数据目录移动后，安装路径和授权随副本移动，同名外部引用仍保持独立', async t => {
  const { root, source, dataDir, target } = fixture(t)
  const { api, discover, scopes } = sandbox(t, root)
  await api.installCopy(source, dataDir)
  const external = plugin(join(root, 'other', 'data', 'plugins', id), 'Reference')
  const pin = (dir, flags) => ({ plugins: { [id]: { path: dir, ...flags } } })
  const original = pin(target, { ai: true, panel: true })
  const file = dir => join(dir, 'scopes.json')
  const text = JSON.stringify({ global: { ...original, pluginDirs: { work: target } }, projects: {},
    sessions: { 'sid:external': pin(external), 'sid:legacy': pin(target.replaceAll('\\', '/')) }, templates: [] })
  fs.writeFileSync(file(dataDir), text)
  const open = dataDir => scopes({ dataDir, broadcast() {} })
  const before = open(dataDir)
  assert.equal(before.scopeGet().global.plugins[id].path, target)
  assert.equal(fs.readFileSync(file(dataDir), 'utf8'), text)
  const template = before.scopeTemplateSave({ name: '副本', config: original, cwd: target })
  assert.equal(template.config.plugins[id].path, target)
  const { projectId } = before.projectEdit({ action: 'create', name: '项目', cwd: target })
  before.scopeUpdate({ scope: 'project', projectId, patch: pin(target, { ai: false }) })
  before.projectEdit({ action: 'assign', projectId, id: 'chat', patch: pin(target, { ai: true }) })
  await scopes.forkScope(dataDir, 'chat', 'fork', async projectId => ({ projectId }))
  const saved = JSON.parse(fs.readFileSync(file(dataDir)))
  for (const config of [saved.global, saved.projects[`project:${projectId}`], saved.sessions['sid:chat'],
    saved.sessions['sid:fork'], saved.sessions['sid:legacy'], saved.templates[0].config]) assert.equal(config.plugins[id].path, `plugins/${id}`)
  assert.equal(saved.sessions['sid:external'].plugins[id].path, external)
  assert.equal(saved.global.pluginDirs.work, target)
  assert.equal(saved.tree[projectId].cwd, target)
  assert.equal(saved.templates[0].cwd, target)

  const moved = join(root, '迁移后的数据'), copy = join(moved, 'plugins', id)
  fs.renameSync(dataDir, moved)
  const after = open(moved), session = { id: 'fork' }
  const current = after.scopeGet(session)
  for (const config of [current.global, current.project, current.session, current.templates[0].config,
    scopes.resolve({ dataDir: moved, ...session }), after.scopePreview({ ...session, scope: 'session', patch: null }).after]) {
    assert.equal(config.plugins[id].path, copy)
  }
  const select = target => discover({ dataDir: moved, ...target }).find(p => p.id === id)
  assert.equal(select(session).path, copy)
  assert.equal(select(session).ai, true)
  assert.equal(select(session).panel, true)
  assert.equal(select({ projectId }).ai, false)
  const reference = select({ id: 'external' })
  assert.equal(reference.path, external)
  assert.equal(reference.ai, false)
  assert.equal(reference.panel, false)
  await after.pluginUninstall({ path: copy })
  const revoked = after.scopeGet(session)
  assert.deepEqual(revoked.session.plugins[id], { path: copy, ai: false, panel: false })
  assert.deepEqual(revoked.templates[0].config.plugins[id], revoked.session.plugins[id])
  assert.equal(JSON.parse(fs.readFileSync(file(moved))).global.plugins[id].path, `plugins/${id}`)
  assert.ok(fs.existsSync(manifest(external)))
})

test('仅磁盘接受同名安装相对路径，拒绝越界、别名和链接重定向', t => {
  const { dataDir, source, installed, target } = fixture(t)
  const api = require('./scopes.cjs')({ dataDir, broadcast() {} })
  const pin = (key, dir) => ({ plugins: { [key]: { path: dir, ai: true } } })
  const file = join(dataDir, 'scopes.json')
  fs.mkdirSync(installed, { recursive: true })
  assert.throws(() => api.scopeUpdate({ scope: 'global', patch: pin(id, `plugins/${id}`) }), /配置值无效/)
  for (const [key, dir] of [[id, 'plugins/other'], [id, `../plugins/${id}`], [id, `plugins/other/../${id}`],
    ['../outside', 'plugins/../outside'], ['..\\outside', 'plugins/..\\outside'], ['..', 'plugins/..']]) {
    const text = JSON.stringify({ global: pin(key, dir), projects: {}, sessions: {}, templates: [] })
    fs.writeFileSync(file, text)
    assert.throws(() => api.scopeGet(), /插件(?:路径|标识)/)
    assert.equal(fs.readFileSync(file, 'utf8'), text)
  }
  fs.unlinkSync(file)
  const save = () => api.scopeUpdate({ scope: 'global', patch: pin(id, target) })
  assert.equal(save().global.plugins[id].path, target)
  const { discover } = require('./plugin-catalog.cjs')
  const check = () => {
    assert.equal(api.scopeGet().global.plugins[id].path, target)
    const entries = discover({ dataDir, scope:'global' })
    assert(!entries.some(entry => entry.id === id))
    assert(entries.some(entry => entry.nativeMemo))
  }
  fs.symlinkSync(source, target, 'junction')
  check()
  fs.unlinkSync(target)
  fs.rmdirSync(installed)
  fs.symlinkSync(path.dirname(source), installed, 'junction')
  check()
})

test('uninstall rejects non-direct paths, staging directories and non-plugins', async t => {
  const { dataDir, installed, target } = fixture(t)
  plugin(target)
  const nested = plugin(join(target, 'nested'))
  const hidden = plugin(join(installed, '.install-test'))
  const adjacent = plugin(join(installed + '-old', id))
  const invalid = join(installed, 'invalid')
  fs.mkdirSync(invalid)
  for (const dir of [undefined, null, '', id, dataDir, installed, nested, hidden, adjacent,
    `${target}${path.sep}..${path.sep}${id}`, `${target}\0`, manifest(target), invalid]) {
    await assert.rejects(uninstallCopy(dir, dataDir))
  }
  for (const value of [undefined, '', 'relative']) await assert.rejects(uninstallCopy(target, value))
  fs.writeFileSync(manifest(invalid), '{}')
  await assert.rejects(uninstallCopy(invalid, dataDir), /plugin.json/)
  for (const dir of [target, nested, hidden, adjacent, invalid]) assert.ok(fs.existsSync(manifest(dir)))
})

test('uninstall refuses junctions at the data directory, installation root, copy and inside it', async t => {
  const { root, source, dataDir, installed, target } = fixture(t)
  const outside = join(root, 'outside'), original = plugin(join(outside, 'plugins', id))
  fs.symlinkSync(outside, dataDir, 'junction')
  await assert.rejects(uninstallCopy(target, dataDir), /链接/)
  fs.unlinkSync(dataDir)
  fs.mkdirSync(dataDir)
  fs.symlinkSync(join(outside, 'plugins'), installed, 'junction')
  await assert.rejects(uninstallCopy(target, dataDir), /链接/)
  fs.unlinkSync(installed)
  fs.mkdirSync(installed)
  fs.symlinkSync(source, target, 'junction')
  await assert.rejects(uninstallCopy(target, dataDir), /链接/)
  fs.unlinkSync(target)
  await installCopy(source, dataDir)
  const link = join(target, 'rules', 'linked')
  fs.symlinkSync(outside, link, 'junction')
  await assert.rejects(uninstallCopy(target, dataDir), /链接/)
  assert.ok(fs.lstatSync(link).isSymbolicLink())
  for (const dir of [target, original, source]) assert.ok(fs.existsSync(manifest(dir)))
})

test('运行中的会话仍使用安装副本时拒绝卸载，释放后撤销各层授权', async t => {
  const { source, dataDir, target } = fixture(t)
  await installCopy(source, dataDir)
  let running = true
  const api = require('./scopes.cjs')({dataDir, broadcast(){}, pluginInUse:dir=>running && dir===target})
  const projectId = api.projectEdit({action:'create',name:'示例'}).projectId
  const session = {id:'active', projectId}
  const settings = {path:target,ai:true,panel:true}
  for (const scope of ['global','project','session']) api.scopeUpdate({...session,scope,patch:{plugins:{[id]:settings}}})
  await assert.rejects(api.pluginUninstall({path:target}), /会话进程/)
  assert.ok(fs.existsSync(manifest(target)))
  assert.deepEqual(api.scopeGet(session).session.plugins[id],settings)
  running = false
  await api.pluginUninstall({path:target})
  const layers = api.scopeGet(session)
  for (const scope of ['global','project','session']) assert.deepEqual(layers[scope].plugins[id],{path:target,ai:false,panel:false})
  assert.ok(fs.existsSync(manifest(source)))
})

test('uninstall rejects a linked manifest before deleting any files', async t => {
  const { source, dataDir, target } = fixture(t)
  await installCopy(source, dataDir)
  fs.unlinkSync(manifest(target))
  fs.linkSync(manifest(source), manifest(target))
  await assert.rejects(uninstallCopy(target, dataDir), /链接/)
  assert.equal(fs.statSync(manifest(source)).nlink, 2)
  assert.equal(fs.readFileSync(join(target, 'rules', 'sample.md'), 'utf8'), 'Original')
})

test('uninstall stops if the copy changes during validation', async t => {
  const { root, source, dataDir, target } = fixture(t)
  await installCopy(source, dataDir)
  const original = join(root, 'original')
  const list = fs.promises.readdir
  t.mock.method(fs.promises, 'readdir', async dir => {
    const names = await list(dir)
    fs.renameSync(target, original)
    plugin(target, 'Replacement')
    return names
  }, { times: 1 })
  await assert.rejects(uninstallCopy(target, dataDir), /已变化/)
  assert.equal(fs.readFileSync(join(target, 'rules', 'sample.md'), 'utf8'), 'Replacement')
  assert.equal(fs.readFileSync(join(original, 'rules', 'sample.md'), 'utf8'), 'Original')
})

test('cleanup never removes a new copy published under the same ID', async t => {
  const { source, dataDir, target, installed } = fixture(t)
  const copy = await installCopy(source, dataDir)
  const remove = fs.promises.rm
  t.mock.method(fs.promises, 'rm', async (dir, options) => {
    assert.equal(fs.existsSync(target), false)
    plugin(target, 'Replacement')
    return remove(dir, options)
  }, { times: 1 })
  assert.deepEqual(await uninstallCopy(target, dataDir), copy)
  assert.deepEqual(fs.readdirSync(installed), [id])
  assert.equal(fs.readFileSync(join(target, 'rules', 'sample.md'), 'utf8'), 'Replacement')
})
