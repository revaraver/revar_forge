'use strict'

const path = require('node:path')
const { uuid } = require('./conversation-bundle.cjs')
const { inspectJournal, visible } = require('./conversation-journal.cjs')

// Only structured attachment paths move. Text, @mentions, tool input strings
// and files outside this session's own directory retain their original values.
function relocate(node, paths, from, to) {
  let changed = false
  for (const key in node) {
    const value = node[key]
    if (value && typeof value === 'object') {
      if (relocate(value, paths, from, to)) changed = true
    } else if (typeof value === 'string' && (key === 'path' || key.endsWith('Path') || key === 'file') && paths.isAbsolute(value)) {
      const relative = paths.relative(from, value)
      if (!relative || relative === '..' || relative.startsWith('..' + paths.sep) || paths.isAbsolute(relative)) continue
      node[key] = paths.join(to, relative)
      changed = true
    }
  }
  return changed
}

function markMessage(event, entry, target) {
  const m = entry.message
  if ((event.role !== 'user' && event.role !== 'assistant') || !visible(entry) || !visible(m) || m.model === '<synthetic>') return
  event.shown = true
  if (event.role !== target.role || (m.timestamp ?? Date.parse(entry.timestamp)) !== target.timestamp || event.text !== target.text) return
  if (m.role === 'assistant' && (m.errorMessage || (m.stopReason !== 'stop' && m.stopReason !== 'end_turn') ||
      m.phase === 'commentary' || entry.phase === 'commentary')) return
  let body = !!event.text.trim(), commentary = false
  if (Array.isArray(m.content)) {
    for (const block of m.content) {
      if (block.type === 'toolCall') return
      if (!visible(block)) continue
      if (block.type === 'image') body = true
      if (block.type === 'text' && block.text.trim()) {
        commentary = block.phase === 'commentary' || /"phase"\s*:\s*"commentary"/.test(block.textSignature)
      }
    }
  }
  if (body && !commentary) event.match = true
}

function boundary(events) {
  let selected, laterAssistant = false
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (!event.active || !event.shown) continue
    if (event.match) {
      if (selected) throw Error('无法唯一定位当前分支中的这条消息，请刷新后再试')
      if (event.role === 'assistant' && laterAssistant) throw Error('不能从中间回复创建分支，请选择完整回复')
      selected = event
    }
    // A visible human prompt starts a new turn. Agent notices do not.
    laterAssistant = event.role === 'assistant'
  }
  if (!selected) throw Error('当前分支中找不到这条提问或已完成的回复，请刷新后再试')
  return selected.role === 'user' ? selected.parentId : selected.id
}

// Keep an ordered mapping of unchanged bytes, including newlines where possible.
// A moved attachment can share the large payload on either side of its path.
function rememberSpan(spans, source, output, event, pos, end) {
  function add(from, dest, length) {
    if (!length) return
    const prev = spans.at(-1)
    if (prev && prev.from + prev.length === from && prev.pos + prev.length === dest) prev.length += length
    else spans.push({ from, pos: dest, length })
  }
  const from = event.offset, length = event.length + Number(source[from + event.length] === 10)
  if (!event.replacement) return add(from, pos, length)
  const limit = Math.min(length, end - pos)
  let prefix = 0, suffix = 0
  while (prefix < limit && source[from + prefix] === output[pos + prefix]) prefix++
  while (suffix < limit - prefix && source[from + length - suffix - 1] === output[end - suffix - 1]) suffix++
  add(from, pos, prefix)
  add(from + length - suffix, end - suffix, suffix)
}

function forkJournal(bytes, { sid, id, cwd, title, timestamp, target, file, leafId }, layout) {
  if ((target?.role !== 'user' && target?.role !== 'assistant') || !Number.isFinite(target.timestamp) ||
      typeof target.text !== 'string') throw Error('无效的分支目标')
  if (uuid(sid) === uuid(id) || typeof title !== 'string' || !title.trim() ||
      typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) throw Error('无效的分支信息')
  const paths = file?.startsWith('/') && !file.startsWith('//') ? path.posix : path.win32
  const from = file && file.slice(0, -6)
  const to = file && paths.join(paths.dirname(file), timestamp.replace(/[.:]/g, '-') + '_' + id)
  const source = inspectJournal(bytes, { leafId, visit(event, entry) {
    if (event.role) markMessage(event, entry, target)
    let changed = from && relocate(entry, paths, from, to)
    if (entry.type === 'title_change') {
      entry.title = title
      entry.titleSource = 'user'
      changed = true
    }
    // A late usage entry may restore a different leaf in the original tree.
    if (entry.activeLeafId !== undefined && entry.activeLeafId !== entry.id) {
      delete entry.activeLeafId
      changed = true
    }
    if (changed) event.replacement = JSON.stringify(entry)
  } })
  if (source.id !== sid || source.cwd !== cwd) throw Error('会话标识或项目目录不匹配，请刷新会话')
  const last = boundary(source.events)
  if (layout) layout.first = source.events[0].offset
  const header = JSON.stringify({ type: 'session', version: 3, id, cwd, timestamp, title, titleSource: 'user',
    forkTrigger: 'fork', branchOf: sid, parentSession: file || sid }) + '\n'
  if (last === null) return Buffer.from(header)

  // Allocate the output once. Preserve original JSON bytes even for very large
  // media and tool rows, skipping siblings and unpositioned metadata entirely.
  let size = Buffer.byteLength(header)
  for (const event of source.events) {
    if (!event.active) continue
    size += (event.replacement ? Buffer.byteLength(event.replacement) : event.length) + 1
    if (event.id === last) break
  }
  const output = Buffer.allocUnsafe(size)
  let pos = output.write(header)
  for (const event of source.events) {
    if (!event.active) continue
    const start = pos
    pos += event.replacement ? output.write(event.replacement, pos) : bytes.copy(output, pos, event.offset, event.offset + event.length)
    output[pos++] = 10
    if (layout) rememberSpan(layout.spans, bytes, output, event, start, pos)
    if (event.id === last) break
  }
  return output
}

module.exports = { forkJournal, markMessage }
