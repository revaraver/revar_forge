'use strict'
const { compareVersions, isVersion, nightlyBase, verifySignature, fetchHistory, historyName } = require('./update-fetch.cjs')

// This is the first preview on the new Stable baseline, and the last one
// published with only a single signed note. Its number survives the cutover.
const LAST_LEGACY_NIGHTLY = '0.5.1-nightly.5'
const clipped = '\n…（完整说明见累计更新）'
function manifestNotes(body) {
  if (Buffer.byteLength(JSON.stringify(body)) <= 12 * 1024) return body
  // Keep the v2 manifest compatible with clients limited to 12 KiB of JSON.
  let end = 0, count = 0
  for (const char of body) {
    if (count++ === 2800) break
    end += char.length
  }
  return body.slice(0,end).trimEnd() + clipped
}

const historyBytes = ({version, sha256, entries}) => Buffer.from(JSON.stringify([
  'forge-history-v1', version, sha256, entries.map(({version, body}) => [version, body])
]))

function verifyHistory(index, key, manifest) {
  const invalid = () => Error('更新历史与目标版本不一致')
  if (!index || index.version !== manifest.version || index.sha256 !== manifest.sha256 ||
      !Array.isArray(index.entries) || index.entries[0]?.version !== manifest.version) throw invalid()
  const base = nightlyBase(index.version)
  let previous
  for (const entry of index.entries) {
    if (!entry || typeof entry.body !== 'string' || !entry.body.trim() ||
        (base ? nightlyBase(entry.version) !== base : !isVersion(entry.version)) ||
        (previous && compareVersions(previous, entry.version) <= 0)) throw invalid()
    previous = entry.version
  }
  verifySignature(index.signature, key, historyBytes(index))
  return index
}

// Retain the wording from the newest release. Ignore list markers and commit
// prefixes when comparing a Stable summary with already installed previews.
function uniqueChanges(entries, installed) {
  const seen = new Set()
  function keep(line) {
    const text = line.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '')
      .replace(/^[a-z]+(?:\([^)]+\))?!?:\s+/i, '').replace(/\s+/g, ' ').replace(/[。.]$/, '')
    if (!text) return true
    if (seen.has(text)) return false
    seen.add(text)
    return true
  }
  for (const {body} of installed) for (const line of body.split('\n')) keep(line)
  const result = []
  for (const {version, body} of entries) {
    const text = body.split('\n').filter(keep).join('\n').trim()
    if (text) result.push({version, body:text})
  }
  return result
}

// The download route can bypass releases (or start with a full ZIP). Its
// manifests are not the list of changes between the installed and target versions.
async function updateNotes({current, installed, target, stable, catalog, fetch, signal, publicKey, nightlyKey}) {
  const {version, notes:body} = target
  const single = {version, body, signed:!!body}
  if (!body || compareVersions(version, current) <= 0) return single
  const base = nightlyBase(version)
  const entries = []
  let incomplete = false
  async function append(manifest, key, needed, expected) {
    if (needed) {
      try {
        const index = await fetchHistory({version:manifest.version, fetch, signal})
        const rows = verifyHistory(index, key, manifest).entries.filter(row => compareVersions(row.version, current) > 0)
        if (manifestNotes(rows[0].body) !== manifest.notes ||
            (expected && (rows.length !== expected.size || rows.some(r => !expected.has(r.version))))) {
          throw Error('更新历史缺少版本')
        }
        for (const row of rows) entries.push({version:row.version, body:row.body})
        return
      } catch {
        if (signal.aborted && signal.reason?.name !== 'TimeoutError') signal.throwIfAborted()
        incomplete = true
      }
    }
    entries.push({version:manifest.version, body:manifest.notes})
  }
  if (base) {
    const last = nightlyBase(current) === base ? Number(current.split('-nightly.')[1]) : 0
    const number = Number(version.split('-nightly.')[1])
    // Versions published before the first signed history contain just one note.
    const supported = compareVersions(version, LAST_LEGACY_NIGHTLY) > 0
    const truncated = body.endsWith(clipped)
    await append(target, nightlyKey || require('./nightly-key.cjs'), truncated || (supported && number > last + 1))
  }
  if (stable?.notes && compareVersions(stable.version, current) > 0) {
    const expected = new Set(catalog?.map(r => r.version).filter(v =>
      compareVersions(v, current) > 0 && compareVersions(v, stable.version) <= 0))
    await append(stable, publicKey, !!base || expected.size > 1, expected)
  }
  if (entries.length === 1 && !installed.length) {
    single.body = entries[0].body
    return incomplete ? {...single, incomplete} : single
  }
  const changes = uniqueChanges(entries, installed)
  return {...single, entries:changes, ...(incomplete && {incomplete})}
}

module.exports = { LAST_LEGACY_NIGHTLY, manifestNotes, historyName, historyBytes, verifyHistory, updateNotes }
