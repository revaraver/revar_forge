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

// Inert entries exercise metadata detection without shipping any plugin implementation.
function external(dir, name) {
  const field = name === agent ? 'agent' : 'middleware'
  const entry = name === agent ? 'forge.agent.mjs' : 'index.mjs'
  put(join(dir, 'package.json'), JSON.stringify({ name, version: '1.2.3', main: './initialize.mjs', magpie: { [field]: './' + entry } }))
  for (const file of ['initialize.mjs', entry, 'profile.mjs']) put(join(dir, file), 'throw Error("do not import")')
  return dir
}

test('无内置插件也能检测桌面版，忽略同名缩放程序，旧版安装调用不会创建文件', async t => {
  const { home, storage, config, exe, run } = fixture(t)
  put(exe, '')
  const absent = await run()
  assert.equal(absent.found, false)
  assert.equal(absent.exe, null)
  put(join(path.dirname(exe), 'magpie.com'), '')
  assert.equal((await run('status', async () => null)).found, false)
  const initial = await run()
  assert.equal(initial.exe, exe)
  assert.equal(initial.agentDir, join(storage, 'home/.omp/agent'))
  assert.equal(initial.config, config)
  assert.equal(initial.agent.status, 'missing')
  assert.equal(initial.compat.status, 'missing')
  for (const action of ['installAgent', 'installCompat', 'installBoth']) await assert.rejects(run(action), /在 Magpie 中安装或管理插件/)
  await assert.rejects(run('constructor'), /未知/)
  assert(!fs.existsSync(join(home, '.config')))
  assert.deepEqual(fs.readdirSync(storage), [])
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
  for (const [key, plugins] of [
    ['compat', [{ spec: other }]], ['compat', [{ spec: compat + '@latest' }]],
    ['agent', [{ spec: first }, { spec: first, off: true }]],
    ['agent', [{ spec: first, options: 'secret-unknown' }]], ['agent', [{ spec: first, off: 'false' }]]
  ]) {
    const raw = JSON.stringify({ plugins })
    put(config, raw)
    const view = await run()
    assert.equal(view[key].status, 'conflict')
    assert(!JSON.stringify(view).includes('secret-'))
    assert.equal(read(config), raw)
  }
})

test('配置不合法或包含链接时拒绝读取，不泄露内容或尝试改写', async t => {
  const { base, config, run } = fixture(t)
  for (const text of ['{"token":"secret-secret",', '{"plugins":[{}]}', '{"plugins":null}']) {
    put(config, text)
    await assert.rejects(run(), e => /plugins.json/.test(e.message) && !/secret/.test(e.message))
    assert.equal(read(config), text)
  }
  put(config, '{}')
  assert.equal((await run()).agent.status, 'missing')
  fs.linkSync(config, join(base, 'copy.json'))
  await assert.rejects(run(), /链接/)
  assert.equal(read(config), '{}')
})
