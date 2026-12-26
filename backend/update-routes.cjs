'use strict'

const { fetchReleasePage, fetchRelease, checkDelta, verifyManifest, packageName, deltaName, isVersion, compareVersions } = require('./update-fetch.cjs')

const MAX_PAGES = 4
const MAX_MANIFESTS = 64

// The catalog is only a hint about which assets exist. Never follow asset or
// pagination URLs from it, or use unsigned sizes to choose a download.
async function listReleases({ fetch, signal } = {}) {
  const catalog = new Map()
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { rows, next } = await fetchReleasePage({ page, fetch, signal })
    for (const row of rows) {
      if (row?.draft || row?.prerelease || typeof row?.tag_name !== 'string' || !row.tag_name.startsWith('v')) continue
      const version = row.tag_name.slice(1)
      if (!isVersion(version) || catalog.has(version) || !Array.isArray(row.assets)) continue
      const names = new Set()
      for (const asset of row.assets) {
        if (typeof asset?.name === 'string' && (!asset.state || asset.state === 'uploaded')) names.add(asset.name)
      }
      if (!names.has('update.json')) continue
      const deltas = []
      for (const name of names) {
        const from = /^delta-v([\d.]+)\.json$/.exec(name)?.[1]
        if (isVersion(from) && compareVersions(from, version) < 0 && names.has(deltaName(version, from))) deltas.push(from)
      }
      catalog.set(version, { version, full: names.has(packageName(version)), deltas })
    }
    if (!next) break
  }
  return [...catalog.values()].sort((a, b) => compareVersions(b.version, a.version))
}

function noRoute(message) {
  return Object.assign(Error(message), { code: 'NO_UPDATE_ROUTE' })
}

async function planRoute({ catalog, current, target, publicKey, fetch, signal, allowBase = true, knownFull }) {
  signal?.throwIfAborted()
  if (!isVersion(current) || !isVersion(target)) throw Error('更新版本号无效')
  const local = allowBase && compareVersions(current, target) < 0 ? current : null
  // Deltas only move forward. Prune unreachable bases before looking up any
  // manifests, including chains that would need a nonexistent full ZIP.
  const reachable = new Map()
  if (local) reachable.set(local, null)
  const releases = catalog.filter(row => compareVersions(row.version, target) <= 0)
    .sort((a, b) => compareVersions(a.version, b.version))
  for (const { version, full, deltas } of releases) {
    if (version === local) continue
    const bases = deltas.filter(from => reachable.has(from) && compareVersions(from, version) < 0)
    if (full || bases.length) reachable.set(version, { full, bases })
  }
  const destination = reachable.get(target)
  if (!destination) throw noRoute(`没有可用于安装 v${target} 的完整包或增量更新路径`)

  const request = { publicKey, fetch, signal }
  const reuse = knownFull?.version === target && knownFull.from === undefined
  const full = reuse ? verifyManifest(knownFull, publicKey) : await fetchRelease({ ...request, version: target })
  let remaining = reuse ? MAX_MANIFESTS : MAX_MANIFESTS - 1
  let best, failure
  // Dijkstra in reverse. Finalizing a version loads its signed update.json
  // once, then authenticates each incoming delta against that exact hash.
  const pending = new Map([[target, { cost: 0 }]])
  const visited = new Set()
  while (pending.size && remaining > 0) {
    let version, route
    for (const [key, candidate] of pending) {
      if (!route || candidate.cost < route.cost) { version = key; route = candidate }
    }
    if (best && route.cost >= best.cost) break
    pending.delete(version)
    visited.add(version)
    const release = reachable.get(version)
    let manifest = full
    if (version !== target) {
      remaining--
      try {
        manifest = await fetchRelease({ ...request, version })
      } catch (error) {
        if (signal?.aborted) throw error
        failure ??= error
        continue
      }
    }
    if (release.full && (!best || route.cost + manifest.size < best.cost)) {
      best = { cost: route.cost + manifest.size, manifest, next: route }
    }
    for (const from of release.bases) {
      if (!remaining) break
      const previous = pending.get(from)
      if (visited.has(from) || (previous && previous.cost <= route.cost)) continue
      remaining--
      let delta
      try {
        delta = await checkDelta({ ...request, current: from, full: manifest, requireSmaller: release.full })
      } catch (error) {
        if (signal?.aborted) throw error
        failure ??= error
        continue
      }
      if (!delta) continue
      const cost = route.cost + delta.size
      if ((best && cost >= best.cost) || (previous && cost >= previous.cost)) continue
      const candidate = { cost, manifest: delta, next: route }
      if (from === local) best = candidate
      else pending.set(from, candidate)
    }
  }
  if (!best) {
    if (!remaining) throw noRoute('更新路径超出清单请求数量限制')
    throw noRoute(failure?.message ?? `找不到可验证的 v${target} 增量更新路径`)
  }
  const steps = []
  for (let step = best; step.manifest; step = step.next) steps.push(step.manifest)
  return { full, steps, hasFull: destination.full, ...(failure&&steps[0]===full?{warning:failure.message}:{}) }
}

module.exports = { listReleases, planRoute }
