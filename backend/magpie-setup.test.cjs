'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const setup = require('./magpie-setup.cjs')

const { join } = path
const agent = 'forge-adapter', compat = 'magpie-model-compat'
const read = file => fs.readFileSync(file, 'utf8')
const json = file => JSON.parse(read(file))
function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

function fixture(t) {
  const base = fs.mkdtempSync(join(__dirname, '.magpie-test-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const home = join(base, '用户'), root = join(base, '应用 Forge'), storage = join(base, '本机 数据')
  const config = join(home, '.config/magpie/plugins.json')
  const exe = join(home, 'AppData/Local/Programs/magpie/magpie.exe')
  for (const dir of [home, root, storage]) fs.mkdirSync(dir)
  const run = (action = 'status', discover) => setup({ root, storage, home, action }, discover)
  return { base, home, storage, config, exe, run }
}

// Detection and replacement must never execute existing plugin code.
function external(dir, name) {
  const field = name === agent ? 'agent' : 'middleware'
  const entry = name === agent ? 'forge.agent.mjs' : 'index.mjs'
  put(join(dir, 'package.json'), JSON.stringify({ name, version: '1.2.3', main: './initialize.mjs', magpie: { [field]: './' + entry } }))
  for (const file of ['initialize.mjs', entry, 'profile.mjs']) put(join(dir, file), 'throw Error("do not import")')
  return dir
}

test('检测忽略同名缩放程序，未安装 Magpie 或请求已撤销的操作时不创建文件', async t => {
  const { home, storage, config, exe, run } = fixture(t)
  put(exe, '')
  const absent = await run()
  assert.equal(absent.found, false)
  assert.equal(absent.exe, null)
  await assert.rejects(run('installAgent'), /未检测到/)
  put(join(path.dirname(exe), 'magpie.com'), '')
  assert.equal((await run('status', async () => null)).found, false)
  const initial = await run()
  assert.equal(initial.exe, exe)
  assert.equal(initial.agentDir, join(storage, 'home/.omp/agent'))
  assert.equal(initial.config, config)
  assert.equal(initial.agent.status, 'missing')
  assert.equal(initial.compat.status, 'missing')
  assert.equal(initial.agent.managed, false)
  for (const action of ['installCompat', 'installBoth']) await assert.rejects(run(action), /内置模型兼容/)
  await assert.rejects(run('constructor'), /未知/)
  assert(!fs.existsSync(join(home, '.config')))
  assert.deepEqual(fs.readdirSync(storage), [])
})

test('首次安装只登记当前独立目录，重复点击复用同一文件，Magpie 可独立加载模型和设置', async t => {
  const { storage, config, exe, run } = fixture(t)
  put(exe, '')
  put(join(path.dirname(exe), 'magpie.com'), '')
  const [first, again] = await Promise.all([run('installAgent'), run('installAgent')])
  assert(first.changed && !first.backup && !again.changed && !again.backup)
  assert.equal(first.agent.status, 'current')
  assert.equal(first.agent.managed, true)
  assert.deepEqual(again.agent, first.agent)
  assert.deepEqual((await run()).agent, first.agent)
  assert.equal(first.compat.status, 'missing')
  assert.deepEqual(json(config).plugins.map(p => p.spec), [first.agent.path])
  const parent = join(storage, 'magpie-plugins')
  assert.equal(path.dirname(path.dirname(first.agent.path)), parent)
  assert.deepEqual(fs.readdirSync(parent), [path.basename(path.dirname(first.agent.path))])
  assert.deepEqual(fs.readdirSync(path.dirname(config)), ['plugins.json'])
  const { agent: adapter, connect } = await import(pathToFileURL(first.agent.path).href)
  const dir = join(storage, 'home/.omp/agent').split(path.sep).join('/')
  assert.equal(adapter.id, 'revar_forge')
  assert.equal(adapter.dir, dir)
  assert.equal(adapter.config, dir + '/models.yml')
  assert.deepEqual(adapter.startup, { config: dir + '/config.yml', model: 'modelRoles.default' })
  assert(adapter.settings.every(s => s.file === adapter.startup.config))
  assert.deepEqual(adapter.settings.map(s => s.path), ['defaultThinkingLevel', 'advisor.enabled', 'advisor.reviewMode',
    'modelRoles.advisor', 'advisor.syncBacklog', 'advisor.continueSeverity'])
  const gateway = { url: 'http://127.0.0.1:1', v1: 'http://127.0.0.1:1/v1', key: 'fixture' }
  const models = [
    { id: 'demo/vision', native_endpoints: ['/v1/responses'], reasoning_levels: ['high', 'ultra', 'persistent'],
      modalities: { input: ['audio', 'image'] }, context_window: 8192, max_output_tokens: 16384, pricing: { prompt: '0.000002' } },
    { id: 'demo/claude-4-6', native_endpoints: ['/v1/messages'], efforts: ['medium'], images: true },
    { id: 'demo/chat', modalities: { output: ['audio'] } }
  ]
  const model = { id: 'demo/audio', audio: true }
  const patch = connect({ gateway, models, model })
  assert.equal(patch['providers.magpie.baseUrl'], gateway.v1)
  assert.equal(patch['providers.magpie.apiKey'], gateway.key)
  assert.equal(patch['providers.magpie.api'], 'openai-completions')
  assert.equal(patch['providers.magpie.compat.promptCacheSessionHeader'], 'x-session-affinity')
  const rows = patch['providers.magpie.models']
  assert.deepEqual(rows.map(r => r.id), [...models, model].map(m => m.id))
  assert.deepEqual(rows.map(r => r.input), [['text', 'image', 'audio'], ['text', 'image'], ['text'], ['text', 'audio']])
  assert.equal(rows[0].api, 'openai-responses')
  assert.deepEqual(rows[0].thinking, { mode: 'effort', efforts: ['high'] })
  assert.equal(rows[0].maxTokens, 8192)
  assert.equal(rows[0].cost.input, 2)
  assert.equal(rows[1].api, 'anthropic-messages')
  assert.equal(rows[1].baseUrl, gateway.url)
  assert.equal(rows[1].thinking.mode, 'anthropic-adaptive')
  assert.equal(connect({ gateway, models, model: models[0] })['providers.magpie.models'].length, models.length)
  assert.throws(() => connect({ gateway, models: [] }), /没有可用/)
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('失效的旧包登记可修复，保留禁用状态、顺序、选项、模型和其他插件，备份可还原', async t => {
  const { base, storage, config, run } = fixture(t)
  const old = join(base, '旧版', 'magpie-plugins', 'v1.0.0-a1B2c3', agent)
  const other = external(join(base, compat), compat)
  const dir = join(storage, 'home/.omp/agent')
  const models = join(dir, 'models.yml'), settings = join(dir, 'config.yml')
  put(models, 'providers: { local: {} }\n')
  put(settings, 'modelRoles:\n  default: local/keep\n')
  const original = { plugins: [
    { spec: 'unrelated', options: { token: 'secret-other' } },
    { spec: pathToFileURL(old).href, off: true, addedAt: '2026-01-01', options: { forgeRoot: '旧版', token: 'secret-agent' } },
    { spec: other, off: true, options: { aliases: { model: 'secret-alias' } } }
  ], account: 'secret-account' }
  const raw = '\uFEFF' + JSON.stringify(original) + '\r\n'
  put(config, raw)
  assert.equal((await run()).agent.status, 'broken')
  const next = await run('installAgent')
  assert.equal(read(next.backup), raw)
  assert.equal(next.agent.status, 'disabled')
  assert.equal(next.agent.managed, true)
  assert.equal(next.compat.status, 'disabled')
  assert(!JSON.stringify(next).includes('secret-'))
  original.plugins[1].spec = next.agent.path
  original.plugins[1].options.forgeRoot = storage
  assert.deepEqual(json(config), original)
  const after = read(config)
  assert.equal((await run('installAgent')).changed, false)
  assert.equal(read(config), after)
  assert.equal(read(models), 'providers: { local: {} }\n')
  assert.equal(read(settings), 'modelRoles:\n  default: local/keep\n')
  assert.equal(read(join(other, 'initialize.mjs')), 'throw Error("do not import")')
  assert(!fs.existsSync(old))
})

test('更新旧包和同版本改动，修复损坏及丢失的单文件，切换数据目录后重新绑定', async t => {
  const { base, home, config, run } = fixture(t)
  const old = external(join(base, agent), agent)
  put(config, JSON.stringify({ plugins: [{ spec: old, off: true }] }))
  const initial = await run('installAgent')
  assert.equal(initial.agent.status, 'disabled')
  assert.equal(read(join(old, 'forge.agent.mjs')), 'throw Error("do not import")')
  const file = initial.agent.path
  const changed = read(file) + '\nthrow Error("must not execute")\n'
  put(file, changed)
  assert.equal((await run()).agent.managed, false)
  const updated = await run('installAgent')
  assert.equal(updated.agent.managed, true)
  assert.equal(updated.agent.status, 'disabled')
  assert.notEqual(updated.agent.path, file)
  assert.equal(read(file), changed)
  assert.equal(json(updated.backup).plugins[0].spec, file)
  put(updated.agent.path, 'damaged')
  assert.equal((await run()).agent.status, 'broken')
  const fixed = await run('installAgent')
  assert.equal(fixed.agent.status, 'disabled')
  fs.rmSync(path.dirname(fixed.agent.path), { recursive: true })
  assert.equal((await run()).agent.status, 'broken')
  const repaired = await run('installAgent')
  assert.equal(repaired.agent.managed, true)
  const storage = join(base, "新的 $& '目录")
  fs.mkdirSync(storage)
  const moved = action => setup({ storage, home, action })
  assert.equal((await moved('status')).agent.managed, false)
  const rebound = await moved('installAgent')
  assert.equal(rebound.agent.status, 'disabled')
  assert.equal(rebound.agent.managed, true)
  const { agent: adapter } = await import(pathToFileURL(rebound.agent.path).href)
  assert.equal(adapter.dir, join(storage, 'home/.omp/agent').split(path.sep).join('/'))
  assert.deepEqual(json(config).plugins, [{ spec: rebound.agent.path, off: true }])
})

test('已装旧版目录和外部 file URL 均可识别，不执行代码、不改配置、目录或停用状态', async t => {
  const { base, storage, config, run } = fixture(t)
  const dir = join(storage, 'magpie-plugins', 'v1.2.3-a1b2c3')
  const first = external(join(dir, agent), agent)
  const second = external(join(base, '独立兼容目录'), compat)
  const plugins = [{ spec: first, options: { forgeRoot: storage, password: 'secret-agent' } },
    { spec: pathToFileURL(second).href, off: true }, { spec: 'unrelated', options: { token: 'secret-other' } }]
  const raw = '\uFEFF' + JSON.stringify({ plugins, account: 'secret-account' }) + '\r\n'
  put(config, raw)
  const view = await run()
  assert(view.found && view.exe === null)
  assert.equal(view.agent.status, 'current')
  assert.equal(view.agent.version, '1.2.3')
  assert.equal(view.agent.managed, false)
  assert.equal(view.agent.path, first)
  assert.equal(view.compat.status, 'disabled')
  assert.equal(view.compat.path, second)
  assert(!JSON.stringify(view).includes('secret-'))
  await assert.rejects(run('installBoth'), /Magpie/)
  assert.equal(read(config), raw)
  assert.deepEqual(fs.readdirSync(path.dirname(config)), ['plugins.json'])
  assert.deepEqual(fs.readdirSync(dir), [agent])
  for (const path of [first, second]) assert.equal(read(join(path, 'profile.mjs')), 'throw Error("do not import")')
  delete plugins[1].off
  put(config, JSON.stringify({ plugins }))
  assert.equal((await run()).compat.status, 'current')
})

test('失效登记、清单损坏或入口缺失只影响对应插件，恢复后刷新即可识别', async t => {
  const { base, storage, config, run } = fixture(t)
  const first = join(storage, 'magpie-plugins', 'v1.2.3-a1b2c3', agent)
  const second = external(join(base, compat), compat)
  const raw = JSON.stringify({ plugins: [{ spec: first }, { spec: second }] })
  put(config, raw)
  async function broken() {
    const view = await run()
    assert.equal(view.agent.status, 'broken')
    assert.equal(view.agent.path, first)
    assert.equal(view.compat.status, 'current')
    assert(!JSON.stringify(view).includes('secret'))
    assert.equal(read(config), raw)
  }
  await broken()
  assert(!fs.existsSync(first))
  put(join(first, 'package.json'), '{"secret":')
  await broken()
  external(first, agent)
  fs.unlinkSync(join(first, 'initialize.mjs'))
  await broken()
  put(join(first, 'initialize.mjs'), 'throw Error()')
  fs.unlinkSync(join(first, 'forge.agent.mjs'))
  await broken()
  put(join(first, 'forge.agent.mjs'), 'throw Error()')
  assert.equal((await run()).agent.status, 'current')
})

test('同名非 Forge 插件、重复登记和非法选项均提示冲突并保留原文', async t => {
  const { base, config, run } = fixture(t)
  const first = external(join(base, agent), agent)
  const other = external(join(base, compat), agent)
  const foreign = join(base, 'forge.agent.mjs')
  put(foreign, 'throw Error("foreign")')
  for (const [key, plugins] of [
    ['compat', [{ spec: other }]], ['compat', [{ spec: compat + '@latest' }]],
    ['agent', [{ spec: first }, { spec: first, off: true }]],
    ['agent', [{ spec: foreign }]], ['agent', [{ spec: join(base, 'missing', agent), off: 'false' }]],
    ['agent', [{ spec: first, options: 'secret-unknown' }]], ['agent', [{ spec: first, off: 'false' }]]
  ]) {
    const raw = JSON.stringify({ plugins })
    put(config, raw)
    const view = await run()
    assert.equal(view[key].status, 'conflict')
    if (key === 'agent') await assert.rejects(run('installAgent'), /重复登记/)
    assert(!JSON.stringify(view).includes('secret-'))
    assert.equal(read(config), raw)
  }
})

test('配置不合法或包含链接时拒绝读取，不泄露内容或尝试改写', async t => {
  const { base, config, run } = fixture(t)
  for (const text of ['{"token":"secret-secret",', '{"plugins":[{}]}', '{"plugins":null}']) {
    put(config, text)
    await assert.rejects(run(), e => /plugins.json/.test(e.message) && !/secret/.test(e.message))
    await assert.rejects(run('installAgent'), e => /plugins.json/.test(e.message) && !/secret/.test(e.message))
    assert.equal(read(config), text)
  }
  put(config, '{}')
  assert.equal((await run()).agent.status, 'missing')
  fs.linkSync(config, join(base, 'copy.json'))
  await assert.rejects(run(), /链接/)
  await assert.rejects(run('installAgent'), /链接/)
  assert.equal(read(config), '{}')
})

test('写入拒绝插件目录链接、模型硬链接，配置过大时清理本次新目录', async t => {
  const { base, storage, config, run } = fixture(t)
  put(config, '{}')
  const outside = join(base, '其他文件')
  fs.mkdirSync(outside)
  const parent = join(storage, 'magpie-plugins')
  fs.symlinkSync(outside, parent, 'junction')
  await assert.rejects(run('installAgent'), /链接/)
  assert.deepEqual(fs.readdirSync(outside), [])
  fs.unlinkSync(parent)
  const file = join(storage, 'home/.omp/agent/models.yml')
  put(file, 'providers: {}\n')
  fs.linkSync(file, join(outside, 'copy.yml'))
  await assert.rejects(run('installAgent'), /models.yml/)
  assert.equal(read(config), '{}')
  fs.unlinkSync(join(outside, 'copy.yml'))
  const raw = JSON.stringify({ extra: 'x'.repeat(4 * 1024 * 1024 - 32) })
  put(config, raw)
  await assert.rejects(run('installAgent'), /超过/)
  assert.equal(read(config), raw)
  assert.deepEqual(fs.readdirSync(parent), [])
  assert.deepEqual(fs.readdirSync(path.dirname(config)), ['plugins.json'])
})
