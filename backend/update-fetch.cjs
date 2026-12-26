'use strict'

const fs = require('node:fs/promises')
const { createHash, createPublicKey, KeyObject, verify } = require('node:crypto')

const REPO = 'revaraver/revar_forge'
const RELEASES = `https://github.com/${REPO}/releases`
const LATEST = `${RELEASES}/latest/download/update.json`
const MAX_MANIFEST = 16 * 1024
const MAX_PACKAGE = 2 * 1024 ** 3 // GitHub's per-asset limit
const packageName = version => `revar_forge-v${version}-windows-x64.zip`
const assetURL = (version, file) => `${RELEASES}/download/v${version}/${file}`

function isVersion(version) {
  return typeof version === 'string' && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)
}

function versionParts(version) {
  if (!isVersion(version)) {
    throw Error('版本号无效，应为 x.y.z 格式的正式版本')
  }
  return version.split('.')
}

function nightlyBase(version) {
  const match = typeof version === 'string' && /^(\d+\.\d+\.\d+)-nightly\.([1-9]\d{0,14})$/.exec(version)
  if (!match || !isVersion(match[1])) return null
  const [major, minor, patch] = match[1].split('.')
  if (patch === '0' || patch.length > 15) return null
  return `${major}.${minor}.${Number(patch) - 1}`
}

function compareVersions(a, b) {
  const parts = v => nightlyBase(v) ? v.replace('-nightly.', '.').split('.') : versionParts(v)
  const left = parts(a), right = parts(b)
  for (let i = 0; i < 4; i++) {
    const x = left[i], y = right[i]
    if (x === y) continue
    if (x === undefined || y === undefined) return x === undefined ? 1 : -1
    if (x.length !== y.length) return x.length > y.length ? 1 : -1
    return x > y ? 1 : -1
  }
  return 0
}

const deltaName = (version, from) => `revar_forge-v${version}-from-v${from}-windows-x64.delta`
const deltaIndex = from => `delta-v${from}.json`

// update.json stays byte-compatible with older clients. The separate signature
// also binds a delta to its base, the full release and the reconstructed tree.
function signedBytes({version, file, size, sha256, from, fullSha256, tree, notes}) {
  const fields = [version, file, size, sha256]
  if (notes !== undefined && from === undefined) return Buffer.from(JSON.stringify(['forge-release-v2', ...fields, notes]))
  return Buffer.from(JSON.stringify(from === undefined ? fields : ['forge-delta-v1', from, fullSha256, tree, ...fields]))
}

function hasNotes(m) {
  if (m?.notes === undefined) return false
  if (typeof m.notes !== 'string' || !m.notes.trim() || /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(m.notes) ||
      Buffer.byteLength(JSON.stringify(m.notes)) > 12 * 1024) throw Error('更新说明格式无效，请联系发布者重新生成签名清单')
  return true
}

function verifyManifest(manifest, publicKey) {
  const delta = manifest?.from !== undefined
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || Object.keys(manifest).length !== (delta ? 8 : hasNotes(manifest) ? 6 : 5)) {
    throw Error('更新清单格式无效')
  }
  const { version, file, from, fullSha256, tree } = manifest
  versionParts(version)
  if (delta && (!isVersion(from) || compareVersions(from, version) >= 0 || ![fullSha256, tree].every(v=>typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)))) {
    throw Error('增量更新清单格式无效')
  }
  if (file !== (delta ? deltaName(version, from) : packageName(version))) throw Error('更新包文件名与版本不匹配')
  return authenticate(manifest, publicKey, signedBytes(manifest))
}

function authenticate(manifest, publicKey, message) {
  const { size, sha256, signature } = manifest
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_PACKAGE) throw Error('更新包大小无效')
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw Error('更新包 SHA-256 格式无效')
  verifySignature(signature, publicKey, message)
  return manifest
}

function verifySignature(signature, publicKey, message) {
  if (typeof signature !== 'string' || signature.length !== 88) throw Error('更新清单签名格式无效')
  const bytes = Buffer.from(signature, 'base64')
  if (bytes.length !== 64 || bytes.toString('base64') !== signature) throw Error('更新清单签名格式无效')
  let key
  try {
    key = publicKey instanceof KeyObject ? publicKey : createPublicKey(publicKey)
  } catch {
    throw Error('更新签名公钥无效')
  }
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') throw Error('更新签名公钥必须为 Ed25519')
  if (!verify(null, message, key, bytes)) throw Error('更新清单签名验证失败，已停止更新')
}

