'use strict'

const { TextDecoder } = require('node:util')

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const nonempty = value => typeof value === 'string' && value.trim() !== ''
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function parentUuid(ref) {
  if (object(ref)) ref = ref.sessionId
  if (typeof ref !== 'string') return null
  if (uuid.test(ref)) return ref
  const match = /(?:^|[/\\_])([0-9a-f-]{36})\.jsonl$/i.exec(ref)
  return match && uuid.test(match[1]) ? match[1] : null
}

function visible(value) {
  return !value.hidden && !value.redacted && !value.private && !value.isPrivate && !value.synthetic &&
    value.display !== false && (value.visibility === undefined || value.visibility === 'public') &&
    (value.attribution === undefined || value.attribution === 'user')
}

function publicText(entry, message = entry.message, check) {
  if (entry.type !== 'message' || !message) return ''
  const { role, content } = message
  if (role !== 'user' && role !== 'assistant') return ''
  if (!visible(entry) || !visible(message)) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) {
    check?.(false, 'invalid message content')
    return ''
  }
  const parts = []
  for (const block of content) {
    check?.(object(block) && nonempty(block.type), 'invalid content block')
    if (block?.type !== 'text' || !visible(block)) continue
    if (typeof block.text === 'string') parts.push(block.text)
    else check?.(false, 'invalid text block')
  }
  return parts.join('\n')
}

function messageTimestamp(entry) {
  const value = entry.message?.timestamp ?? entry.timestamp
  const time = typeof value === 'string' ? Date.parse(value) : value
  return Number.isSafeInteger(time) ? time : null
}

function bodySnippet(text, pos, length) {
  return text.slice(Math.max(0, pos - 64), pos + length + 64)
}

function countHits(lowerText, query) {
  let count = 0
  if (query) {
    for (let pos = lowerText.indexOf(query); pos >= 0; pos = lowerText.indexOf(query, pos + query.length)) count++
  }
  return count
}

// A verified prefix already has a header and a tree in SQLite. Parse only
// complete subsequent records and stop the active path at its first old eid.
function inspectJournal(buffer, { leafId, visit, prefix } = {}) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('Expected a journal Buffer')
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const events = []
  const nodes = new Map()
  const known = id => nodes.has(id) || (prefix && typeof id === 'string' && prefix.hasEvent(id))
  let header, slot, rename, leaf = null, fallback = null, line = prefix?.lines ?? 0
  function check(valid, reason) {
    if (!valid) throw new Error(`Invalid OMP journal at line ${line}: ${reason}`)
  }

  // Split before decoding so offsets also work for multibyte text and Buffer views.
  let start = !prefix && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 3 : 0
  while (start < buffer.length) {
    line++
    const offset = start
    const lf = buffer.indexOf(10, offset)
    let end = lf < 0 ? buffer.length : lf
    start = end + 1
    if (lf >= 0 && buffer[end - 1] === 13) end--
    let entry
    try {
      entry = JSON.parse(decoder.decode(buffer.subarray(offset, end)))
    } catch {
      throw new Error(`Invalid UTF-8 or JSON at line ${line}`)
    }
    check(object(entry) && nonempty(entry.type), 'invalid record')
    const { type, id, parentId } = entry
    if (line === 1 && type === 'title') {
      check(typeof entry.title === 'string', 'invalid title slot')
      slot = entry.title
      continue
    }
    if (!header && !prefix) {
      check(type === 'session' && entry.version === 3 && nonempty(id) && uuid.test(id) &&
        nonempty(entry.cwd) && (entry.title === undefined || typeof entry.title === 'string'), 'invalid v3 header')
      header = entry
      continue
    }
    check(type !== 'session' && type !== 'title', 'unexpected header or title slot')
    if (type === 'title_change') {
      check(typeof entry.title === 'string', 'invalid title change')
      rename = entry.title
    }
    // A metadata line without an ID has no position in the event tree.
    if (id === undefined && type !== 'message' && type !== 'custom_message' &&
        type !== 'compaction' && type !== 'branch_summary' && type !== 'reset_boundary') continue
    check(nonempty(id) && !known(id), 'missing or duplicate event id')
    // Append order requires an existing parent. This rules out cycles even on inactive branches.
    check(parentId === null || known(parentId), 'missing or invalid parentId')
    let role = null, text = ''
    if (type === 'message') {
      check(object(entry.message) && nonempty(entry.message.role), 'invalid message')
      role = entry.message.role
      text = publicText(entry, entry.message, check)
    }
    const event = { id, parentId, role, text, offset, length: end - offset, active: false }
    if (text) event.timestamp = messageTimestamp(entry)
    nodes.set(id, event)
    events.push(event)
    // OMP session-entries.ts: late usage can restore a captured leaf, including null.
    leaf = entry.activeLeafId === undefined ? id : entry.activeLeafId
    check(leaf === null || nonempty(leaf), 'invalid activeLeafId')
    if (leaf === id) fallback = id
    // Consumers can annotate the index without keeping decoded media or tool results.
    visit?.(event, entry)
  }
  check(header || prefix, 'missing session header')
  if (leafId !== undefined) {
    // A connected session can navigate without appending a journal record.
    if (leafId !== null && !nodes.has(leafId)) throw Error('无法确认当前分支，请刷新会话')
    leaf = leafId
  } else if (leaf !== null && !known(leaf)) {
    // The last self-selected leaf may predate this append. Its identity is
    // not stored separately from the active path, so replay in this rare case.
    if (prefix && fallback === null) return null
    leaf = fallback
  }
  while (nodes.has(leaf)) {
    const node = nodes.get(leaf)
    node.active = true
    leaf = node.parentId
  }
  if (prefix) return { events, ancestor: leaf }
  return {
    id: header.id, cwd: header.cwd, title: slot || rename || header.title || '',
    parentId: parentUuid(header.parentSession), kind: header.forkTrigger === 'task' ? 'task' : 'session', events,
  }
}

module.exports = { inspectJournal, visible, publicText, messageTimestamp, bodySnippet, countHits }
