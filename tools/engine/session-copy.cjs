'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { TextDecoder } = require('node:util')

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const blobRef = /^blob:sha256:([0-9a-f]{64})$/
const utf8 = new TextDecoder('utf-8', { fatal: true })
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false })
const temporary = name => /(?:^|\.)(?:locks?|tmp|temp|part|partial|swp|swo)(?:$|[.-])|~$|^\.?#/i.test(name)

class CopyError extends Error {
  constructor(status, reason) {
    super(reason)
    this.status = status
  }
}

// Never put parser diagnostics, record values or absolute paths in the report.
function failure(error) {
  return error instanceof CopyError ? { status: error.status, reason: error.message }
    : { status: 'error', reason: error.code || 'io_error' }
}

function directory(dir, create = false) {
  const parent = path.dirname(dir)
  if (parent !== dir && !directory(parent, create)) return false
  const info = stat(dir)
  if (info && !info.isDirectory()) throw new CopyError('conflict', 'unsafe_directory')
  if (!info && create) fs.mkdirSync(dir, { mode: 0o700 })
  return !!info || create
}

// Bound reads to the size seen on open. A later append belongs to the next snapshot.
function* chunks(file, limit, blockSize = 256 * 1024) {
  if (!stat(file)?.isFile()) throw new CopyError('invalid', 'unsafe_source')
  const fd = fs.openSync(file, 'r')
  try {
    let left = limit ?? fs.fstatSync(fd).size
    while (left) {
      const buffer = Buffer.allocUnsafe(Math.min(left, blockSize))
      const n = fs.readSync(fd, buffer)
      if (!n) throw new CopyError('invalid', 'source_changed')
      yield buffer.subarray(0, n)
      left -= n
    }
  } finally { fs.closeSync(fd) }
}

function* lines(file, headerOnly) {
  let parts = []
  for (const block of chunks(file, undefined, headerOnly ? 4096 : undefined)) {
    let start = 0, end
    while ((end = block.indexOf(10, start)) !== -1) {
      const tail = block.subarray(start, end + 1)
      yield parts.length ? Buffer.concat([...parts, tail]) : tail
      parts = []
      start = end + 1
    }
    if (start < block.length) parts.push(block.subarray(start))
  }
  if (parts.length) yield Buffer.concat(parts)
}

function* records(file, headerOnly = false) {
  for (const line of lines(file, headerOnly)) {
    let value
    try {
      const text = utf8.decode(line)
      if (text.trim()) value = JSON.parse(text)
    } catch {
      // A torn final write is recoverable. Never bridge over a corrupt record.
      if (headerOnly || line.at(-1) !== 10) return
      throw new CopyError('invalid', 'invalid_jsonl')
    }
    yield { line, value }
  }
}

function sessionId(value) {
  if (value?.type === 'session' && typeof value.id === 'string' && uuid.test(value.id)) return value.id.toLowerCase()
}

function indexSessions(root, wanted, source = false) {
  const result = new Map()
  const sessions = path.join(root, 'sessions')
  if (!directory(sessions)) return result
  for (const bucket of fs.readdirSync(sessions, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue
    const dir = path.join(sessions, bucket.name)
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.jsonl$/i.test(entry.name) || (source && temporary(entry.name))) continue
      const relative = path.join('sessions', bucket.name, entry.name)
      for (const { value } of records(path.join(root, relative), true)) {
        if (value === undefined || value?.type === 'title') continue
        const id = sessionId(value)
        if (wanted.has(id)) {
          if (!result.has(id)) result.set(id, [])
          result.get(id).push(relative)
        }
        break
      }
    }
  }
  return result
}

function collectBlobs(value, digests) {
  const stack = [value]
  while (stack.length) {
    const current = stack.pop()
    if (typeof current === 'string') {
      const match = blobRef.exec(current)
      if (match) digests.add(match[1])
    } else if (current && typeof current === 'object') {
      for (const child of Object.values(current)) stack.push(child)
    }
  }
}