const BASE_FILE = 'nightly-base.delta'
const NIGHTLY = `${RELEASES}/download/nightly/`
function nightlyBytes({version, from, file, size, sha256, baseSha256, baseSize, commit, notes}) {
  const fields = [version, from, file, size, sha256, baseSha256, baseSize, commit]
  return Buffer.from(JSON.stringify(notes === undefined ? ['forge-nightly-v1', ...fields] : ['forge-nightly-v2', ...fields, notes]))
}
const baseBytes = ({version, file, size, sha256}) =>
  Buffer.from(JSON.stringify(['forge-nightly-base-v1', version, file, size, sha256]))

function verifyNightly(m, key = require('./nightly-key.cjs')) {
  if (!m || Object.keys(m).length !== (hasNotes(m) ? 10 : 9) || !isVersion(m.from) || nightlyBase(m.version) !== m.from ||
      m.file !== `revar_forge-v${m.version}-windows-x64.delta` ||
      !Number.isSafeInteger(m.baseSize) || m.baseSize <= 0 || m.baseSize > MAX_PACKAGE ||
      typeof m.baseSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(m.baseSha256) ||
      typeof m.commit !== 'string' || !/^[a-f0-9]{40}$/.test(m.commit)) throw Error('Nightly 版本或基线清单无效')
  return authenticate(m, key, nightlyBytes(m))
}

function verifyBase(m, key) {
  if (!m || Object.keys(m).length !== 5 || !isVersion(m.version) || m.file !== BASE_FILE) throw Error('正式基线清单无效')
  return authenticate(m, key, baseBytes(m))
}

function verifyStep(m, publicKey, nightlyKey) {
  if (m?.file === BASE_FILE) return verifyBase(m, publicKey)
  return nightlyBase(m?.version) ? verifyNightly(m, nightlyKey) : verifyManifest(m, publicKey)
}

async function fetchNightly({fetch = globalThis.fetch, signal, nightlyKey} = {}) {
  const m = await receive(NIGHTLY + 'nightly-v2.json', {fetch, signal, optional:true})
  if (m && !hasNotes(m)) throw Error('Nightly 清单缺少更新说明，请稍后重新检查')
  return m && verifyNightly(m, nightlyKey)
}

async function fetchNightlyBase({version, fetch = globalThis.fetch, signal, publicKey}) {
  versionParts(version)
  const m = await receive(assetURL(version, 'nightly-base.json'), {fetch, signal})
  if (verifyBase(m, publicKey).version !== version) throw Error('正式基线版本不匹配')
  return m
}

// The public latest asset link resolves to a tag on this repository. Rebuild
// its URL from the numeric version before issuing any request to that tag.
function latestVersion(location) {
  const version = location?.match(/\/v(\d+\.\d+\.\d+)\/update\.json$/)?.[1]
  if (!version || location !== assetURL(version, 'update.json')) throw Error('GitHub 最新版本重定向地址不受信任')
  versionParts(version)
  return version
}

