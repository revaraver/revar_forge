'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { generateKeyPairSync, sign } = require('node:crypto')
const { bundled, catalogBytes, verifyCatalog, listReleases } = require('./update-catalog.cjs')
const { MAX_CATALOG, packageName, signedBytes, deltaName, deltaIndex } = require('./update-fetch.cjs')
const { releasePlan, releaseCatalog } = require('../tools/engine/publish.cjs')
const createUpdate = require('./client-update.cjs')
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const signer = bytes => sign(null, bytes, privateKey).toString('base64')
const latest = 'https://github.com/revaraver/revar_forge/releases/latest/download/update.json'
const download = 'https://github.com/revaraver/revar_forge/releases/download/v'
const url = version => `${download}${version}/versions.json`
const redirect = version => Response.redirect(`${download}${version}/update.json`, 302)
const blocked = () => new Response(null, { status: 403 })
function fixture(t) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'forge-versions-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const root = join(dataDir, 'app')
  fs.mkdirSync(root)
  fs.writeFileSync(join(root, '.forge-standalone'), 'engine')
  fs.writeFileSync(join(root, 'package.json'), JSON.stringify({ forgeChannel: 'release', version: '0.5.0' }))
  const plan = (version, full = true, from = []) => releasePlan(dataDir, version, full, new Set(from), publicKey)
  const publish = (version, full, deltas, history = bundled) => JSON.parse(releaseCatalog(history, version, full, deltas, publicKey, signer))
  function retain(version, full = true) {
    const { history, baselines } = plan(version, full)
    const index = publish(version, full, baselines.map(m => m.version), history)
    const manifest = { version, file: packageName(version), size: 100, sha256: 'a'.repeat(64) }
    fs.writeFileSync(join(dataDir, `update-v${version}.json`), JSON.stringify({ ...manifest, signature: signer(signedBytes(manifest)) }))
    fs.writeFileSync(join(dataDir, `versions-v${version}.json`), JSON.stringify(index))
    return index
  }
  return { root, dataDir, plan, publish, retain, publicKey, notify() {} }
}

test('完整起点跳过旧链，后续只自动对上一正式版差分，重打同一版不重复目录', t => {
  const f = fixture(t)
  for (const name of ['update.json', 'versions.json', 'versions-v0.4.9.json', 'update-v0.4.9.json', packageName('0.4.9')]) {
    fs.writeFileSync(join(f.dataDir, name), 'old')
  }
  assert.throws(() => f.plan('0.4.9'), /早于/)
  assert.throws(() => f.plan('0.5.0', false), /完整包/)
  assert.throws(() => f.plan('0.5.0', true, ['0.4.9']), /完整包/)
  assert.throws(() => f.plan('0.5.1'), /缺少/)
  const first = f.retain('0.5.0')
  assert.deepEqual(first.rows, [{ version: '0.5.0', full: true, deltas: [] }])
  assert.deepEqual(f.retain('0.5.1').rows, [{ version: '0.5.1', full: true, deltas: ['0.5.0'] }, ...first.rows])
  const next = f.retain('0.5.2')
  assert.deepEqual(next.rows[0], { version: '0.5.2', full: true, deltas: ['0.5.1'] })
  assert.deepEqual(f.retain('0.5.2'), next)
  assert.throws(() => f.plan('0.5.3', true, ['0.4.9']), /不在/)
  fs.copyFileSync(join(f.dataDir, 'update-v0.5.0.json'), join(f.dataDir, 'update-v0.5.2.json'))
  assert.throws(() => f.plan('0.5.3'), /不匹配/)
})

test('旧签名缓存及旧标签不能重新引入先前目录，离线可用完整起点', async t => {
  const f = fixture(t), calls = []
  const old = { version: '0.4.0', rows: [{ version: '0.4.0', full: true, deltas: [] }] }
  old.signature = signer(catalogBytes(old))
  fs.writeFileSync(join(f.dataDir, 'client-versions.json'), JSON.stringify(old))
  let online = false
  const up = createUpdate({ ...f, fetch: async address => {
    calls.push(address)
    return online ? redirect(old.version) : blocked()
  } })
  const result = await up.run('versions')
  assert.match(result.message, /403.*内置/)
  assert.deepEqual(result.rows, [{ version: '0.5.0', full: true, deltas: [] }])
  online = true
  const refreshed = await up.run('versions')
  assert.equal(refreshed.message, undefined)
  assert.deepEqual(refreshed.rows, result.rows)
  assert.deepEqual(calls, [latest, latest])
  up.close()
})