function fingerprint(file, digests, id) {
  const hash = createHash('sha256')
  let size = 0
  function add(buffer) {
    size += buffer.length
    hash.update(buffer)
  }
  if (digests && /\.jsonl$/i.test(file)) {
    let needHeader = !!id
    for (const { line, value } of records(file)) {
      if (needHeader && value !== undefined && value?.type !== 'title') {
        if (sessionId(value) !== id) throw new CopyError('invalid', 'header_mismatch')
        needHeader = false
      }
      add(line)
      collectBlobs(value, digests)
    }
    if (needHeader) throw new CopyError('invalid', 'missing_header')
  } else if (digests && /\.json$/i.test(file)) {
    const data = fs.readFileSync(file)
    add(data)
    let value
    try { value = JSON.parse(utf8.decode(data)) } catch { /* Opaque sidecar. */ }
    collectBlobs(value, digests)
  } else {
    for (const block of chunks(file)) add(block)
  }
  return { size, hash: hash.digest('hex') }
}

function identical(file, expected) {
  const info = stat(file)
  if (!info) return false
  if (!info.isFile() || info.size !== expected.size || fingerprint(file).hash !== expected.hash) {
    throw new CopyError('conflict', 'different_target')
  }
  return true
}

function planFile(from, to, { digests, id, digest } = {}) {
  const mtime = fs.statSync(from).mtimeMs / 1000
  const snapshot = fingerprint(from, digests, id)
  if (digest && snapshot.hash !== digest) throw new CopyError('invalid', 'blob_hash_mismatch')
  if (directory(path.dirname(to))) identical(to, snapshot)
  return { from, to, ...snapshot, mtime }
}

function planSidecars(job, from, to) {
  if (!directory(to)) job.directories.push(to)
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (temporary(entry.name)) continue
    const src = path.join(from, entry.name), dst = path.join(to, entry.name)
    if (entry.isDirectory()) planSidecars(job, src, dst)
    if (entry.isFile()) job.files.push(planFile(src, dst, { digests: job.digests }))
  }
}

const copyLock = (target, id) => path.join(target, 'sessions', `.copy-${id}.lock`)

function checkLocation(existing, relative) {
  if (existing?.some(other => other !== relative)) throw new CopyError('conflict', 'id_at_other_path')
}

function planSession(job, source, target, candidates, existing) {
  if (!candidates.length) throw new CopyError('missing', 'session_not_found')
  if (candidates.length > 1) throw new CopyError('conflict', 'ambiguous_source')
  const [relative] = candidates
  job.item.path = relative.split(path.sep).join('/')
  checkLocation(existing, relative)
  if (stat(copyLock(target, job.item.id))) throw new CopyError('conflict', 'copy_in_progress')
  const from = path.join(source, relative), to = path.join(target, relative)
  const main = planFile(from, to, { digests: job.digests, id: job.item.id })
  main.session = { target, relative, id: job.item.id }
  const side = from.slice(0, -6)
  if (stat(side)?.isDirectory()) planSidecars(job, side, to.slice(0, -6))
  job.files.push(main) // Publish the session header only after its dependencies.
}

function planBlob(source, target, digest) {
  const from = path.join(source, 'blobs', digest)
  if (!directory(path.dirname(from)) || !stat(from)) throw new CopyError('missing', 'missing_blob')
  return planFile(from, path.join(target, 'blobs', digest), { digest })
}

// Serialize competing copies of the same ID, even when their bucket names differ.
// Check again at publication because staging large logs may outlast the initial scan.
function linkSession(temp, file) {
  const { target, relative, id } = file.session
  const lock = copyLock(target, id)
  let fd
  try { fd = fs.openSync(lock, 'wx', 0o600) } catch (error) {
    if (error.code === 'EEXIST') throw new CopyError('conflict', 'copy_in_progress')
    throw error
  }
  try {
    fs.closeSync(fd)
    checkLocation(indexSessions(target, new Set([id])).get(id), relative)
    fs.linkSync(temp, file.to)
  } finally { fs.unlinkSync(lock) }
}

