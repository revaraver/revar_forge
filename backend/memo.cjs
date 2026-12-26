'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { archiveRoot, memoBrains, readBrain, archiveItems } = require('./agy-archive.cjs')

const hash = value => createHash('sha256').update(value).digest('hex')
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const owned = /^memo_files\/[a-f0-9-]{36}\/(?!\.{1,2}$)[^/\\:\0\r\n]+$/
const types = new Set(['note', 'todo', 'file', 'link'])

function sessionKey(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\0\r\n]/.test(value)) throw Error('无效的会话 ID')
  if (/^(agy|legacy):/i.test(value)) throw Error('历史档案只读')
  return hash(value)
}

function load(dir, sid) {
  const file = path.join(dir, 'memo.json')
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { memo: { version: 1, conversationId: sid, items: [] }, revision: '' }
  }
  let memo
  try { memo = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { throw Error('备忘录 JSON 无法解析，已保留原文件') }
  if (!record(memo) || !Array.isArray(memo.items)) throw Error('备忘录结构无效，已保留原文件')
  return { memo, revision: hash(text) }
}

function commit(dir, memo) {
  const text = JSON.stringify(memo, null, 2) + '\n'
  const temp = path.join(dir, `${randomUUID()}.tmp`)
  try {
    fs.writeFileSync(temp, text, { flag: 'wx', flush: true })
    fs.renameSync(temp, path.join(dir, 'memo.json'))
  } finally { fs.rmSync(temp, { force: true }) }
  return hash(text)
}

function snapshot(dir, { memo, revision }) {
  // Keep managed names relative on disk so a portable profile can move.
  const copies = {}
  for (const item of memo.items) {
    if (typeof item?.path === 'string' && owned.test(item.path)) copies[item.path] = path.join(dir, item.path)
    for (const file of Array.isArray(item?.paths) ? item.paths : []) {
      if (typeof file === 'string' && owned.test(file)) copies[file] = path.join(dir, file)
    }
  }
  return { memo, revision, copies }
}