test('发布时保留已验签的上版目录，增量包可连续串联，已展示的选择不受其他检查影响', async t => {
  const f = fixture(t)
  f.retain('0.5.0')
  const first = f.retain('0.5.1', false)
  const prior = join(f.dataDir, 'versions-v0.5.1.json')
  const next = f.retain('0.5.2')
  const assets = new Map([[url('0.5.2'), next]])
  for (const [version, from] of [['0.5.1','0.5.0'], ['0.5.2','0.5.1']]) {
    const full = { version, notes: '说明 ' + version, file: packageName(version), size: 100, sha256: 'a'.repeat(64) }
    const delta = { version, from, file: deltaName(version, from), size: 9, fullSha256: full.sha256, sha256: 'b'.repeat(64), tree: 'c'.repeat(64) }
    for (const [name, m] of [['update-v2.json', full], [deltaIndex(from), delta]]) {
      assets.set(`${download}${version}/${name}`, { ...m, signature: signer(signedBytes(m)) })
    }
  }
  const calls = []
  const up = createUpdate({ ...f, fetch: async address => {
    calls.push(address)
    if (address === latest) return redirect('0.5.2')
    return assets.has(address) ? Response.json(assets.get(address)) : blocked()
  } })
  const list = await up.run('versions')
  assert.equal(list.rows[1].full, false)
  assert.equal(list.rows[0].full, true)
  const offer = await up.run('check')
  assert.deepEqual(offer.route, ['0.5.1', '0.5.2'])
  assert.equal(offer.size, 18)
  assert.equal((await up.run('select', '0.5.1')).hasFull, false)
  assert(calls.every(address => address === latest || address.startsWith(download)))
  up.close()
  first.rows[0].full = true
  fs.writeFileSync(prior, JSON.stringify(first))
  assert.throws(() => f.plan('0.5.2'), /签名/)
})

test('网络失败只读已验签缓存，篡改、错版本、越界和不受信任跳转不能覆盖缓存', async t => {
  const f = fixture(t), index = f.publish('0.5.1', true, ['0.5.0'])
  const messages = [], onFallback = text => messages.push(text)
  const fetch = async address => address === latest ? redirect(index.version) : Response.json(index)
  assert.deepEqual(await listReleases({ ...f, fetch, onFallback }), index.rows)
  const cache = join(f.dataDir, 'client-versions.json')
  const original = fs.readFileSync(cache, 'utf8')
  const mixed = { ...index, rows: [...index.rows, { version: '0.4.9', full: true, deltas: [] }] }
  mixed.signature = signer(catalogBytes(mixed))
  for (const response of [blocked(), Response.redirect('https://example.org/'), Response.json({ ...index, signature: 'x' }),
    new Response('x'.repeat(MAX_CATALOG + 1)), Response.json(f.publish('0.5.2', true, ['0.5.0'])), Response.json(mixed)]) {
    const rows = await listReleases({ ...f, onFallback, fetch: async address => address === latest ? redirect(index.version) : response })
    assert.deepEqual(rows, index.rows)
    assert.match(messages.pop(), /缓存/)
    assert.equal(fs.readFileSync(cache, 'utf8'), original)
  }
  index.rows[0].deltas = []
  fs.writeFileSync(cache, JSON.stringify(index))
  assert.equal((await listReleases({ ...f, fetch: blocked, onFallback }))[0].version, '0.5.0')
  assert.match(messages.pop(), /内置/)
  await assert.rejects(listReleases({ ...f, version: '0.5.1', fetch: blocked }), /403/)
  await assert.rejects(listReleases({ ...f, fetch: blocked, signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('拒绝无效基线、重复版本、空增量和额外字段', t => {
  const f = fixture(t)
  assert.throws(() => f.publish('0.5.1', false, []), /补丁/)
  assert.throws(() => f.publish('0.5.1', true, ['0.4.9']), /格式/)
  for (const change of [r => { r.full = 'false' }, r => { r.url = 'https://example.org/' }, r => { r.deltas = ['0.5.1'] },
    r => { r.deltas = ['0.5.0', '0.5.0'] }]) {
    const index = f.publish('0.5.1', true, ['0.5.0'])
    change(index.rows[0])
    index.signature = signer(catalogBytes(index))
    assert.throws(() => verifyCatalog(index, publicKey), /格式/)
  }
})
