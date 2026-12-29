'use strict'

const { withHistoryFile } = require('./sql-history-reader.cjs')
const { Worker, parentPort, workerData } = require('node:worker_threads')

const { readMessageTime } = require('./message-clock.mjs')

// Journal entries follow their parents. Walking backwards only needs the ID
// of the next ancestor. Missing parentId means a linear (v1) journal, whereas
// an explicit null ends the branch, even if other roots precede it.
async function scan(handle, size, tail, previous, restored) {
  const clock = {lastPrompt:0, lastReply:0}
  const originalSize = size, parts = []
  let wanted, selected = false, found = false, fallback
  while (size > 0) {
    const block = tail || Buffer.allocUnsafe(Math.min(size, 64 * 1024))
    const length = block.length
    size -= length
    if (!tail && (await handle.read(block, 0, length, size)).bytesRead !== length) return // file replaced or truncated
    tail = undefined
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
      if (entry.id === undefined && !['message','custom_message','compaction','branch_summary','reset_boundary'].includes(entry.type)) continue
      if (!selected) {
        selected = true
        wanted = clock.leaf = restored ?? (entry.activeLeafId === undefined ? entry.id : entry.activeLeafId)
        if (wanted === null) return clock
      }
      if (!found && (entry.activeLeafId === undefined || entry.activeLeafId === entry.id)) fallback ??= entry.id
      if (wanted === undefined || entry.id === wanted) {
        found = true
        readMessageTime(clock, entry)
        wanted = entry.parentId
        if (wanted === null || (clock.lastPrompt && clock.lastReply)) return clock
      }
      // Only an append continuing the previously selected branch can reuse it.
      if (previous && size + start === previous.size && wanted === previous.leaf) {
        clock.lastPrompt ||= previous.lastPrompt
        clock.lastReply ||= previous.lastReply
        return clock
      }
    }
  }
  // An invalid late-usage pointer falls back to the last self-selected leaf.
  if (!found && fallback !== undefined && restored === undefined) return scan(handle, originalSize, undefined, undefined, fallback)
  return clock
}

async function readTime({file, size, updated, changed, legacyAgent}) {
  try {
    return await withHistoryFile(file, legacyAgent && {agent:legacyAgent}, async handle => {
      if (legacyAgent || process.env.FORGE_SQL_PRIMARY==='1') {
        const stat = await handle.stat()
        if (stat.size !== size || ((legacyAgent || updated != null) && stat.mtimeMs !== updated) ||
            ((legacyAgent || changed != null) && stat.ctimeMs !== changed)) return
      }
      const clock = await scan(handle, size)
      if (clock) return clock.lastPrompt || null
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
module.exports.scan = scan