function validate(item) {
  if (!types.has(item.type)) throw Error('请选择备忘类型')
  for (const field of ['title', 'content', 'url']) if (typeof item[field] !== 'string') throw Error('无效的备忘内容')
  for (const field of ['done', 'pinned']) if (typeof item[field] !== 'boolean') throw Error('无效的备忘状态')
  if (!Array.isArray(item.tags) || item.tags.some(t => typeof t !== 'string')) throw Error('无效的标签')
  item.tags = [...new Set(item.tags.map(t => t.trim()).filter(Boolean))]
  item.title = item.title.trim()
  item.url = item.url.trim()
  if (item.url || item.type === 'link') {
    if (!/^https?:\/\//i.test(item.url) || !URL.canParse(item.url)) throw Error('请填写有效的 HTTP 或 HTTPS 链接')
  }
  if (item.type === 'file' && !item.paths.length) throw Error('请选择文件')
  if (!item.title && !item.content.trim() && !item.paths.length && !item.url) throw Error('请填写标题或内容')
}

function localFile(file, cwd) {
  if (typeof file !== 'string' || !file.trim() || /[\0\r\n]/.test(file) || /^[\\/]{2}/.test(file) || /^(?![a-z]:[\\/])\w+:/i.test(file)) throw Error('请使用本地文件路径')
  if (!path.isAbsolute(file) && (!cwd || !path.isAbsolute(cwd))) throw Error('请使用完整文件路径')
  return path.resolve(cwd || '.', file)
}

async function prepare(dir, previous, { item: patch, copyToConversation, cwd }, created) {
  const now = new Date().toISOString()
  const item = {
    type: 'note', title: '', content: '', url: '', paths: [], tags: [], pinned: false, done: false, source: 'user',
    ...previous, ...patch, id: previous?.id || randomUUID(), createdAt: previous?.createdAt || now, updatedAt: now
  }
  const old = previous?.paths ?? (previous?.path ? [previous.path] : [])
  item.paths = patch.paths ?? (patch.path === undefined ? old : patch.path ? [patch.path] : [])
  if (!Array.isArray(old) || !Array.isArray(item.paths)) throw Error('无效的附件列表')
  const sources = { ...previous?.copySources }
  const paths = [], seen = new Set()
  for (const raw of item.paths) {
    const keep = typeof raw === 'string' && owned.test(raw) && old.includes(raw)
    const file = keep ? raw : localFile(raw, cwd)
    const key = process.platform === 'win32' ? file.toLowerCase() : file
    if (seen.has(key)) continue
    seen.add(key)
    if (keep || (!copyToConversation && old.includes(file))) {
      paths.push(file)
      continue
    }
    const info = await fs.promises.stat(file)
    if (!info.isFile()) throw Error(`请选择普通文件 · ${file}`)
    if (copyToConversation) {
      const name = `memo_files/${randomUUID()}/${path.basename(file)}`
      const target = path.join(dir, name)
      await fs.promises.mkdir(path.dirname(target), { recursive: true })
      created.push(name)
      await fs.promises.copyFile(file, target, fs.constants.COPYFILE_EXCL)
      sources[name] = file
      paths.push(name)
    } else paths.push(file)
  }
  for (const name of old) if (owned.test(name) && !paths.includes(name)) delete sources[name]
  item.paths = paths
  item.path = paths[0] || ''
  item.managedCopy = paths.some(file => owned.test(file))
  if (item.managedCopy || previous?.copySources) item.copySources = sources
  validate(item)
  return item
}

// Never remove a referenced original, an entire directory tree or a shared copy.
function discard(dir, names, items) {
  for (const name of names) {
    if (typeof name !== 'string' || !owned.test(name)) continue
    const file = path.join(dir, name)
    function matches(value) {
      return value === name || (typeof value === 'string' && path.isAbsolute(value) && !path.relative(file, value))
    }
    if (items.some(row => matches(row?.path) || (Array.isArray(row?.paths) && row.paths.some(matches)))) continue
    try {
      if (path.relative(fs.realpathSync(dir), fs.realpathSync(file)).split(path.sep).join('/') !== name) continue
      fs.unlinkSync(file)
      fs.rmdirSync(path.dirname(file))
    } catch { /* A locked or missing copy must not invalidate a committed edit. */ }
  }
}

function matchesFilter(filter, type, item) {
  switch (filter) {
    case '': return true
    case 'pinned': return !!item.pinned
    case 'open': return type === 'todo' && !item.done
    case 'done': return !!item.done
    default: return type === filter
  }
}

function time(value) {
  if (typeof value === 'number') return value
  return typeof value === 'string' ? Date.parse(value) || 0 : 0
}

// Only use the history APIs for session metadata. The stores determine which
// sessions have memos, including drafts and archives without a summary row.
async function listMemos(ctx, root, archive, { query = '', filter = '', tag = '', sources = ['omp', 'agy'], offset = 0, limit = 50 } = {}) {
  if (!Array.isArray(sources)) throw Error('无效的备忘来源')
  if (!types.has(filter) && !['', 'pinned', 'open', 'done'].includes(filter)) throw Error('无效的备忘筛选条件')
  offset = Number.isSafeInteger(offset) ? Math.max(0, offset) : 0
  limit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 200)) : 50
  const tokens = String(query).trim().toLowerCase().split(/\s+/).filter(Boolean)
  const matches = [], notices = [], occurrences = new Map()
  async function sessions(source, method) {
    if (!sources.includes(source)) return null
    const index = new Map()
    try {
      for (const row of await ctx.call(method)) {
        if (typeof row?.id !== 'string') continue
        index.set(source === 'agy' ? row.id.toLowerCase() : row.id, row)
      }
    } catch { notices.push(source === 'omp' ? 'Forge 会话标题无法读取。' : 'Antigravity 档案标题无法读取。') }
    return index
  }
  const [native, archived] = await Promise.all([sessions('omp', 'history'), sessions('agy', 'agyList')])

  function add(session, raw, index, files, fallbackTime, copies = {}) {
    const item = typeof raw === 'string' ? { content: raw } : raw
    if (!record(item)) return
    // Count before filtering so repeated legacy ids keep their keys as the query changes.
    const identity = JSON.stringify([session.id, typeof item.id === 'string' && item.id ? item.id : index])
    const occurrence = occurrences.get(identity) || 0
    occurrences.set(identity, occurrence + 1)
    const key = `${identity}:${occurrence}`
    const type = item.type || (files.length ? 'file' : item.url ? 'link' : 'note')
    if (!matchesFilter(filter, type, item)) return
    const tags = [item.tags].flat().filter(value => typeof value === 'string')
    if (tag && !tags.includes(tag)) return
    if (tokens.length) {
      const search = [session.title, item.title, item.content, item.url, item.path,
        ...[item.paths].flat(), ...files, ...Object.values(copies), ...Object.values(item.copySources || {}),
        ...tags.map(value => '#' + value)]
        .filter(value => typeof value === 'string').join('\n').toLowerCase()
      if (!tokens.every(token => search.includes(token))) return
    }
    const updated = time(item.updatedAt) || time(item.createdAt) || fallbackTime
    matches.push({ ...session, key, item, files, copies, index, updated })
  }

  if (native) listNative(root, native, add, notices)
  if (archived) listArchive(archive, archived, add, notices)
  matches.sort((a, b) => Number(!!b.item.pinned) - Number(!!a.item.pinned) || b.updated - a.updated || a.key.localeCompare(b.key))
  const rows = matches.slice(offset, offset + limit).map(({ updated, ...row }) => row)
  return { total: matches.length, rows, notices, hasMore: offset + rows.length < matches.length }
}