// A versioned release asset can redirect once, only to GitHub's asset CDN.
function releaseRedirect(location) {
  if (!location || !/^https:\/\/(?:release-assets|objects)\.githubusercontent\.com\/github-production-release-asset(?:-[0-9a-f]+)?\/\d+\/[\da-f-]+(?:\?[^#\s]*)?$/.test(location)) {
    throw Error('GitHub 更新文件的重定向地址不受信任')
  }
  return location
}

// Electron's net.fetch rejects manual redirects before exposing Location.
// Only the asset endpoint may redirect. Read that hop with net.request so
// receive() can validate the destination before making a separate CDN request.
function desktopFetch(net, url, options) {
  if (url.startsWith('https://release-assets.githubusercontent.com/') || url.startsWith('https://objects.githubusercontent.com/')) {
    return net.fetch(url, { ...options, redirect:'error' })
  }
  return new Promise((resolve, reject) => {
    const {signal, headers} = options
    signal.throwIfAborted()
    const request = net.request({url, headers, credentials:'omit', redirect:'manual', bypassCustomProtocolHandlers:true})
    const abort = () => { request.abort(); reject(signal.reason) }
    signal.addEventListener('abort', abort, {once:true})
    request.once('close', () => signal.removeEventListener('abort', abort))
    request.on('error', reject)
    request.once('redirect', (status, method, location) => {
      resolve(new Response(null, { status, headers:{location} }))
    })
    request.once('response', response => {
      const headers = new Headers()
      for (const [key, value] of Object.entries(response.headers)) headers.set(key, String(value))
      // Rejecting a status or size cancels the reader before Electron drains
      // its queued data/end events. Detach the writers before aborting the request.
      let detach
      const body = new ReadableStream({
        start(controller) {
          const data = chunk => { controller.enqueue(chunk); if (controller.desiredSize <= 0) response.pause() }
          const end = () => { detach(); controller.close() }
          const fail = error => { detach(); controller.error(error) }
          detach = () => {
            response.off('data', data)
            response.off('end', end)
          }
          response.on('data', data)
          response.once('end', end)
          response.once('error', fail)
          response.once('aborted', () => fail(networkError()))
        },
        pull() { response.resume() },
        cancel() { detach(); request.abort() }
      })
      resolve({status:response.statusCode, headers, body})
    })
    request.end()
  })
}

function networkError() {
  return Error('无法从 GitHub 获取更新，请检查网络或代理设置后重试')
}

async function receive(url, { fetch, signal, optional, catalog }, size = MAX_MANIFEST, write) {
  const latest = url === LATEST
  const timeout = new AbortController()
  const stop = signal ? AbortSignal.any([timeout.signal, signal]) : timeout.signal
  const options = {
    signal: stop, credentials: 'omit', redirect: 'manual', referrerPolicy: 'no-referrer',
    cache: 'no-store', bypassCustomProtocolHandlers: true,
    headers: { 'User-Agent': 'revar_forge', Accept: 'application/octet-stream' },
  }
  const idle = setTimeout(() => timeout.abort(), 30_000)
  const deadline = write && setTimeout(() => timeout.abort(), 60 * 60_000)
  let reader, abort
  const cancel = () => { reader?.cancel().catch(() => {}) }
  // The injected transport may still be waiting for headers or a body read.
  const interrupted = new Promise((_, reject) => {
    abort = () => { cancel(); reject(stop.reason) }
  })
  stop.addEventListener('abort', abort, { once: true })
  try {
    stop.throwIfAborted()
    let response
    for (let hop = 0; ; hop++) {
      try {
        response = await Promise.race([fetch(url, options), interrupted])
      } catch {
        throw networkError()
      }
      reader = response.body?.getReader()
      stop.throwIfAborted()
      // Electron's net.fetch can leave Response.url empty.
      if (response.redirected || (response.url && response.url !== url)) throw Error('GitHub 更新来源不受信任')
      if (![301, 302, 303, 307, 308].includes(response.status)) break
      if (latest && response.status === 302) return latestVersion(response.headers.get('location'))
      if (latest || hop) throw Error('GitHub 返回了意外的重定向')
      url = releaseRedirect(response.headers.get('location'))
      cancel()
      reader = null
    }
    if ((latest || optional) && response.status === 404) return null
    if (response.status === 403 || response.status === 429) throw Error(`GitHub 请求受限（HTTP ${response.status}），请稍后重试`)
    if (latest && response.status === 200) throw Error('GitHub 未返回正式版本重定向')
    if (response.status !== 200 || !reader) throw Error(`GitHub 更新请求失败（HTTP ${response.status}），请稍后重试`)

    const label = write ? '更新包' : catalog ? '版本列表' : '更新清单'
    const length = response.headers.get('content-length')
    // Content-Length counts encoded bytes. The stream returned by fetch is decoded.
    const encoded = response.headers.has('content-encoding')
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > size ||
        (write && !encoded && Number(length) !== size))) {
      throw Error(`${label}响应长度异常`)
    }
    const decoder = !write && new TextDecoder('utf-8', { fatal: true })
    let text = '', received = 0
    for (;;) {
      const { value, done } = await reader.read().catch(() => { throw networkError() })
      stop.throwIfAborted()
      if (done) break
      if (!value.byteLength) continue
      received += value.byteLength
      if (received > size) throw Error(`${label}超出大小限制`)
      if (write) {
        idle.refresh()
        await write(value, received)
        stop.throwIfAborted()
      } else {
        try {
          text += decoder.decode(value, { stream: true })
        } catch {
          throw Error(`GitHub 返回的${label}不是有效的 UTF-8`)
        }
      }
    }
    reader = null
    if ((write && received !== size) || (length !== null && !encoded && received !== Number(length))) {
      throw Error(`${label}下载不完整，请重试`)
    }
    if (write) return
    let result
    try {
      result = JSON.parse(text + decoder.decode())
    } catch {
      throw Error(`GitHub 返回的${label}不是有效的 JSON`)
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error(`${label}格式无效`)
    return result
  } catch (error) {
    if (signal?.aborted) throw new DOMException('已取消更新', 'AbortError')
    if (timeout.signal.aborted) throw Error('从 GitHub 获取更新超时，请检查网络后重试')
    throw error
  } finally {
    clearTimeout(idle)
    clearTimeout(deadline)
    stop.removeEventListener('abort', abort)
    cancel()
  }
}

const MAX_CATALOG = 512 * 1024
function latestRelease({ fetch = globalThis.fetch, signal }) {
  return receive(LATEST, { fetch, signal })
}

function fetchCatalog({ version, fetch = globalThis.fetch, signal }) {
  versionParts(version)
  return receive(assetURL(version, 'versions.json'), { fetch, signal, catalog: true }, MAX_CATALOG)
}

const historyName = version => `history-v${version}.json`
function fetchHistory({version, fetch = globalThis.fetch, signal}) {
  const nightly = nightlyBase(version)
  if (!nightly) versionParts(version)
  const name = historyName(version)
  const url = nightly ? NIGHTLY + name : assetURL(version, name)
  return receive(url, {fetch, signal, optional:true}, 8 * 1024 * 1024)
}

async function checkRelease({ current, publicKey, fetch = globalThis.fetch, signal }) {
  versionParts(current)
  const version = await latestRelease({ fetch, signal })
  if (!version || compareVersions(version, current) <= 0) return null
  return fetchRelease({ version, publicKey, fetch, signal })
}

async function fetchRelease({ version, publicKey, fetch = globalThis.fetch, signal }) {
  versionParts(version)
  const modern = compareVersions(version, '0.4.1') >= 0
  const manifest = await receive(assetURL(version, modern ? 'update-v2.json' : 'update.json'), { fetch, signal })
  verifyManifest(manifest, publicKey)
  if (modern && !hasNotes(manifest)) throw Error('正式版清单缺少更新说明，请稍后重新检查')
  if (manifest.version !== version || manifest.from !== undefined) throw Error('更新清单与 GitHub 发布版本不一致')
  return manifest
}

async function checkDelta({current, full, publicKey, fetch = globalThis.fetch, signal, requireSmaller = true}) {
  versionParts(current)
  versionParts(full.version)
  const delta = await receive(assetURL(full.version, deltaIndex(current)), {fetch, signal, optional:true})
  if (delta === null) return null
  verifyManifest(delta, publicKey)
  if (delta.from !== current || delta.version !== full.version || delta.fullSha256 !== full.sha256) {
    throw Error('增量包与本机或目标版本不匹配')
  }
  return !requireSmaller || delta.size < full.size ? delta : null
}

async function downloadRelease({ manifest, publicKey, nightlyKey, dest, fetch = globalThis.fetch, signal, onProgress, base = false }) {
  const m = verifyStep(manifest, publicKey, nightlyKey)
  const nightly = nightlyBase(m.version)
  if (base && !nightly) throw Error('缺少 Nightly 的正式基线')
  const url = base ? assetURL(m.from, BASE_FILE) : nightly ? NIGHTLY + m.file : assetURL(m.version, m.file)
  const size = base ? m.baseSize : m.size, sha256 = base ? m.baseSha256 : m.sha256
  const hash = createHash('sha256')
  const output = await fs.open(dest, 'wx', 0o600)
  try {
    try {
      let last = -Infinity
      await receive(url, { fetch, signal }, size, async (chunk, received) => {
        hash.update(chunk)
        await output.writeFile(chunk)
        if (!onProgress || received === size) return
        const now = performance.now()
        if (now - last >= 200) {
          last = now
          onProgress(received)
        }
      })
    } finally {
      await output.close()
    }
    if (hash.digest('hex') !== sha256) throw Error('更新包 SHA-256 校验失败，已停止更新')
    if (signal?.aborted) throw new DOMException('已取消更新', 'AbortError')
    onProgress?.(size)
  } catch (error) {
    await fs.rm(dest, { force: true })
    throw error
  }
}

module.exports = { checkRelease, fetchRelease, latestRelease, fetchCatalog, fetchHistory, historyName, MAX_CATALOG, verifySignature, checkDelta, downloadRelease, verifyManifest,
  isVersion, compareVersions, desktopFetch, signedBytes, packageName, deltaName, deltaIndex,
  nightlyBase, nightlyBytes, verifyNightly, baseBytes, verifyBase, BASE_FILE, verifyStep, fetchNightly, fetchNightlyBase }
