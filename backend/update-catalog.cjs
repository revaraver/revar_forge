'use strict'
const fs = require('node:fs')
const { join } = require('node:path')
const { randomUUID } = require('node:crypto')
const { latestRelease, fetchCatalog, MAX_CATALOG, isVersion, compareVersions, verifySignature } = require('./update-fetch.cjs')

// Assets published before versions.json. The signed app supplies this initial
// index. Every selected package and patch still requires its own signature.
const bridges = ['0.3.2', '0.3.3', '0.3.4', '0.3.5', '0.3.6', '0.3.7', '0.3.8']
const bundled = [
  { version: '0.4.0', full: true, deltas: bridges },
  ...bridges.map((version, i) => ({ version, full: i <= 3, deltas: i ? bridges.slice(0, i) : ['0.3.1'] })).reverse(),
  { version: '0.3.1', full: true, deltas: [] },
  { version: '0.3.0', full: true, deltas: [] }
]

function catalogBytes({ version, rows }) {
  return Buffer.from(JSON.stringify(['forge-versions-v1', version, rows.map(r => [r.version, r.full, r.deltas])]))
}

function verifyCatalog(index, key, expected) {
  const invalid = () => Error('正式版本目录格式无效，请刷新列表')
  if (!index || Object.keys(index).length !== 3 || !isVersion(index.version) || !Array.isArray(index.rows) ||
      !index.rows.length || index.rows[0]?.version !== index.version) throw invalid()
  if (expected && index.version !== expected) throw Error('版本目录与正式版标签不一致，请刷新列表')
  const seen = new Set()
  let last
  for (let i = index.rows.length - 1; i >= 0; i--) {
    const row = index.rows[i]
    if (!row || Object.keys(row).length !== 3 || !isVersion(row.version) || typeof row.full !== 'boolean' ||
        !Array.isArray(row.deltas) || (!row.full && !row.deltas.length) || (last && compareVersions(last, row.version) >= 0)) throw invalid()
    let previous
    for (const base of row.deltas) {
      if (!seen.has(base) || (previous && compareVersions(previous, base) >= 0)) throw invalid()
      previous = base
    }
    seen.add(row.version)
    last = row.version
  }
  verifySignature(index.signature, key, catalogBytes(index))
  return index
}

function readCache(file, key) {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > MAX_CATALOG) return
    return verifyCatalog(JSON.parse(fs.readFileSync(file, 'utf8')), key)
  } catch { /* Discard unreadable or untrusted cache entries. */ }
}

function saveCache(file, index) {
  const tmp = file + '.' + randomUUID()
  try {
    fs.writeFileSync(tmp, JSON.stringify(index), { flag: 'wx', mode: 0o600 })
    fs.renameSync(tmp, file)
  } finally { fs.rmSync(tmp, { force: true }) }
}

async function listReleases({ version, fetch, signal, publicKey, dataDir, onFallback }) {
  signal?.throwIfAborted()
  if (version && bundled.some(row => row.version === version)) return bundled
  const file = join(dataDir, 'client-versions.json')
  const cached = readCache(file, publicKey)
  const timeout = AbortSignal.timeout(6000)
  const request = { fetch, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
  try {
    const latest = version ?? await latestRelease(request)
    if (!latest) throw Error('未找到最新正式版')
    if (latest === bundled[0].version) return bundled
    const index = verifyCatalog(await fetchCatalog({ ...request, version: latest }), publicKey, latest)
    if (!cached || compareVersions(latest, cached.version) > 0 || latest === cached.version && index.signature !== cached.signature) {
      try { saveCache(file, index) } catch { onFallback?.('已取得最新版本列表，但无法保存缓存，请检查数据目录的写入权限。') }
    }
    return index.rows
  } catch (error) {
    signal?.throwIfAborted()
    // A stale list is useful for browsing, but cannot invent an upgrade path.
    const rows = cached?.rows ?? bundled
    const reason = timeout.aborted ? '获取版本目录超时，请重试' : error.message
    if (version && !rows.some(row => row.version === version)) throw Error(reason)
    onFallback?.(`${reason}。正在显示${cached ? '已验签的缓存' : '内置'}目录（截至 v${rows[0].version}）。`)
    return rows
  }
}

module.exports = { bundled, catalogBytes, verifyCatalog, listReleases }