function listNative(root, sessions, add, notices) {
  let entries = []
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch (error) {
    if (error.code !== 'ENOENT') notices.push('Forge 备忘录目录无法读取。')
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue
    const dir = path.join(root, entry.name)
    try {
      if (!fs.lstatSync(path.join(dir, 'memo.json'), { throwIfNoEntry: false })?.isFile()) continue
      const { memo, revision } = load(dir)
      if (!revision) continue
      const id = memo.conversationId
      if (sessionKey(id) !== entry.name) throw Error('备忘录与会话不匹配')
      const owner = sessions.get(id)
      const session = { id, source: 'omp', title: owner?.title || id, readOnly: !!owner?.held, revision }
      memo.items.forEach((item, index) => {
        // Only the raw item keeps portable names. Display paths resolve against their own document.
        const names = [...[item?.paths].flat(), item?.path].filter(file => typeof file === 'string' && file)
        const files = [...new Set(names)]
        const copies = Object.fromEntries(files.filter(file => owned.test(file)).map(file => [file, path.join(dir, file)]))
        add(session, item, index, files.map(file => Object.hasOwn(copies,file) ? copies[file] : file), time(memo.updatedAt), copies)
      })
    } catch { notices.push(`Forge 备忘录无法读取 · ${entry.name.slice(0, 8)}`) }
  }
}

function listArchive(archive, sessions, add, notices) {
  const onError = id => notices.push(id ? `档案备忘录无法读取 · agy:${id}` : 'Antigravity 备忘录目录无法读取。')
  for (const { id, updated } of memoBrains(archive, { onError })) {
    const sessionId = `agy:${id}`
    const title = sessions.get(sessionId.toLowerCase())?.title || id.slice(0, 8)
    const session = { id: sessionId, source: 'agy', title, readOnly: true, revision: '' }
    try {
      const warnings = new Set()
      const { memoData, memoPaths, memoFiles } = readBrain(archive, id, warnings, { memoOnly: true })
      for (const warning of warnings) notices.push(`${sessionId} · ${warning}`)
      const items = archiveItems(memoData)
      items.forEach((item, index) => {
        add(session, item, index, memoPaths[index], time(memoData.updatedAt) || updated)
      })
      memoFiles.forEach((file, index) => {
        if (!file.alreadyPinned) add(session, { type: 'file', title: file.name, path: file.path, managedCopy: true },
          items.length + index, [file.path], file.mtimeMs || updated)
      })
    } catch { onError(id) }
  }
}

// Fork, promotion and edits must see the same snapshot, including while an
// asynchronous file copy is in flight. Release idle profiles from the queue.
const pending = new Map()
function serialize(root, work) {
  const result = (pending.get(root) || Promise.resolve()).then(work)
  function release() {
    if (pending.get(root) === tail) pending.delete(root)
  }
  const tail = result.then(release, release)
  pending.set(root, tail)
  return result
}

function checkEntry(file, directory) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!info) return false
  if (!(directory ? info.isDirectory() : info.isFile())) throw Error('备忘录路径无效或包含链接')
  return true
}

function hasDocument(root, dir) {
  return checkEntry(root, true) && checkEntry(dir, true) && checkEntry(path.join(dir, 'memo.json'), false)
}

