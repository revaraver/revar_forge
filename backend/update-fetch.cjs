'use strict'

const fs = require('node:fs/promises')
const { createHash, createPublicKey, KeyObject, verify } = require('node:crypto')

const REPO = 'revaraver/revar_forge'
const LATEST = `https://api.github.com/repos/${REPO}/releases/latest`
const MAX_RELEASE = 1024 * 1024
const MAX_MANIFEST = 16 * 1024
const MAX_PACKAGE = 2 * 1024 ** 3 // GitHub's per-asset limit
const packageName = version => `revar_forge-v${version}-windows-x64.zip`
const assetURL = (version, file) => `https://github.com/${REPO}/releases/download/v${version}/${file}`

function versionParts(version) {
  if (typeof version !== 'string' || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) {
    throw Error('版本号无效，应为 x.y.z 格式的正式版本')
  }
  return version.split('.')
}

function compareVersions(a, b) {
  const left = versionParts(a), right = versionParts(b)
  for (let i = 0; i < 3; i++) {
    const x = left[i], y = right[i]
    if (x.length !== y.length) return x.length > y.length ? 1 : -1
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

function verifyManifest(manifest, publicKey) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || Object.keys(manifest).length !== 5) {
    throw Error('更新清单格式无效')
  }
  const { version, file, size, sha256, signature } = manifest
  versionParts(version)
  if (file !== packageName(version)) throw Error('更新包文件名与版本不匹配')
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_PACKAGE) throw Error('更新包大小无效')
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw Error('更新包 SHA-256 格式无效')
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
  const message = Buffer.from(JSON.stringify([version, file, size, sha256]))
  if (!verify(null, message, key, bytes)) throw Error('更新清单签名验证失败，已停止更新')
  return manifest
}

// GitHub sends release assets to a signed CDN URL. Never follow an API redirect,
// a second hop, or a URL outside GitHub's release asset storage.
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
  if (url === LATEST || url.startsWith('https://release-assets.githubusercontent.com/') || url.startsWith('https://objects.githubusercontent.com/')) {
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
      const body = new ReadableStream({
        start(controller) {
          response.on('data', data => { controller.enqueue(data); if (controller.desiredSize <= 0) response.pause() })
          response.once('end', () => controller.close())
          response.once('error', error => controller.error(error))
          response.once('aborted', () => controller.error(networkError()))
        },
        pull() { response.resume() },
        cancel() { request.abort() }
      })
      resolve({status:response.statusCode, headers, body})
    })
    request.end()
  })
}

function networkError() {
  return Error('无法从 GitHub 获取更新，请检查网络或代理设置后重试')
}

async function receive(url, { fetch, signal }, size, write) {
  const api = url === LATEST
  const timeout = new AbortController()
  const stop = signal ? AbortSignal.any([timeout.signal, signal]) : timeout.signal
  const options = {
    signal: stop, credentials: 'omit', redirect: 'manual', referrerPolicy: 'no-referrer',
    cache: 'no-store', bypassCustomProtocolHandlers: true,
    headers: { 'User-Agent': 'revar_forge', Accept: api ? 'application/vnd.github+json' : 'application/octet-stream' },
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
      if (api || hop) throw Error('GitHub 返回了意外的重定向')
      url = releaseRedirect(response.headers.get('location'))
      cancel()
      reader = null
    }
    if (api && response.status === 404) return null
    if (response.status === 403 || response.status === 429) throw Error(`GitHub 请求受限（HTTP ${response.status}），请稍后重试`)
    if (response.status !== 200 || !reader) throw Error(`GitHub 更新请求失败（HTTP ${response.status}），请稍后重试`)

    const label = write ? '更新包' : api ? '版本信息' : '更新清单'
    const length = response.headers.get('content-length')
    const limit = api ? MAX_RELEASE : size
    // Content-Length counts encoded bytes. The stream returned by fetch is decoded.
    const encoded = response.headers.has('content-encoding')
    const wireLimit = encoded && !write && !api ? MAX_MANIFEST : limit
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > wireLimit ||
        (!api && !encoded && Number(length) !== size))) {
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
      if (received > limit) throw Error(`${label}超出大小限制`)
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
    if ((!api && received !== size) || (length !== null && !encoded && received !== Number(length))) {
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

function assetSize(assets, version, file, limit) {
  const matches = assets.filter(asset => asset?.name === file)
  const asset = matches[0]
  if (matches.length !== 1 || asset.browser_download_url !== assetURL(version, file) ||
      !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > limit) {
    throw Error(`GitHub 发布文件缺失或信息异常：${file}`)
  }
  return asset.size
}

async function checkRelease({ current, publicKey, fetch = globalThis.fetch, signal }) {
  versionParts(current)
  const request = { fetch, signal }
  const release = await receive(LATEST, request)
  if (!release || release.draft === true || release.prerelease === true) return null
  if (release.draft !== false || release.prerelease !== false || typeof release.tag_name !== 'string' || !release.tag_name.startsWith('v')) {
    throw Error('GitHub 正式版本信息无效')
  }
  const version = release.tag_name.slice(1)
  if (compareVersions(version, current) <= 0) return null
  if (!Array.isArray(release.assets)) throw Error('GitHub 发布文件列表无效')
  const jsonSize = assetSize(release.assets, version, 'update.json', MAX_MANIFEST)
  const zipSize = assetSize(release.assets, version, packageName(version), MAX_PACKAGE)
  const manifest = await receive(assetURL(version, 'update.json'), request, jsonSize)
  verifyManifest(manifest, publicKey)
  if (manifest.version !== version || manifest.size !== zipSize) throw Error('更新清单与 GitHub 发布版本或文件大小不一致')
  return manifest
}

async function downloadRelease({ manifest, publicKey, dest, fetch = globalThis.fetch, signal, onProgress }) {
  const { version, file, size, sha256 } = verifyManifest(manifest, publicKey)
  const hash = createHash('sha256')
  const output = await fs.open(dest, 'wx', 0o600)
  try {
    try {
      let last = -Infinity
      await receive(assetURL(version, file), { fetch, signal }, size, async (chunk, received) => {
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

module.exports = { checkRelease, downloadRelease, verifyManifest, compareVersions, desktopFetch }
