'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash, generateKeyPairSync, sign } = require('node:crypto')
const { checkRelease, downloadRelease, verifyManifest, compareVersions } = require('./update-fetch.cjs')

const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' })
const payload = Buffer.from([80, 75, 3, 4, 0, 255, 91, 18, 21, 99, 0, 7])
const latest = 'https://api.github.com/repos/revaraver/revar_forge/releases/latest'
const base = 'https://github.com/revaraver/revar_forge/releases/download/v0.4.0/'
const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/123/ab12-3456?sig=temporary'
const current = '0.3.0'

function signed(version = '0.4.0', overrides = {}) {
  const value = { version, file: `revar_forge-v${version}-windows-x64.zip`, size: payload.length,
    sha256: createHash('sha256').update(payload).digest('hex'), ...overrides }
  const message = JSON.stringify([value.version, value.file, value.size, value.sha256])
  return { ...value, signature: sign(null, Buffer.from(message), keys.privateKey).toString('base64') }
}
const manifest = signed()

function release(json = JSON.stringify(manifest)) {
  const asset = (name, size) => ({ name, size, browser_download_url: base + name })
  return { draft: false, prerelease: false, tag_name: 'v0.4.0', assets: [
    asset('update.json', Buffer.byteLength(json)), asset(manifest.file, manifest.size),
  ] }
}

function responses(...queue) {
  const calls = []
  const fetch = async (url, options) => {
    calls.push({ url, options })
    if (!queue.length) throw Error('没有更多离线响应')
    return queue.shift()
  }
  return { calls, fetch }
}

function chunks(...parts) {
  return new Response(new ReadableStream({ start(controller) {
    for (const part of parts) controller.enqueue(part)
    controller.close()
  } }))
}

function destination(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-update-fetch-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'package.zip')
}

function anonymous(calls) {
  for (const { options } of calls) {
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'manual')
    const headers = new Headers(options.headers)
    assert.equal(headers.has('authorization'), false)
    assert.equal(headers.has('cookie'), false)
  }
}

test('only canonical numeric releases compare, including parts beyond Number precision', () => {
  assert.equal(compareVersions('0.0.0', '0.0.0'), 0)
  assert.equal(compareVersions('1.0.0', '0.99.99'), 1)
  assert.equal(compareVersions('0.9.12', '0.10.2'), -1)
  assert.equal(compareVersions('1.2.9007199254740993', '1.2.9007199254740992'), 1)
  for (const value of [null, 1, ['1.2.3'], '1.2', '01.0.0', '0.01.0', '1.2.03', '1.2.-1', 'v1.2.3', '1.2.3-rc', '1.2.3+1', '1.2.3\n']) {
    assert.throws(() => compareVersions(value, current), /版本/)
    assert.throws(() => compareVersions(current, value), /版本/)
  }
})

test('Ed25519 authenticates the exact release tuple and requires canonical encodings', () => {
  assert.equal(verifyManifest(manifest, publicKey), manifest)
  assert.throws(() => verifyManifest(manifest, generateKeyPairSync('ed25519').publicKey), /签名/)
  assert.throws(() => verifyManifest(manifest, 'invalid'), /公钥/)
  for (const change of [
    { size: manifest.size + 1 }, { sha256: '0'.repeat(64) },
    { version: '0.4.1', file: 'revar_forge-v0.4.1-windows-x64.zip' },
    { signature: manifest.signature + '\n' }, { signature: manifest.signature.slice(0, -2) + '!!' },
    { signature: (manifest.signature[0] === 'A' ? 'B' : 'A') + manifest.signature.slice(1) },
  ]) assert.throws(() => verifyManifest({ ...manifest, ...change }, publicKey), /签名/)
  for (const value of [null, [], {}, { ...manifest, url: cdn }, signed('0.4.0-beta'), signed('0.04.0'),
    signed(undefined, { file: '../' + manifest.file }), signed(undefined, { file: 'revar_forge-v0.4.1-windows-x64.zip' }),
    signed(undefined, { sha256: 'A'.repeat(64) }), signed(undefined, { sha256: 'abcd' }),
    ...[0, -1, 1.5, '12', 2 ** 32].map(size => signed(undefined, { size })),
  ]) assert.throws(() => verifyManifest(value, publicKey), /清单|文件名|版本|大小|SHA-256/)
})