function forkMemo(dataDir, sid, next) {
  const root = path.resolve(dataDir, 'conversation-memo')
  return serialize(root, async () => {
    const source = path.join(root, sessionKey(sid))
    const target = path.join(root, sessionKey(next))
    if (!hasDocument(root, source)) return async () => {}
    const { memo } = load(source, sid)
    if (memo.conversationId !== sid) throw Error('备忘录与会话不匹配')
    memo.conversationId = next
    const names = new Set()
    function attachment(file) {
      if (typeof file !== 'string') return file
      // Only resolve absolute aliases of our own managed files. All external
      // references and copySources are opaque metadata, even if offline.
      const name = path.isAbsolute(file) && !/^[\\/]{2}/.test(file)
        ? path.relative(source, file).split(path.sep).join('/') : file
      if (!owned.test(name)) return file
      names.add(name)
      return name
    }
    for (const item of memo.items) {
      if (typeof item?.path === 'string') item.path = attachment(item.path)
      if (Array.isArray(item?.paths)) {
        for (let i = 0; i < item.paths.length; i++) item.paths[i] = attachment(item.paths[i])
      }
    }
    // Reserve exclusively. Never remove a pre-existing destination or publish
    // its document before all referenced copies are ready.
    fs.mkdirSync(target)
    function removeEmpty(dir) {
      try { fs.rmdirSync(dir) } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
      }
    }
    function cleanup() {
      discard(target, names, [])
      if (names.size && checkEntry(path.join(target, 'memo_files'), true)) {
        for (const name of names) removeEmpty(path.dirname(path.join(target, name)))
        removeEmpty(path.join(target, 'memo_files'))
      }
      removeEmpty(target)
    }
    let revision
    try {
      if (names.size) checkEntry(path.join(source, 'memo_files'), true)
      for (const name of names) {
        const from = path.join(source, name), to = path.join(target, name)
        if (!checkEntry(path.dirname(from), true) || !checkEntry(from, false)) throw Error(`备忘录副本缺失 · ${name}`)
        await fs.promises.mkdir(path.dirname(to), { recursive: true })
        // Prefer filesystem copy-on-write. A writable hard link would leak edits.
        await fs.promises.copyFile(from, to, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL)
      }
      revision = commit(target, memo)
    } catch (error) {
      cleanup()
      throw error
    }
    return () => serialize(root, () => {
      if (!revision || !hasDocument(root, target) || load(target, next).revision !== revision) return
      revision = null
      fs.unlinkSync(path.join(target, 'memo.json'))
      cleanup()
    })
  })
}

module.exports = function conversationMemo(ctx) {
  const { dataDir, broadcast } = ctx
  const root = path.resolve(dataDir, 'conversation-memo')
  const archive = archiveRoot()
  const promoted = new Map()
  function run(action, params) {
    return serialize(root, () => execute(action, params))
  }
  async function execute(action, params) {
    const { id, item, itemId, revision } = params
    const requested = params.sid || id
    const sid = promoted.get(requested) || requested
    const dir = path.join(root, sessionKey(sid))
    const previous = path.join(root, sessionKey(id || sid))
    if (previous !== dir && !promoted.has(id)) {
      if (!fs.existsSync(dir) && fs.existsSync(path.join(previous, 'memo.json'))) {
        const current = load(previous, id)
        fs.renameSync(previous, dir)
        current.memo.conversationId = sid
        commit(dir, current.memo)
      }
      // Older pop-outs can still send the initial session id until they close.
      if (!fs.existsSync(path.join(previous, 'memo.json'))) promoted.set(id, sid)
    }
    const current = load(dir, sid)
    if (action === 'read') return snapshot(dir, current)
    if (revision !== undefined && current.revision !== revision) throw Error('备忘录已有更新，请刷新后重试')
    if (action === 'save' && !record(item)) throw Error('无效的备忘条目')
    const key = action === 'delete' ? itemId : item.id
    const { items } = current.memo
    const index = key ? items.findIndex(row => row?.id === key) : -1
    if ((key || action === 'delete') && index < 0) throw Error('找不到备忘条目，请刷新')
    const old = items[index]
    const created = []
    try {
      if (action === 'delete') items.splice(index, 1)
      else {
        const next = await prepare(dir, old, params, created)
        if (old) items[index] = next
        else items.unshift(next)
      }
      current.memo.conversationId = sid
      current.memo.updatedAt = new Date().toISOString()
      fs.mkdirSync(dir, { recursive: true })
      current.revision = commit(dir, current.memo)
    } catch (error) {
      discard(dir, created, [])
      throw error
    }
    discard(dir, Array.isArray(old?.paths) ? old.paths : [old?.path], items)
    broadcast?.({ type: 'memoChanged', id, sid })
    return snapshot(dir, current)
  }
  return {
    memoList: params => (pending.get(root) || Promise.resolve()).then(() => listMemos(ctx, root, archive, params)),
    memoRead: params => run('read', params),
    memoSave: params => run('save', params),
    memoDelete: params => run('delete', params)
  }
}

module.exports.forkMemo = forkMemo
