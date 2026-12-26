'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { adapter } = require('../tools/engine/adapter.cjs')
const { stage } = require('../tools/engine/magpie-plugins.cjs')
const setup = require('./magpie-setup.cjs')

const { join } = path
const source = join(__dirname, '../plugins/magpie-plugins/plugins')
const agent = 'forge-adapter', compat = 'magpie-model-compat'
const read = file => fs.readFileSync(file, 'utf8')
const json = file => JSON.parse(read(file))
const profile = dir => JSON.parse(read(join(dir, 'profile.mjs')).slice('export default '.length))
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
  const agentDir = join(storage, 'home/.omp/agent')
  fs.mkdirSync(home)
  put(join(agentDir, 'models.yml'), 'providers: {}\n')
  put(join(agentDir, 'config.yml'), 'modelRoles:\n  default: magpie/fixture/keep\n')
  put(join(storage, 'data/desktop-options.json'), '{}')
  const bundle = join(root, 'resources/magpie')
  stage(root)
  const run = (action, discover) => setup({ root, storage, home, action }, discover)
  return { base, home, storage, agentDir, config, exe, bundle, run }
}

test('查询不创建配置，忽略同名缩放程序，桌面版未启动也可首次安装，重复操作保持原文件', async t => {
  const { home, storage, agentDir, config, exe, bundle, run } = fixture(t)
  put(exe, '')
  const absent = await run('status')
  assert.equal(absent.found, false)
  assert.equal(absent.exe, null)
  await assert.rejects(run('installBoth'), /未检测到/)
  await assert.rejects(run('constructor'), /未知/)
  assert(!fs.existsSync(join(home, '.config')))
  assert(!fs.existsSync(join(storage, 'magpie-plugins')))
  put(join(path.dirname(exe), 'magpie.com'), '')
  assert.equal((await run('status', async () => null)).found, false)
  const initial = await run('status')
  assert.equal(initial.exe, exe)
  assert.equal(initial.agentDir, agentDir)
  assert.equal(initial.config, config)
  assert.equal(initial.agent.status, 'missing')
  assert.equal(initial.compat.status, 'missing')
  assert(!fs.existsSync(config))
  const aliases = { 'fixture/test': 'gpt-6.3' }
  put(join(storage, 'magpie-model-compat.json'), JSON.stringify({ aliases }))
  put(join(bundle, agent, 'foreign.mjs'), 'throw Error()')
  const [first, second] = await Promise.all([run('installBoth'), run('installBoth')])
  assert(first.changed && !first.backup && !second.changed && !second.backup)
  assert.match(first.message, /重新加载/)
  const { plugins } = json(config)
  assert.deepEqual(plugins.map(p => p.spec), [first.agent.path, first.compat.path])
  for (const { spec, options } of plugins) {
    assert.equal(options.forgeRoot, storage)
    assert.equal(path.dirname(path.dirname(spec)), join(storage, 'magpie-plugins'))
    assert(!fs.existsSync(join(spec, 'foreign.mjs')))
    assert.equal(read(join(spec, 'initialize.mjs')), read(join(bundle, path.basename(spec), 'initialize.mjs')))
  }
  assert.deepEqual(profile(first.agent.path), { option: storage, dir: agentDir.split(path.sep).join('/') })
  assert.deepEqual(profile(first.compat.path), { option: storage, aliases })
  assert.equal(second.agent.status, 'current')
  assert.equal(second.compat.status, 'current')
  assert.deepEqual(fs.readdirSync(path.dirname(config)), ['plugins.json'])
})

