'use strict'

const { withHistoryFile } = require('./sql-history-reader.cjs')
const { Worker, parentPort, workerData } = require('node:worker_threads')

const visible = v => v && !v.hidden && !v.redacted && !v.synthetic && v.display !== false

function milliseconds(value) {
  if (typeof value === 'string' && value.trim()) value = Number.isFinite(+value) ? +value : Date.parse(value)
  if (Number.isFinite(value)) return value
}

// Journal entries follow their parents. Walking backwards only needs the ID
// of the next ancestor. Missing parentId means a linear (v1) journal, whereas
// an explicit null ends the branch, even if other roots precede it.
async function scan(handle, size) {
  let wanted
  const parts = []
  while (size > 0) {
    const length = Math.min(size, 64 * 1024)
    const block = Buffer.allocUnsafe(length)
    size -= length
    if ((await handle.read(block, 0, length, size)).bytesRead !== length) return // file replaced or truncated
    let end = length
    while (end > 0) {
      const start = block.lastIndexOf(10, end - 1) + 1
      if (!start && size) {
        parts.push(block.subarray(0, end))
        break
      }
      // Join a split line just once, before decoding any UTF-8 characters.
      let line = block.subarray(start, end)
      end = start - 1
      if (parts.length) {
        parts.push(line)
        line = Buffer.concat(parts.reverse())
        parts.length = 0
      }
      if (!line.length) continue
      let entry
      try { entry = JSON.parse(line.toString()) } catch { continue } // incomplete append
      if (!entry?.type || entry.type === 'session' || entry.type === 'title') continue
      if (wanted !== undefined && entry.id !== wanted) continue
      const m = entry.message
      if (entry.type === 'message' && m?.role === 'user' && m.attribution !== 'agent' &&
          visible(entry) && visible(m) && (!Array.isArray(m.content) || m.content.some(visible))) {
        return milliseconds(m.timestamp) ?? milliseconds(entry.timestamp) ?? null
      }
      wanted = entry.parentId
      if (wanted === null) return null
    }
  }
  return null
}

async function readTime({file, size, updated, changed, legacyAgent}) {
  try {
    return await withHistoryFile(file, legacyAgent && {agent:legacyAgent}, async handle => {
      if (legacyAgent || process.env.FORGE_SQL_PRIMARY==='1') {
        const stat = await handle.stat()
        if (stat.size !== size || ((legacyAgent || updated != null) && stat.mtimeMs !== updated) ||
            ((legacyAgent || changed != null) && stat.ctimeMs !== changed)) return
      }
      return scan(handle, size)
    })
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'EPERM', 'EBUSY'].includes(error.code)) throw error
  }
}

// One worker per cold batch keeps large JSON lines off the desktop event loop.
// Keep descriptor usage bounded even when sorting thousands of journals.
if (parentPort && workerData?.promptFiles) {
  async function run() {
    const times = []
    for (const row of workerData.promptFiles) times.push(await readTime(row))
    parentPort.postMessage(times)
  }
  run()
}

function readTimes(rows) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, {workerData: {promptFiles:rows}})
    let times
    worker.once('message', values => { times = values })
    worker.once('error', reject)
    worker.once('exit', code => {
      if (code || !times) reject(Error('会话提示词时间读取进程已退出'))
      else resolve(times)
    })
  })
}

const caches = new Map()
let pending = Promise.resolve()

async function collect(rows, ids) {
  const requested = new Set(ids), next = new Map(), missing = [], result = []
  for (const {file, id, size, updated, changed, source = 'omp', legacyAgent} of rows) {
    const legacy = source === 'omp-legacy'
    if (typeof id !== 'string' || legacy !== id.startsWith('legacy:') || (legacy && !legacyAgent)) continue
    if (!next.has(source)) next.set(source, new Map())
    const saved = caches.get(source)?.get(file)
    const hit = saved && saved.id === id && saved.size === size && saved.updated === updated && saved.changed === changed
    if (hit) next.get(source).set(file, saved)
    if (!requested.delete(id)) continue
    if (!hit) missing.push({file, id, size, updated, changed, source, legacyAgent})
    else if (saved.time !== null) result.push([id, saved.time])
  }
  if (missing.length) {
    const times = await readTimes(missing)
    missing.forEach((row, index) => {
      const time = times[index]
      if (time === undefined) return // retry transient file errors on the next request
      next.get(row.source).set(row.file, {...row, time})
      if (time !== null) result.push([row.id, time])
    })
  }
  // A refresh lists only the selected source. Preserve the other source's cache.
  for (const [source, revisions] of next) caches.set(source, revisions)
  return Object.fromEntries(result)
}

module.exports = async function promptTimes(rows, ids) {
  if (!ids.length) return {}
  // Concurrent refreshes share completed reads and never launch competing scans.
  const batch = pending.then(() => collect(rows, ids))
  pending = batch.catch(() => {})
  return batch
}
