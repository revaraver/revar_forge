'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const { join, dirname } = require('node:path')
const { createHash } = require('node:crypto')
const { main, splitRelease } = require('./nightly.cjs')
const { windows } = require('./release.cjs')
const { createDelta } = require('../../backend/update-delta.cjs')
const { digestTree } = require('../../backend/update-helper.cjs')
const { rebuildNightly, metadata } = require('../../backend/nightly-tree.cjs')
const { packages } = require('../../package-lock.json')
const { version: from } = require('../../package.json')
const [major, minor, patch] = from.split('.')
const nightly = n => `${major}.${minor}.${Number(patch) + 1}-nightly.${n}`
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const read = (root, name) => JSON.parse(fs.readFileSync(join(root, name), 'utf8'))

function put(dir, name, data) {
  const file = join(dir, name)
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.isBuffer(data) || typeof data === 'string' ? data : JSON.stringify(data))
  return file
}

async function fixture(t) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'Forge 夜版 ')))
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 3 }))
  const folder = name => { const dir = join(tmp, name); fs.mkdirSync(dir); return dir }
  const root = folder('original'), work = folder('work'), empty = folder('empty'), stable = folder('stable')
  const baseFile = join(work, 'nightly-base.delta'), dir = join(work, 'revar_forge')
  const node = Buffer.alloc(1024 * 1024 + 3, 17)
  node.write('end', node.length - 3)
  windows((src, dest, filter) => { if (!filter) put(root, dest, dest) })
  put(root, 'version', packages['node_modules/electron'].version)
  put(root, 'THIRD_PARTY_NOTICES.txt', 'notices')
  put(root, 'locales/en-US.pak', 'locale')
  for (const name of ['diff', 'node-pty', 'node-addon-api', 'yaml']) {
    const key = 'node_modules/' + name
    put(root, key + '/package.json', { name, version: packages[key].version })
  }
  put(root, 'runtime/node/node.exe', node)
  put(root, 'runtime/omp/fomp.exe', 'omp')
  put(root, 'runtime/pinned.yml', 'policy')
  put(root, 'runtime/forge-compaction.ts', 'extension')
  put(root, '.forge-standalone', 'a'.repeat(40) + '\n')
  put(root, 'package.json', { name: 'revar_forge', main: 'desktop.cjs', version: from, forgeChannel: 'release' })
  put(root, 'resources/app/package.json', { name: 'revar_forge', main: 'launch.cjs', version: from })
  put(root, 'desktop.cjs', 'stable')
  put(root, 'backend/obsolete.cjs', 'obsolete')
  put(root, 'runtime/lock.json', { revision: 'a'.repeat(40), nodeSha256: hash(node), sha256: hash('omp'),
    policySha256: hash('policy'), extensionSha256: hash('extension'), bundledResources: {}, managedRoots: fs.readdirSync(root).sort() })
  await splitRelease(root, stable, from)
  const record = read(stable, metadata)
  await createDelta({ base: empty, target: stable, dest: baseFile })
  fs.unlinkSync(join(stable, metadata))
  const options = { root, dir, from, baseFile, dest: null, version: from }
  async function delta(n, change) {
    const version = nightly(n), dest = join(work, n + '.delta'), target = join(tmp, 'target-' + n)
    fs.cpSync(stable, target, { recursive: true })
    put(target, 'package.json', { ...read(stable, 'package.json'), version, forgeBase: from })
    put(target, 'resources/app/package.json', { ...read(stable, 'resources/app/package.json'), version })
    put(target, 'desktop.cjs', version)
    fs.unlinkSync(join(target, 'backend/obsolete.cjs'))
    put(target, 'backend/feature.cjs', version)
    put(target, 'runtime/pinned.yml', version)
    put(target, 'runtime/lock.json', { ...read(stable, 'runtime/lock.json'), policySha256: hash(version) })
    change?.(target)
    await createDelta({ base: stable, target, dest })
    return { ...options, version, dest }
  }
  return { ...options, work, tmp, empty, stable, record, delta }
}

test('小基线只存业务和运行环境摘要，同基线跨夜版和回正式版均独立还原', async t => {
  const fixtureData = await fixture(t)
  const { root, work, baseFile, record, stable, dir, delta } = fixtureData
  const original = await digestTree(root)
  assert.equal(fs.readFileSync(baseFile).subarray(0, 8).toString(), 'RFDELTA1')
  assert.ok(fs.statSync(baseFile).size < 64 * 1024)
  assert.equal(fs.existsSync(join(stable, 'runtime/node/node.exe')), false)
  const node = fs.readFileSync(join(root, 'runtime/node/node.exe'))
  assert.deepEqual(record.files.find(file => file.name === 'runtime/node/node.exe'),
    { name: 'runtime/node/node.exe', size: node.length, sha256: hash(node) })
  const first = join(work, 'first')
  await rebuildNightly({ ...await delta(1), dir: first })
  fs.unlinkSync(join(first, 'backend/feature.cjs'))
  fs.symlinkSync(root, join(first, 'extra'), 'junction')
  fs.symlinkSync(root, join(first, 'node_modules', 'custom'), 'junction')
  const later = await delta(99)
  await rebuildNightly({ ...later, root: first })
  assert.equal(read(dir, 'package.json').forgeBase, from)
  assert.equal(read(dir, 'resources/app/package.json').version, nightly(99))
  assert.equal(fs.readFileSync(join(dir, 'backend/feature.cjs'), 'utf8'), nightly(99))
  assert.equal(fs.readFileSync(join(dir, 'runtime/pinned.yml'), 'utf8'), nightly(99))
  for (const extra of ['extra', 'node_modules/custom', 'backend/obsolete.cjs', metadata]) assert.equal(fs.existsSync(join(dir, extra)), false)
  const direct = join(work, 'direct')
  await rebuildNightly({ ...later, dir: direct })
  assert.equal(await digestTree(dir), await digestTree(direct))
  const restored = join(work, 'restored')
  await rebuildNightly({ ...fixtureData, root: dir, dir: restored })
  assert.equal(await digestTree(restored), original)
  assert.deepEqual(fs.readdirSync(work).filter(name => name.startsWith('.nightly-')), [])
})