test('旧单文件和开发版目录原位迁移，保留插件顺序、选项、账号、侧栏和模型，不返回敏感字段', async t => {
  const { base, storage, agentDir, config, run } = fixture(t)
  const old = join(base, '开发版', 'forge.agent.mjs')
  put(old, adapter(join(base, '旧数据')) + '\nthrow Error("不能导入旧脚本")')
  const other = { spec: 'another-plugin', options: { key: 'secret-other' }, off: true }
  const legacy = { spec: old, addedAt: '2026-01-01', options: { password: 'secret-agent' } }
  const middleware = { spec: join(source, compat), options: { aliases: { 'x/y': 'secret-alias' }, forgeRoot: '旧路径' }, off: true }
  const original = { plugins: [other, legacy, middleware], left: [{ package: 'account', off: true }], account: 'secret-account' }
  const raw = '\uFEFF' + JSON.stringify(original) + '\r\n'
  put(config, raw)
  const initial = await run('status')
  assert(initial.found && initial.exe === null)
  assert.equal(initial.agent.status, 'legacy')
  assert.equal(initial.compat.status, 'disabled')
  assert(!JSON.stringify(initial).includes('secret-'))
  const one = await run('installAgent')
  assert.equal(read(one.backup), raw)
  assert.equal(one.compat.status, 'disabled')
  const expected = structuredClone(original)
  expected.plugins[1].spec = one.agent.path
  expected.plugins[1].options.forgeRoot = storage
  assert.deepEqual(json(config), expected)
  const before = read(config)
  const both = await run('installBoth')
  assert.equal(read(both.backup), before)
  assert(!JSON.stringify(both).includes('secret-'))
  assert.equal(both.agent.path, one.agent.path)
  delete expected.plugins[2].off
  expected.plugins[2].spec = both.compat.path
  expected.plugins[2].options.forgeRoot = storage
  assert.deepEqual(json(config), expected)
  assert.equal(read(join(agentDir, 'config.yml')), 'modelRoles:\n  default: magpie/fixture/keep\n')
  assert.equal(read(join(agentDir, 'models.yml')), 'providers: {}\n')
  assert.match(read(old), /不能导入旧脚本/)
})

test('便携目录可用 file URL，重新启用无需复制，更新同版本内容可回退，缺失目录可重装', async t => {
  const { bundle, config, run } = fixture(t)
  put(config, JSON.stringify({ plugins: [{ spec: pathToFileURL(join(bundle, agent)).href }] }))
  assert.equal((await run('status')).agent.status, 'legacy')
  const initial = await run('installAgent')
  const data = json(config)
  data.plugins[0].off = true
  put(config, JSON.stringify(data))
  assert.equal((await run('status')).agent.status, 'disabled')
  const enabled = await run('installAgent')
  assert.equal(enabled.agent.path, initial.agent.path)
  assert(!json(config).plugins[0].off)
  const entry = join(bundle, agent, 'forge.agent.mjs')
  const text = read(entry)
  put(entry, text + '\n// refreshed\n')
  assert.equal((await run('status')).agent.status, 'outdated')
  const updated = await run('installAgent')
  assert.notEqual(updated.agent.path, enabled.agent.path)
  assert.equal(read(join(enabled.agent.path, 'forge.agent.mjs')), text)
  assert.equal(read(join(updated.agent.path, 'forge.agent.mjs')), read(entry))
  assert.equal(json(updated.backup).plugins[0].spec, enabled.agent.path)
  const manifest = join(bundle, agent, 'package.json')
  put(manifest, JSON.stringify({ ...json(manifest), version: '99.0.0' }))
  assert.equal((await run('status')).agent.status, 'outdated')
  const upgraded = await run('installAgent')
  assert.equal(upgraded.agent.version, '99.0.0')
  fs.rmSync(upgraded.agent.path, { recursive: true })
  assert.equal((await run('status')).agent.status, 'outdated')
  assert.equal((await run('installAgent')).agent.status, 'current')
})

