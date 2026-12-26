'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { join } = path
const repositories = require('./plugin-repositories.cjs')
const plugins = require('./plugins.cjs')

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'forge-repos-')))
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }))
  const storage = join(home, 'private'), dataDir = join(storage, 'data')
  t.mock.property(process, 'env', { ...process.env, FORGE_PRIVATE_ROOT: storage })
  fs.mkdirSync(dataDir, { recursive: true })
  const file = join(dataDir, 'plugin-repositories.json')
  return { home, dataDir, file, saved: () => JSON.parse(fs.readFileSync(file, 'utf8')).repositories }
}

function manifest(root, id, data = { name: id }) {
  const folder = join(root, id)
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(join(folder, 'plugin.json'), JSON.stringify(data))
  return folder
}

test('离线发现只读两层清单，导入安装独立副本，移除仓库保留原件和安装', async t => {
  const { home, dataDir, saved } = fixture(t)
  const root = join(home, '插件 仓库')
  const dir = manifest(join(root, 'plugins'), 'sample', { name: 'internal', displayName: '示例', version: '1.2.0' })
  manifest(root, 'direct')
  manifest(root, 'missing-name', { name: ' ' })
  manifest(root, '.hidden')
  manifest(join(root, 'other'), 'too-deep')
  fs.mkdirSync(join(root, 'invalid'))
  fs.writeFileSync(join(root, 'invalid', 'plugin.json'), '{')
  const external = manifest(home, 'linked')
  fs.symlinkSync(external, join(root, 'plugins', 'link'), 'junction')
  const marker = join(home, 'ran')
  fs.writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { postinstall: 'node run.cjs' } }))
  fs.writeFileSync(join(dir, 'run.cjs'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`)
  const { pluginRepositories: run, pluginImport, pluginInstall } = plugins({ dataDir })
  const result = await run({ action: 'add', source: root })
  const source = '../../插件 仓库'
  assert.deepEqual(saved(), [source])
  const [repo] = result.repositories
  assert.equal(repo.root, root)
  assert.deepEqual(repo.plugins.map(entry => entry.id).sort(), ['direct', 'sample'])
  const sample = repo.plugins.find(entry => entry.id === 'sample')
  assert.deepEqual(sample, { id: 'sample', title: '示例', path: dir, version: '1.2.0' })
  assert.deepEqual(await run({ action: 'add', source }), result)
  assert.equal(pluginImport({ path: sample.path }).exists, false)
  const installed = await pluginInstall({ path: sample.path })
  manifest(join(root, 'plugins'), 'sample', { name: '新版' })
  assert.equal((await run({ action: 'refresh', source })).repositories[0].plugins.find(p => p.id === 'sample').title, '新版')
  assert.deepEqual(await run({ action: 'remove', source }), { repositories: [] })
  assert.deepEqual(saved(), [])
  assert.equal(JSON.parse(fs.readFileSync(join(installed.path, 'plugin.json'))).displayName, '示例')
  assert.equal(JSON.parse(fs.readFileSync(join(dir, 'plugin.json'))).name, '新版')
  assert.equal(fs.existsSync(marker), false)
})

test('拒绝地址中的凭据与非 GitHub 协议，异常消息不包含输入或配置正文', async t => {
  const { file, dataDir } = fixture(t)
  const run = repositories(dataDir)
  for (const source of ['https://user:secret@github.com/test/one', 'https://github.com/test/one?token=secret',
    'https://github.com/test/one#secret', 'https://github.com/test/ghp_secret', 'https://github.com/test/..',
    'https://github.com/test/one/tree/main', 'git@github.com:test/one', 'https://github.com.invalid/test/one',
    'http://github.com/test/one', 'file:///home/secret', '//server/secret', '\\\\server\\secret', '']) {
    await assert.rejects(run({ action: 'add', source }), error => /GitHub/i.test(error.message) && !error.message.includes('secret'))
  }
  assert.equal(fs.existsSync(file), false)
  fs.writeFileSync(file, '{"repositories":["https://secret@github.com/org/repo"]}')
  await assert.rejects(run({ action: 'list' }), error => !error.message.includes('secret'))
  fs.writeFileSync(file, 'secret')
  await assert.rejects(run({ action: 'add', source: '../local' }), /不是有效的 JSON/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'secret')
})

test('手动种入的数据目录配置优先，整个目录搬迁后仍可离线发现', async t => {
  const { home, dataDir, file } = fixture(t)
  fs.writeFileSync(join(home, 'forge.local.json'), '{')
  fs.writeFileSync(file, JSON.stringify({ repositories: ['../repo', '../missing'] }))
  manifest(join(dataDir, '..', 'repo', 'plugins'), 'moved')
  const moved = join(home, 'relocated')
  fs.renameSync(path.dirname(dataDir), moved)
  const run = repositories(join(moved, 'data'))
  const [repo, missing] = (await run({ action: 'list' })).repositories
  assert.equal(repo.plugins[0].path, join(moved, 'repo', 'plugins', 'moved'))
  assert.match(missing.error, /读取/)
  await assert.rejects(run({ action: 'refresh', source: '../unknown' }), /未添加/)
  assert.deepEqual((await run({ action: 'remove', source: '../missing' })).repositories, [repo])
})

test('本机初值相对配置目录解析，删除后不会复活，分享包不包含仓库信息', async t => {
  const { home, dataDir, saved } = fixture(t)
  const seed = join(home, 'forge.local.json')
  const source = 'https://github.com/private-org/private-plugins'
  const initial = JSON.stringify({ pluginRepositories: ['local-plugins', `${source}.git`] })
  fs.writeFileSync(seed, initial)
  manifest(join(home, 'local-plugins', 'plugins'), 'first')
  const run = repositories(dataDir)
  const view = await run({ action: 'list' })
  assert.deepEqual(view.repositories.map(repo => repo.source), ['../../local-plugins', source])
  assert.equal(view.repositories[0].plugins[0].id, 'first')
  assert.match(view.repositories[1].error, /刷新/)
  await run({ action: 'remove', source: '../../local-plugins' })
  assert.deepEqual(saved(), [source])
  const agent = join(home, 'agent')
  fs.mkdirSync(agent)
  fs.writeFileSync(join(agent, 'APPEND_SYSTEM.md'), '可分享文本')
  const share = request => require('./profile-share.cjs')({ dataDir, agent, request })
  const preview = await share({ action: 'previewExport' })
  const bundle = await share({ action: 'export', token: preview.token, sections: preview.items.map(item => item.id) })
  assert.match(bundle.text, /可分享文本/)
  assert.doesNotMatch(bundle.text, /private-org|private-plugins|plugin-repositories/)
  await run({ action: 'remove', source })
  assert.deepEqual(saved(), [])
  assert.deepEqual(await repositories(dataDir)({ action: 'list' }), { repositories: [] })
  assert.equal(fs.readFileSync(seed, 'utf8'), initial)
})

test('离线快照仅在新增和刷新时拉取，刷新失败保留缓存，移除不删除快照', async t => {
  const { home, dataDir, saved } = fixture(t)
  const source = 'https://github.com/org/private'
  const upstream = join(home, 'offline-upstream')
  manifest(upstream, 'sample', { name: '旧版' })
  const run = repositories(dataDir, (url, target) => fs.promises.cp(upstream, target, { recursive: true }))
  const before = await run({ action: 'add', source: 'https://GitHub.com/Org/Private.git/' })
  assert.deepEqual(saved(), [source])
  const [{ root, plugins }] = before.repositories
  assert.equal(plugins[0].title, '旧版')
  manifest(upstream, 'sample', { name: '新版' })
  assert.deepEqual(await run({ action: 'list' }), before)
  const latest = await run({ action: 'refresh' })
  assert.equal(latest.repositories[0].plugins[0].title, '新版')
  fs.renameSync(upstream, upstream + '-offline')
  const [failure] = (await run({ action: 'refresh', source })).repositories
  assert.match(failure.error, /拉取失败/)
  assert.doesNotMatch(failure.error, /offline-upstream/)
  assert.deepEqual(failure.plugins, latest.repositories[0].plugins)
  await run({ action: 'remove', source })
  assert.equal(fs.existsSync(join(root, 'sample', 'plugin.json')), true)
})