test('latest stable release checks both official asset paths and returns the signed manifest', async () => {
  const { fetch, calls } = responses(Response.json(release()), Response.redirect(cdn), Response.json(manifest))
  assert.deepEqual(await checkRelease({ current, publicKey, fetch }), manifest)
  assert.deepEqual(calls.map(c => c.url), [latest, base + 'update.json', cdn])
  anonymous(calls)
})

test('no public release, draft, prerelease, equal and older releases never fetch assets', async () => {
  for (const response of [new Response(null, { status: 404 }), ...[
    { draft: true }, { prerelease: true, tag_name: 'v0.4.0-rc.1' }, { tag_name: 'v0.3.0' }, { tag_name: 'v0.2.99' },
  ].map(patch => Response.json({ ...release(), ...patch }))]) {
    const { fetch, calls } = responses(response)
    assert.equal(await checkRelease({ current, publicKey, fetch }), null)
    assert.deepEqual(calls.map(c => c.url), [latest])
  }
})

test('reject malformed release metadata and foreign or ambiguous asset paths before fetching files', async () => {
  const { assets } = release()
  for (const response of [new Response('<html>'), Response.json(null), Response.json([]), ...[
    { draft: 'false' }, { prerelease: null }, { tag_name: '0.4.0' }, { tag_name: 'v0.4.0/../0.3.0' },
    { assets: {} }, { assets: [assets[0]] }, { assets: [...assets, assets[0]] },
    { assets: [{ ...assets[0], size: 1_000_000 }, assets[1]] },
    { assets: [{ ...assets[0], browser_download_url: 'https://example.org/update.json' }, assets[1]] },
    { assets: [assets[0], { ...assets[1], browser_download_url: base + manifest.file + '?extra' }] },
  ].map(patch => Response.json({ ...release(), ...patch }))]) {
    const { fetch, calls } = responses(response)
    await assert.rejects(checkRelease({ current, publicKey, fetch }), /JSON|格式|版本|文件/)
    assert.deepEqual(calls.map(c => c.url), [latest])
  }
})

test('reject unexpected redirects, including credentials, path changes and second hops', async () => {
  for (const url of ['http://release-assets.githubusercontent.com/github-production-release-asset/1/a',
    cdn.replace('https://', 'https://user@'), cdn.replace('.com/', '.com.example.org/'),
    cdn.replace('github-production-release-asset', 'other'), 'https://github.com/other/repo']) {
    const { fetch, calls } = responses(Response.json(release()), Response.redirect(url))
    await assert.rejects(checkRelease({ current, publicKey, fetch }), /重定向/)
    assert.deepEqual(calls.map(c => c.url), [latest, base + 'update.json'])
  }
  for (const queue of [[Response.redirect(cdn)], [Response.json(release()), Response.redirect(cdn), Response.redirect(cdn)]]) {
    const { fetch, calls } = responses(...queue)
    await assert.rejects(checkRelease({ current, publicKey, fetch }), /重定向/)
    assert.equal(calls.length, queue.length)
  }
})

test('release and manifest lengths are bounded even for unannounced streams', async () => {
  for (const queue of [
    [new Response('{}', { headers: { 'content-length': '9999999' } })],
    [new Response('{}', { headers: { 'content-length': '5' } })],
    [chunks(Buffer.alloc(1024 * 1024), Buffer.from('!'))],
    [Response.json(release()), new Response(JSON.stringify(manifest) + ' ')],
    [Response.json(release()), new Response('{}')],
  ]) {
    const { fetch } = responses(...queue)
    await assert.rejects(checkRelease({ current, publicKey, fetch }), /长度|大小|不完整/)
  }
})