test('拒绝原安装运行环境损坏、硬链接与父目录联接，保留原文件且清除失败输出', async t => {
  const args = await fixture(t)
  const { root, work, dir, tmp } = args
  const node = join(root, 'runtime/node/node.exe'), copy = join(tmp, 'outside')
  fs.linkSync(node, copy)
  await assert.rejects(rebuildNightly(args), /链接/)
  fs.unlinkSync(copy)
  const folder = join(root, 'runtime/node')
  fs.renameSync(folder, copy)
  fs.symlinkSync(copy, folder, 'junction')
  await assert.rejects(rebuildNightly(args), /链接|联接/)
  fs.unlinkSync(folder)
  fs.renameSync(copy, folder)
  put(root, 'runtime/omp/fomp.exe', 'bad')
  await assert.rejects(rebuildNightly(args), /校验失败/)
  assert.equal(fs.readFileSync(join(root, 'runtime/omp/fomp.exe'), 'utf8'), 'bad')
  assert.equal(fs.existsSync(dir), false)
  assert.deepEqual(fs.readdirSync(work), ['nightly-base.delta'])
})

test('锁定版本、运行环境与入口，目标必须排他创建，取消不留下临时目录', async t => {
  const args = await fixture(t)
  const { root, dir, work, delta } = args
  await assert.rejects(rebuildNightly({ ...args, version: nightly(1) }), /版本/)
  await assert.rejects(rebuildNightly({ ...args, from: '99.0.0', version: '99.0.0' }), /基线/)
  await assert.rejects(rebuildNightly({ ...args, dir: join(root, 'child') }), /现有安装/)
  await assert.rejects(rebuildNightly({ ...args, signal: AbortSignal.abort() }), { name: 'AbortError' })
  await assert.rejects(rebuildNightly(await delta(2, target => put(target, 'resources/app/package.json', {}))), /桌面版本/)
  await assert.rejects(rebuildNightly(await delta(3, target => put(target, 'runtime/lock.json',
    { ...read(target, 'runtime/lock.json'), nodeVersion: '99' }))), /运行环境/)
  await assert.rejects(rebuildNightly(await delta(4, target => put(target, 'runtime/node/added.dll', 'bad'))), /运行环境/)
  await assert.rejects(rebuildNightly({ ...await delta(5), version: nightly(6) }), /基线/)
  assert.equal(fs.existsSync(dir), false)
  const file = put(dir, 'keep', 'untouched')
  await assert.rejects(rebuildNightly(args), { code: 'EEXIST' })
  assert.equal(fs.readFileSync(file, 'utf8'), 'untouched')
  assert.deepEqual(fs.readdirSync(work).filter(name => name.startsWith('.nightly-')), [])
})

test('先验证整个运行环境清单，拒绝穿越、Windows 路径别名与无父目录的文件', async t => {
  const args = await fixture(t)
  const { work, stable, empty, record, dir } = args
  for (const [i, name] of ['node_modules/../secret', 'node_modules/NUL.txt', 'runtime/node/NODE.exe',
    'locales/root:stream', 'node_modules/missing/file', 'runtime/node/dir\\leaf'].entries()) {
    const baseFile = join(work, i + '.delta')
    put(stable, metadata, { ...record, files: [...record.files, { name, size: 0, sha256: hash('') }] })
    await createDelta({ base: empty, target: stable, dest: baseFile })
    await assert.rejects(rebuildNightly({ ...args, baseFile }), /路径/)
    assert.equal(fs.existsSync(dir), false)
  }
})

test('构建拒绝跨基准版本及与源码锁不同的基线，失败不产生差分文件', async t => {
  const { baseFile, work } = await fixture(t)
  const dest = join(work, 'out.delta')
  const build = version => main(['build', baseFile, put(work, 'plan.json', { version, notes: '预览', previous: [] }), dest])
  for (const version of ['99.1.1-nightly.1', nightly(0), nightly('01'), from]) {
    await assert.rejects(build(version), /版本/)
  }
  await assert.rejects(build(nightly(1)), /运行环境或依赖/)
  assert.deepEqual(fs.readdirSync(work), ['nightly-base.delta', 'plan.json'])
})