function publish(file) {
  const dir = path.dirname(file.to)
  directory(dir, true)
  if (identical(file.to, file)) return false
  if (!directory(path.dirname(file.from))) throw new CopyError('invalid', 'source_changed')
  const temp = path.join(dir, `.${randomUUID()}.tmp`)
  const fd = fs.openSync(temp, 'wx', 0o600)
  try {
    try {
      const hash = createHash('sha256')
      for (const block of chunks(file.from, file.size)) {
        hash.update(block)
        fs.writeFileSync(fd, block)
      }
      if (hash.digest('hex') !== file.hash) throw new CopyError('invalid', 'source_changed')
      fs.futimesSync(fd, file.mtime, file.mtime)
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    // Unlike rename, linking the completed temporary file cannot replace a racing writer.
    try {
      if (file.session) linkSession(temp, file)
      else fs.linkSync(temp, file.to)
    } catch (error) {
      if (error.code === 'EEXIST' && identical(file.to, file)) return false
      throw error
    }
    return true
  } finally { fs.unlinkSync(temp) }
}

function roots(source, target) {
  for (const root of [source, target]) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw new TypeError('Expected absolute agent paths')
  }
  const contains = (a, b) => {
    const rel = path.relative(a, b)
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
  }
  if (contains(source, target) || contains(target, source)) throw new TypeError('Agent paths must be disjoint')
}

function copySessions({ source, target, ids }) {
  roots(source, target)
  const wanted = new Set()
  if (!Array.isArray(ids)) throw new TypeError('Expected an array of session UUIDs')
  for (const id of ids) {
    if (typeof id !== 'string' || !uuid.test(id)) throw new TypeError('Invalid session UUID')
    wanted.add(id.toLowerCase())
  }
  const jobs = Array.from(wanted, id => ({ item: { id }, files: [], directories: [], digests: new Set() }))
  const blobs = new Map()
  const counts = { requested: jobs.length, copied: 0, skipped: 0, missing: 0, conflict: 0, invalid: 0,
    error: 0, blocked: 0, filesCopied: 0, filesSkipped: 0, blobsCopied: 0, blobsSkipped: 0, missingBlobs: 0 }
  function report() {
    const items = jobs.map(job => job.item)
    for (const item of items) {
      item.status ??= 'blocked'
      counts[item.status]++
    }
    const missingBlobs = Array.from(blobs.values()).filter(b => b.status === 'missing').map(b => b.digest)
    counts.missingBlobs = missingBlobs.length
    return { ok: counts.copied + counts.skipped === jobs.length, counts, items, missingBlobs }
  }
  if (!jobs.length) return report()

  let sources, targets
  try {
    sources = indexSessions(source, wanted, true)
    targets = indexSessions(target, wanted)
  } catch (error) {
    for (const { item } of jobs) Object.assign(item, failure(error))
    return report()
  }
  for (const job of jobs) {
    const { item } = job
    try {
      planSession(job, source, target, sources.get(item.id) || [], targets.get(item.id) || [])
      for (const digest of job.digests) {
        if (!blobs.has(digest)) {
          try { blobs.set(digest, { digest, file: planBlob(source, target, digest) }) }
          catch (error) { blobs.set(digest, { digest, ...failure(error) }) }
        }
        const blob = blobs.get(digest)
        if (blob.status) {
          item.blobErrors ??= []
          item.blobErrors.push(blob)
          item.status ??= blob.status
          item.reason ??= blob.reason
        }
      }
    } catch (error) { Object.assign(item, failure(error)) }
  }
  // A failed preflight anywhere in the selection prevents all writes.
  if (jobs.some(job => job.item.status)) return report()

  for (const job of jobs) {
    const { item } = job
    try {
      let changed = false
      for (const digest of job.digests) {
        const blob = blobs.get(digest)
        if (blob.done) continue
        if (publish(blob.file)) { counts.blobsCopied++; changed = true }
        else counts.blobsSkipped++
        blob.done = true
      }
      for (const dir of job.directories) { directory(dir, true); changed = true }
      for (const file of job.files) {
        if (publish(file)) { counts.filesCopied++; changed = true }
        else counts.filesSkipped++
      }
      item.status = changed ? 'copied' : 'skipped'
    } catch (error) {
      Object.assign(item, failure(error))
      break
    }
  }
  return report()
}

module.exports = { copySessions }
