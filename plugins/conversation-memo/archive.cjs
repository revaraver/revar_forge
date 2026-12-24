'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { fileURLToPath } = require('node:url')

function archiveRoot() {
  return process.env.FORGE_AGY_ARCHIVE || path.join(os.homedir(), '.gemini', 'antigravity')
}

// Directory ownership is authoritative. A freshly cloned memo.json may still
// contain the parent conversationId, and clones routinely share item ids.
function* memoBrains(root, { known, onError = () => {} } = {}) {
  const brain = path.join(root, 'brain')
  let entries
  try { entries = fs.readdirSync(brain, { withFileTypes: true }) } catch (error) {
    if (error.code !== 'ENOENT') onError()
    return
  }
  for (const entry of entries) {
    const id = entry.name
    if (!entry.isDirectory() || !validId(`agy:${id}`) || known?.has(`agy:${id.toLowerCase()}`)) continue
    const dir = path.join(brain, id)
    try {
      const doc = fs.lstatSync(path.join(dir, 'memo.json'), { throwIfNoEntry: false })
      if (doc?.isFile()) yield { id, updated: doc.mtimeMs }
      else {
        const files = fs.lstatSync(path.join(dir, 'memo_files'), { throwIfNoEntry: false })
        if (files?.isDirectory()) yield { id, updated: files.mtimeMs }
      }
    } catch { onError(id) }
  }
}

// Keep the JSON document intact. Paths for viewing are a separate projection,
// since archives can have moved since the original absolute names were saved.
function* splitPaths(value) {
  // Older clients also saved the multi-path input as one quoted string.
  for (const match of value.matchAll(/"([^"\r\n]+)"|'([^'\r\n]+)'|([^,，;；"'\r\n]+)/g)) {
    if (match[3]) yield* match[3].split(/\s+(?=(?:[a-z]:[\\/]|file:\/\/|\\\\|\/[^\s/]))/i)
    else yield match[1] || match[2]
  }
}

function itemPaths(item) {
  const paths = Array.isArray(item?.paths) ? item.paths : [item?.paths]
  const unique = new Map()
  for (const value of new Set([...paths, item?.path])) {
    if (typeof value !== 'string') continue
    // Stored array elements are already separated. Preserve legal commas,
    // semicolons and apostrophes in filenames, even when the file is missing.
    const single = Array.isArray(item.paths) && !/[\r\n]/.test(value)
    for (let file of single ? [value] : splitPaths(value)) {
      file = file.trim().replace(/^(["'])(.*)\1$/, '$2')
      if (!file) continue
      if (/^file:\/\//i.test(file)) {
        try { file = fileURLToPath(file) } catch { /* Retain an unrecognized URI as text. */ }
      }
      const key = file.replaceAll('\\', '/').toLowerCase()
      if (!unique.has(key)) unique.set(key, file)
    }
  }
  return [...unique.values()]
}

// A managed item can mix external originals with brain-local files, including
// nested files outside memo_files. Only rebase local references that exist.
function resolvePath(file, item, dir, index) {
  const name = file.replaceAll('\\', '/').replace(/^\.\//, '')
  const key = name.toLowerCase()
  const marker = `/brain/${path.basename(dir).toLowerCase()}/`
  const start = key.lastIndexOf(marker)
  const relative = start < 0 ? name : name.slice(start + marker.length)
  const managed = key.match(/(?:^|\/brain\/[^/]+\/)(memo_files\/.+)$/)?.[1]
  const local = relative.toLowerCase()
  const row = index.get(managed || local) || (item?.managedCopy && index.get(`memo_files/${local}`))
  if (row) {
    row.alreadyPinned = true
    return row.path
  }
  if (!relative.split('/').some(part => !part || part === '.' || part === '..' || /[:\0]/.test(part))) {
    const candidate = path.join(dir, relative)
    try { if (fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate } catch { /* Keep the stored reference. */ }
  }
  return file
}

function archiveItems(data) {
  if (Array.isArray(data?.items)) return data.items
  if (Array.isArray(data)) return data
  return typeof data === 'string' ? [data] : []
}

function readBrain(root, id, notices, { memoOnly = false } = {}) {
  const dir = path.join(root, 'brain', id)
  const result = { memo: '', memoData: null, memoFiles: [], memoPaths: [], artifacts: [] }
  if (!fs.existsSync(dir)) return result
  const doc = path.join(dir, 'memo.json')
  try {
    if (fs.lstatSync(doc, { throwIfNoEntry: false })?.isFile()) {
      const text = fs.readFileSync(doc, 'utf8').replace(/^\uFEFF/, '')
      try { result.memoData = JSON.parse(text) } catch { result.memoRaw = text }
      const data = result.memoData
      if (!Array.isArray(data?.items) && !Array.isArray(data) && typeof data !== 'string') {
        notices.add('备忘录格式异常，保留原始内容供查看。')
      }
    }
  } catch { notices.add('备忘录无法读取。') }
  const index = new Map()
  function scan(folder, prefix = '') {
    let entries
    try { entries = fs.readdirSync(folder, { withFileTypes: true }) } catch {
      notices.add('部分备忘录附件无法读取。')
      return
    }
    for (const entry of entries) {
      const file = path.join(folder, entry.name)
      const name = prefix + entry.name
      if (entry.isDirectory() && (prefix || entry.name === 'memo_files')) {
        scan(file, name + '/')
        continue
      }
      if (!entry.isFile()) continue
      if (!prefix && (entry.name === 'memo.json' || entry.name.startsWith('.') || /\.(?:metadata\.json|resolved(?:\..*)?)$/i.test(name))) continue
      const row = { name: prefix ? name.slice('memo_files/'.length) : name, path: file, alreadyPinned: false }
      try {
        const { size, mtimeMs } = fs.statSync(file)
        Object.assign(row, { size, mtimeMs })
      } catch { notices.add('部分备忘录附件无法读取。') }
      index.set(name.toLowerCase(), row)
      if (prefix) result.memoFiles.push(row)
      else result.artifacts.push(row)
    }
  }
  if (memoOnly) {
    const files = path.join(dir, 'memo_files')
    try {
      if (fs.lstatSync(files, { throwIfNoEntry: false })?.isDirectory()) scan(files, 'memo_files/')
    } catch { notices.add('部分备忘录附件无法读取。') }
  } else scan(dir)
  const lines = []
  for (const item of archiveItems(result.memoData)) {
    const paths = itemPaths(item)
    const resolved = paths.map(file => resolvePath(file, item, dir, index))
    result.memoPaths.push([...new Set(resolved)])
    if (memoOnly) continue
    if (typeof item === 'string') lines.push(item)
    else lines.push([item?.title, item?.content, ...paths, item?.url].filter(value => typeof value === 'string' && value).join('\n'))
  }
  result.memo = lines.filter(Boolean).join('\n\n')
  result.artifacts.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return result
}

const validId = id => typeof id === 'string' && /^agy:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)

module.exports = { archiveRoot, validId, memoBrains, readBrain, archiveItems }