test('reject signed releases for another tag, inconsistent asset size and modified manifests', async () => {
  for (const value of [signed('0.4.1'), signed(undefined, { size: 13 }), { ...manifest, size: 13 }]) {
    const json = JSON.stringify(value)
    const { fetch } = responses(Response.json(release(json)), new Response(json))
    await assert.rejects(checkRelease({ current, publicKey, fetch }), /不一致|签名/)
  }
})

test('friendly failures for GitHub limits, network errors and request timeout', async t => {
  const limited = responses(new Response(null, { status: 429 }))
  await assert.rejects(checkRelease({ current, publicKey, fetch: limited.fetch }), /请求受限.*429/)
  await assert.rejects(checkRelease({ current, publicKey, fetch: async () => { throw Error('network failure') } }), /网络/)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = checkRelease({ current, publicKey, fetch: () => new Promise(() => {}) })
  t.mock.timers.tick(31_000)
  await assert.rejects(pending, /超时/)
  const stalled = new Response(new ReadableStream())
  const reading = checkRelease({ current, publicKey, fetch: async () => stalled })
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(31_000)
  await assert.rejects(reading, /超时/)
})

test('download streams binary chunks to a fresh file and reports throttled byte counts through completion', async t => {
  const dest = destination(t), progress = []
  t.mock.method(performance, 'now', () => 1000)
  const { fetch, calls } = responses(Response.redirect(cdn), chunks(payload.subarray(0, 3), payload.subarray(3, 7), payload.subarray(7)))
  await downloadRelease({ manifest, publicKey, dest, fetch, onProgress: n => progress.push(n) })
  assert.deepEqual(fs.readFileSync(dest), payload)
  assert.deepEqual(progress, [3, payload.length])
  assert.deepEqual(calls.map(c => c.url), [base + manifest.file, cdn])
  anonymous(calls)
})

test('invalid signature and existing destination both fail before any download', async t => {
  const dest = destination(t)
  const { fetch, calls } = responses()
  await assert.rejects(downloadRelease({ manifest: { ...manifest, size: 99 }, publicKey, dest, fetch }), /签名/)
  assert.equal(fs.existsSync(dest), false)
  fs.writeFileSync(dest, 'keep')
  await assert.rejects(downloadRelease({ manifest, publicKey, dest, fetch }), { code: 'EEXIST' })
  assert.equal(fs.readFileSync(dest, 'utf8'), 'keep')
  assert.deepEqual(calls, [])
})

test('partial, oversized, corrupt and failed downloads never leave a file or report completion', async t => {
  const dest = destination(t)
  for (const [response, reason] of [
    [new Response(payload, { status: 206 }), /206/],
    [new Response(payload, { headers: { 'content-length': '11' } }), /长度/],
    [chunks(payload.subarray(0, 7)), /不完整/],
    [chunks(payload, payload.subarray(0, 1)), /大小/],
    [chunks(Buffer.alloc(payload.length)), /SHA-256/],
    [new Response(new ReadableStream({ start(controller) { controller.error(Error('reset')) } })), /网络/],
    [Response.redirect('https://example.org/untrusted'), /重定向/],
  ]) {
    const { fetch } = responses(response)
    const progress = []
    await assert.rejects(downloadRelease({ manifest, publicKey, dest, fetch, onProgress: n => progress.push(n) }), reason)
    assert.equal(fs.existsSync(dest), false)
    assert.equal(progress.includes(payload.length), false)
  }
})

test('cancellation after the first write closes the response and removes the partial file', async t => {
  const dest = destination(t), controller = new AbortController()
  let cancelled = false
  const stream = new ReadableStream({
    start(source) { source.enqueue(payload.subarray(0, 4)) },
    cancel() { cancelled = true },
  })
  const { fetch } = responses(new Response(stream))
  await assert.rejects(downloadRelease({ manifest, publicKey, dest, fetch, signal: controller.signal,
    onProgress: () => controller.abort(),
  }), { name: 'AbortError' })
  assert.equal(cancelled, true)
  assert.equal(fs.existsSync(dest), false)
})