test('同名非 Forge 插件、重复登记和不明选项均不能替换，一键安装冲突时不部分提交', async t => {
  const { base, bundle, storage, config, run } = fixture(t)
  const fake = join(base, 'forge.agent.mjs')
  put(fake, "export const agent = {id:'other'}")
  const other = join(base, compat)
  put(join(other, 'package.json'), read(join(bundle, compat, 'package.json')))
  put(join(other, 'index.mjs'), 'export function onProvider() {}')
  for (const [key, plugins] of [
    ['agent', [{ spec: fake }]], ['compat', [{ spec: other }]],
    ['agent', [{ spec: join(bundle, agent) }, { spec: join(bundle, agent), off: true }]],
    ['compat', [{ spec: join(bundle, compat), options: 'secret-unknown' }]]
  ]) {
    const raw = JSON.stringify({ plugins })
    put(config, raw)
    assert.equal((await run('status'))[key].status, 'conflict')
    await assert.rejects(run('installBoth'), /同名或重复/)
    assert.equal(read(config), raw)
    assert(!fs.existsSync(join(storage, 'magpie-plugins')))
  }
  assert.equal((await run('installAgent')).compat.status, 'conflict')
  assert.equal(json(config).plugins[0].options, 'secret-unknown')
})

test('拒绝配置损坏、模板残缺、错误别名和链接目标，不泄露异常中的原文', async t => {
  const { base, bundle, storage, config, agentDir, run } = fixture(t)
  for (const text of ['{"token":"secret-secret",', '{"plugins":[{}]}', '{"plugins":null}']) {
    put(config, text)
    await assert.rejects(run('installBoth'), e => /plugins.json/.test(e.message) && !/secret/.test(e.message))
    assert.equal(read(config), text)
  }
  put(config, '{}')
  const alias = join(storage, 'magpie-model-compat.json')
  put(alias, '{"aliases":{"broken":"secret"}}')
  await assert.rejects(run('installBoth'), /aliases/)
  fs.unlinkSync(alias)
  const outside = join(base, 'outside')
  fs.mkdirSync(outside)
  const dir = join(storage, 'magpie-plugins')
  fs.symlinkSync(outside, dir, 'junction')
  await assert.rejects(run('installBoth'), /链接/)
  assert.deepEqual(fs.readdirSync(outside), [])
  fs.unlinkSync(dir)
  fs.linkSync(join(agentDir, 'models.yml'), join(outside, 'external.yml'))
  await assert.rejects(run('installAgent'), /models.yml/)
  fs.unlinkSync(join(outside, 'external.yml'))
  fs.linkSync(config, join(outside, 'copy.json'))
  await assert.rejects(run('installBoth'), /链接/)
  fs.unlinkSync(join(outside, 'copy.json'))
  fs.unlinkSync(join(bundle, compat, 'initialize.mjs'))
  await assert.rejects(run('installBoth'), /不完整/)
  assert.equal(read(config), '{}')
  assert(!fs.existsSync(dir))
})

test('已安装兼容插件的别名损坏时仍能独立安装适配器', async t => {
  const { config, storage, run } = fixture(t)
  put(config, '{}')
  const initial = await run('installCompat')
  const file = join(storage, 'magpie-model-compat.json')
  put(file, '{"aliases":42}')
  const next = await run('installAgent')
  assert.equal(next.agent.status, 'current')
  assert.equal(next.compat.status, 'outdated')
  assert.equal(next.compat.path, initial.compat.path)
  await assert.rejects(run('installCompat'), /aliases/)
  fs.unlinkSync(file)
  assert.equal((await run('status')).compat.status, 'current')
})

test('提交失败清理本次新目录，保留原配置和旧包，修复后可重试', async t => {
  const { config, storage, run } = fixture(t)
  put(config, '{}')
  const first = await run('installAgent')
  const old = read(join(first.agent.path, 'profile.mjs'))
  const dir = join(storage, 'magpie-plugins')
  const before = fs.readdirSync(dir)
  const data = json(config)
  const raw = JSON.stringify({ ...data, extra: 'x'.repeat(4 * 1024 * 1024 - JSON.stringify(data).length - 30) })
  put(config, raw)
  await assert.rejects(run('installBoth'), /超过/)
  assert.equal(read(config), raw)
  assert.equal(read(join(first.agent.path, 'profile.mjs')), old)
  assert.deepEqual(fs.readdirSync(dir), before)
  put(config, JSON.stringify(data))
  assert.equal((await run('installBoth')).compat.status, 'current')
})
