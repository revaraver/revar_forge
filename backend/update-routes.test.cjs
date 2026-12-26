'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { generateKeyPairSync, sign } = require('node:crypto')
const { signedBytes, deltaName, deltaIndex, packageName } = require('./update-fetch.cjs')
const { listReleases, planRoute } = require('./update-routes.cjs')

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const api = 'https://api.github.com/repos/revaraver/revar_forge/releases?per_page=100&page='
const download = 'https://github.com/revaraver/revar_forge/releases/download/v'
const current = '0.3.5', middle = '0.3.7', target = '0.3.8'

function row(version, ...names) {
  return { tag_name: `v${version}`, assets: ['update.json', ...names].map(name => ({ name, browser_download_url: 'https://example.org/' })) }
}

test('catalog uses fixed GitHub pages, stable tags and matching uploaded asset pairs only', async () => {
  const pages = [
    Response.json([
      row(target, deltaIndex(current), deltaName(target, current), deltaIndex(middle), deltaName(target, '0.3.6')),
      row('0.3.08'), row('0.4.0-beta'), { ...row('0.4.1'), draft: true }, { ...row('0.4.2'), prerelease: true },
      { tag_name: 'v0.3.9', assets: [{ name: packageName('0.3.9') }] },
    ], { headers: { link: '<https://example.org/>; rel="next"' } }),
    Response.json([row(current, packageName(current)), row(target), row('0.3.10', packageName(target))]),
  ]
  const calls = []
  const catalog = await listReleases({ fetch: async (url, options) => {
    calls.push([url, options.credentials, options.redirect])
    return pages.shift()
  } })
  assert.deepEqual(calls, [1, 2].map(n => [api + n, 'omit', 'manual']))
  assert.deepEqual(catalog, [
    { version: '0.3.10', full: false, deltas: [] },
    { version: target, full: false, deltas: [current] },
    { version: current, full: true, deltas: [] },
  ])
})

test('catalog rejects redirects and oversized pages and stops following endless pagination', async () => {
  await assert.rejects(listReleases({ fetch: async () => Response.redirect('https://example.org/') }), /重定向/)
  await assert.rejects(listReleases({ fetch: async () => Response.json(Array(101).fill(null)) }), /数量/)
  let pages = 0
  await listReleases({ fetch: async () => {
    if (++pages > 4) throw Error('unexpected page')
    return Response.json([row(current)], { headers: { link: '<https://example.org/>; rel="next"' } })
  } })
  assert.equal(pages, 4)
})

function signed(fields) {
  return { ...fields, signature: sign(null, signedBytes(fields), privateKey).toString('base64') }
}
function release(version, size) {
  return signed({ version, size, file: packageName(version), sha256: 'a'.repeat(64) })
}
function delta(from, version, size, fullSha256 = 'a'.repeat(64)) {
  return signed({ from, version, size, fullSha256, file: deltaName(version, from), sha256: 'b'.repeat(64), tree: 'c'.repeat(64) })
}
function source(...manifests) {
  const calls = []
  const files = new Map(manifests.map(m => [download + m.version + '/' + (m.from ? deltaIndex(m.from) : 'update.json'), m]))
  const fetch = async url => {
    calls.push(url)
    return files.has(url) ? Response.json(files.get(url)) : new Response(null, { status: 404 })
  }
  return { fetch, calls, publicKey, current, target }
}
const anchor = release(current, 50), bridge = release(middle, 70), full = release(target, 100)
const first = delta(current, middle, 8), second = delta(middle, target, 11), direct = delta(current, target, 30)
const chain = [
  { version: target, full: false, deltas: [current, middle] },
  { version: middle, full: false, deltas: [current] },
  { version: current, full: true, deltas: [] },
]

test('minimum signed byte count beats a direct delta and full ZIP, reusing the authenticated target', async () => {
  const options = source(bridge, direct, first, second)
  const catalog = [{ ...chain[0], full: true }, ...chain.slice(1)]
  assert.deepEqual(await planRoute({ ...options, catalog, knownFull: full }), { full, hasFull: true, steps: [first, second] })
  assert.equal(options.calls.includes(download + target + '/update.json'), false)
  await assert.rejects(planRoute({ ...options, catalog, knownFull: { ...full, size: 99 } }), /签名/)
})

test('downgrade and disabled local base both require the older ZIP before the forward chain', async () => {
  const options = source(anchor, bridge, full, first, second, direct)
  for (const settings of [{ current: '0.3.9' }, { allowBase: false }]) {
    const result = await planRoute({ ...options, catalog: chain, ...settings })
    assert.deepEqual(result, { full, hasFull: false, steps: [anchor, first, second] })
  }
})

test('unavailable ZIP cannot seed a route or rule out a larger but available delta', async () => {
  const options = source(full, delta(current, target, 120))
  const catalog = [chain[0]]
  await assert.rejects(planRoute({ ...options, catalog, allowBase: false }), { code: 'NO_UPDATE_ROUTE' })
  assert.deepEqual(options.calls, [])
  assert.deepEqual((await planRoute({ ...options, catalog })).steps, [delta(current, target, 120)])
})

test('missing, tampered and differently bound deltas are excluded even if cheaper', async () => {
  for (const bad of [[], [{ ...direct, size: 1 }], [delta(current, target, 1, 'd'.repeat(64))]]) {
    const options = source(full, bridge, first, second, ...bad)
    assert.deepEqual((await planRoute({ ...options, catalog: chain })).steps, [first, second])
    await assert.rejects(planRoute({ ...options, catalog: [chain[0]] }), { code: 'NO_UPDATE_ROUTE' })
  }
  await assert.rejects(planRoute({ ...source({ ...full, size: 99 }, direct), catalog: chain }), /签名/)
})

test('cancellation interrupts optional edge discovery even with a valid full fallback', async () => {
  const controller = new AbortController()
  const catalog = [{ ...chain[0], full: true }]
  const fetch = async () => { controller.abort(); return Response.json(direct) }
  await assert.rejects(planRoute({ current, target, catalog, publicKey, knownFull: full, fetch, signal: controller.signal }), { name: 'AbortError' })
})

test('a dense catalog cannot issue unbounded manifest requests', async () => {
  const bases = Array.from({ length: 100 }, (_, i) => `0.2.${i}`)
  const catalog = [{ version: target, full: true, deltas: bases }, ...bases.map(version => ({ version, full: true, deltas: [] }))]
  const options = source(full)
  assert.deepEqual((await planRoute({ ...options, catalog })).steps, [full])
  assert.equal(options.calls.length, 64)
})
