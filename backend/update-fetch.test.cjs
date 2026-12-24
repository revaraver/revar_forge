'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash, generateKeyPairSync, sign } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { checkRelease, downloadRelease, verifyManifest, compareVersions, desktopFetch } = require('./update-fetch.cjs')

const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' })
const payload = Buffer.from([80, 75, 3, 4, 0, 255, 91, 18, 21, 99, 0, 7])
const latest = 'https://github.com/revaraver/revar_forge/releases/latest/download/update.json'
const base = 'https://github.com/revaraver/revar_forge/releases/download/v0.4.0/'
const manifestURL = base + 'update.json'
const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/123/ab12-3456?sig=temporary'
const current = '0.3.0'

function signed(version = '0.4.0', overrides = {}) {
  const value = { version, file: `revar_forge-v${version}-windows-x64.zip`, size: payload.length,
    sha256: createHash('sha256').update(payload).digest('hex'), ...overrides }
  const message = JSON.stringify([value.version, value.file, value.size, value.sha256])
  return { ...value, signature: sign(null, Buffer.from(message), keys.privateKey).toString('base64') }
}
const manifest = signed()

function redirect(location = manifestURL, status = 302) {
  // Response.redirect() normalizes dot segments before the client can inspect them.
  return new Response(null, { status, headers: { location } })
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
    assert.equal(options.method ?? 'GET', 'GET')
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

test('latest points to a versioned manifest that can redirect once to GitHub storage', async () => {
  const { fetch, calls } = responses(redirect(), redirect(cdn), Response.json(manifest))
  assert.deepEqual(await checkRelease({ current, publicKey, fetch }), manifest)
  assert.deepEqual(calls.map(c => c.url), [latest, manifestURL, cdn])
  anonymous(calls)
})

test('desktop transport exposes both GitHub redirects manually and fetches only the CDN directly', async () => {
  const requests = [], storage = responses(Response.json(manifest))
  const net = {
    request(options) {
      requests.push({ url: options.url, options })
      const request = new EventEmitter()
      request.end = () => {
        request.emit('redirect', 302, 'GET', options.url === latest ? manifestURL : cdn)
        request.emit('close')
      }
      return request
    },
    fetch: storage.fetch,
  }
  const fetch = (url, options) => desktopFetch(net, url, options)
  assert.deepEqual(await checkRelease({ current, publicKey, fetch }), manifest)
  assert.deepEqual(requests.map(c => c.url), [latest, manifestURL])
  anonymous(requests)
  assert.deepEqual(storage.calls.map(c => c.url), [cdn])
  assert.equal(storage.calls[0].options.redirect, 'error')
})

test('missing, equal and older releases stop at the latest download URL', async () => {
  for (const response of [new Response(null, { status: 404 }),
    redirect(manifestURL.replace('v0.4.0', 'v0.3.0')), redirect(manifestURL.replace('v0.4.0', 'v0.2.99'))]) {
    const { fetch, calls } = responses(response)
    assert.equal(await checkRelease({ current, publicKey, fetch }), null)
    assert.deepEqual(calls.map(c => c.url), [latest])
    anonymous(calls)
  }
})

test('latest requires a 302 with Location even if a 200 body contains a valid signed manifest', async () => {
  for (const response of [Response.json(manifest), new Response(null, { status: 302 }),
    ...[301, 303, 307, 308].map(status => redirect(manifestURL, status))]) {
    const { fetch, calls } = responses(response)
    await assert.rejects(checkRelease({ current, publicKey, fetch }), /重定向|版本|HTTP (?:200|30[1378])/)
    assert.deepEqual(calls.map(c => c.url), [latest])
  }
})

test('latest rejects noncanonical locations and prerelease tags before a second request', async () => {
  for (const url of [
    cdn, manifestURL.replace('https:', 'http:'), manifestURL.replace('github.com', 'github.com.example.org'),
    manifestURL.replace('github.com', 'user:password@github.com'), manifestURL.replace('github.com', 'github.com:443'),
    manifestURL.replace('revaraver', 'other'), manifestURL.replace('revar_forge', 'other'), base + 'other.json',
    base + 'nested/../update.json', base + '%2e%2e/v0.4.0/update.json', base + '..%2Fv0.4.0%2Fupdate.json',
    manifestURL + '?extra', manifestURL + '#fragment', '/revaraver/revar_forge/releases/download/v0.4.0/update.json',
    ...['0.4.0', 'v0.04.0', 'v0.4.0-rc.1', 'v0.4.0+build', 'v0.4.0/../v0.3.0'].map(tag => manifestURL.replace('v0.4.0', tag)),
  ]) {
    const { fetch, calls } = responses(redirect(url))
    await assert.rejects(checkRelease({ current, publicKey, fetch }), /重定向|版本/, url)
    assert.deepEqual(calls.map(c => c.url), [latest])
  }
})

test('versioned manifests reject untrusted storage redirects and second CDN hops', async () => {
  for (const url of ['http://release-assets.githubusercontent.com/github-production-release-asset/1/a',
    cdn.replace('https://', 'https://user@'), cdn.replace('.com/', '.com.example.org/'),
    cdn.replace('github-production-release-asset', 'other'), 'https://github.com/other/repo']) {
    const { fetch, calls } = responses(redirect(), redirect(url))
    await assert.rejects(checkRelease({ current, publicKey, fetch }), /重定向/)
    assert.deepEqual(calls.map(c => c.url), [latest, manifestURL])
  }
  const { fetch, calls } = responses(redirect(), redirect(cdn), redirect(cdn))
  await assert.rejects(checkRelease({ current, publicKey, fetch }), /重定向/)
  assert.deepEqual(calls.map(c => c.url), [latest, manifestURL, cdn])
})

test('manifest size is bounded at 16 KiB with or without Content-Length', async () => {
  const limit = 16 * 1024
  const body = Buffer.from(JSON.stringify(manifest).padEnd(limit))
  const announced = length => new Response(body, { headers: { 'content-length': String(length) } })
  for (const response of [announced(limit), chunks(body.subarray(0, 7), body.subarray(7))]) {
    const { fetch, calls } = responses(redirect(), response)
    assert.deepEqual(await checkRelease({ current, publicKey, fetch }), manifest)
    assert.deepEqual(calls.map(c => c.url), [latest, manifestURL])
  }
  for (const [response, reason] of [
    [announced(limit + 1), /长度|大小/], [announced('invalid'), /长度/],
    [announced(limit - 1), /长度|大小|不完整/],
    [new Response(JSON.stringify(manifest), { headers: { 'content-length': String(limit) } }), /长度|不完整/],
    [chunks(body, Buffer.from(' ')), /大小|长度/],
  ]) {
    const { fetch } = responses(redirect(), response)
    await assert.rejects(checkRelease({ current, publicKey, fetch }), reason)
  }
})

test('a newer tag requires an available, valid manifest signed for that exact tag', async () => {
  for (const [response, reason] of [
    [new Response(null, { status: 404 }), /404/], [new Response('<html>'), /JSON/],
    [Response.json(null), /格式/], [Response.json([]), /格式/],
    [Response.json(signed('0.4.1')), /不一致|版本/],
    [Response.json({ ...manifest, size: manifest.size + 1 }), /签名/],
  ]) {
    const { fetch, calls } = responses(redirect(), response)
    await assert.rejects(checkRelease({ current, publicKey, fetch }), reason)
    assert.deepEqual(calls.map(c => c.url), [latest, manifestURL])
  }
})

test('friendly failures for GitHub limits, network errors and request timeout', async t => {
  for (const status of [403, 429]) {
    const { fetch } = responses(new Response(null, { status }))
    await assert.rejects(checkRelease({ current, publicKey, fetch }), new RegExp(`请求受限.*${status}`))
  }
  await assert.rejects(checkRelease({ current, publicKey, fetch: async () => { throw Error('network failure') } }), /网络/)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = checkRelease({ current, publicKey, fetch: () => new Promise(() => {}) })
  t.mock.timers.tick(31_000)
  await assert.rejects(pending, /超时/)
  const { fetch, calls } = responses(redirect(), new Response(new ReadableStream()))
  const reading = checkRelease({ current, publicKey, fetch })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.map(c => c.url), [latest, manifestURL])
  t.mock.timers.tick(31_000)
  await assert.rejects(reading, /超时/)
})

test('download streams binary chunks to a fresh file and reports throttled byte counts through completion', async t => {
  const dest = destination(t), progress = []
  t.mock.method(performance, 'now', () => 1000)
  const { fetch, calls } = responses(redirect(cdn), chunks(payload.subarray(0, 3), payload.subarray(3, 7), payload.subarray(7)))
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
    [redirect('https://example.org/untrusted'), /重定向/],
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
