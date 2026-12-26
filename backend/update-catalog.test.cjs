'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { generateKeyPairSync, sign } = require('node:crypto')
const { catalogBytes, verifyCatalog, listReleases } = require('./update-catalog.cjs')
const { MAX_CATALOG, packageName, signedBytes, deltaName, deltaIndex } = require('./update-fetch.cjs')
const { releaseCatalog } = require('../tools/engine/publish.cjs')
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
  fs.writeFileSync(join(root, 'package.json'), JSON.stringify({ forgeChannel: 'release', version: '0.4.0' }))
  const publish = (version, full, deltas) => JSON.parse(releaseCatalog(dataDir, version, full, deltas, publicKey, signer))
  return { root, dataDir, publish, publicKey, notify() {} }
}

test('403 或离线仍能浏览历史，保留增量和降级限制，刷新不走 REST API', async t => {
  const f = fixture(t), calls = []
  let online = false
  const up = createUpdate({ ...f, fetch: async address => {
    calls.push(address)
    return online ? redirect('0.4.0') : blocked()
  } })
  const result = await up.run('versions')
  assert.match(result.message, /403.*内置/)
  assert.equal(result.rows[0].version, '0.4.0')
  const previous = result.rows.find(r => r.version === '0.3.8')
  assert(!previous.full && previous.deltas.includes('0.3.5') && !previous.disabledReason)
  assert.match(result.rows.find(r => r.version === '0.3.7').disabledReason, /分叉/)
  online = true
  const refreshed = await up.run('versions')
  assert.equal(refreshed.message, undefined)
  assert.deepEqual(refreshed.rows, result.rows)
  assert.deepEqual(calls, [latest, latest])
  up.close()
})

test('发布时保留已验签的上版目录，增量包可连续串联，已展示的选择不受其他检查影响', async t => {
  const f = fixture(t)
  const first = f.publish('0.4.1', false, ['0.4.0'])
  fs.writeFileSync(join(f.dataDir, 'update-v0.4.1.json'), '{}')
  const prior = join(f.dataDir, 'versions-v0.4.1.json')
  fs.writeFileSync(prior, JSON.stringify(first))
  const next = f.publish('0.4.2', true, ['0.4.1'])
  const assets = new Map([[url('0.4.2'), next]])
  for (const [version, from] of [['0.4.1','0.4.0'], ['0.4.2','0.4.1']]) {
    const full = { version, notes: '说明 ' + version, file: packageName(version), size: 100, sha256: 'a'.repeat(64) }
    const delta = { version, from, file: deltaName(version, from), size: 9, fullSha256: full.sha256, sha256: 'b'.repeat(64), tree: 'c'.repeat(64) }
    for (const [name, m] of [['update-v2.json', full], [deltaIndex(from), delta]]) {
      assets.set(`${download}${version}/${name}`, { ...m, signature: signer(signedBytes(m)) })
    }
  }
  const calls = []
  const up = createUpdate({ ...f, fetch: async address => {
    calls.push(address)
    if (address === latest) return redirect('0.4.2')
    return assets.has(address) ? Response.json(assets.get(address)) : blocked()
  } })
  const list = await up.run('versions')
  assert.equal(list.rows[1].full, false)
  assert.equal(list.rows[0].full, true)
  const offer = await up.run('check')
  assert.deepEqual(offer.route, ['0.4.1', '0.4.2'])
  assert.equal(offer.size, 18)
  assert.equal((await up.run('select', '0.4.1')).hasFull, false)
  assert(calls.every(address => address === latest || address.startsWith(download)))
  up.close()
  first.rows[0].full = true
  fs.writeFileSync(prior, JSON.stringify(first))
  assert.throws(() => f.publish('0.4.2', true, ['0.4.1']), /签名/)
})

test('网络失败只读已验签缓存，篡改、错版本、越界和不受信任跳转不能覆盖缓存', async t => {
  const f = fixture(t), index = f.publish('0.4.1', true, ['0.4.0'])
  const messages = [], onFallback = text => messages.push(text)
  const fetch = async address => address === latest ? redirect(index.version) : Response.json(index)
  assert.deepEqual(await listReleases({ ...f, fetch, onFallback }), index.rows)
  const cache = join(f.dataDir, 'client-versions.json')
  const original = fs.readFileSync(cache, 'utf8')
  for (const response of [blocked(), Response.redirect('https://example.org/'), Response.json({ ...index, signature: 'x' }),
    new Response('x'.repeat(MAX_CATALOG + 1)), Response.json(f.publish('0.4.2', true, ['0.4.0']))]) {
    const rows = await listReleases({ ...f, onFallback, fetch: async address => address === latest ? redirect(index.version) : response })
    assert.deepEqual(rows, index.rows)
    assert.match(messages.pop(), /缓存/)
    assert.equal(fs.readFileSync(cache, 'utf8'), original)
  }
  index.rows[0].deltas = []
  fs.writeFileSync(cache, JSON.stringify(index))
  assert.equal((await listReleases({ ...f, fetch: blocked, onFallback }))[0].version, '0.4.0')
  assert.match(messages.pop(), /内置/)
  await assert.rejects(listReleases({ ...f, version: '0.4.1', fetch: blocked }), /403/)
  await assert.rejects(listReleases({ ...f, fetch: blocked, signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('拒绝无效基线、重复版本、空增量和额外字段', t => {
  const f = fixture(t)
  assert.throws(() => f.publish('0.4.1', false, []), /补丁/)
  assert.throws(() => f.publish('0.4.1', true, ['0.3.9']), /格式/)
  for (const change of [r => { r.full = 'false' }, r => { r.url = 'https://example.org/' }, r => { r.deltas = ['0.4.1'] },
    r => { r.deltas = ['0.4.0', '0.4.0'] }]) {
    const index = f.publish('0.4.1', true, ['0.4.0'])
    change(index.rows[0])
    index.signature = signer(catalogBytes(index))
    assert.throws(() => verifyCatalog(index, publicKey), /格式/)
  }
})
