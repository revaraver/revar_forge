import { blocks, messageText, thinkingText, toolText } from './ompMessage.js'
import { displayed, stamp } from './timelineModel.js'
import { toolArgumentText } from './toolSummary.js'

export const nextRange = { 2: 7, 7: 30, 30: 0 }
export const searchPattern = query => new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')

export function searchSince(messages, days) {
  if (days) for (let i = messages.length - 1; i >= 0; i--) {
    const time = stamp(messages[i])
    if (time > 0) return Math.max(0, time - days * 86400000)
  }
  return 0
}

// Undated records must remain discoverable, including old journal formats.
const earlier = (time, since) => time > 0 && time < since
const messageTime = m => typeof m?.timestamp === 'number' ? m.timestamp : stamp(m)
const publicField = value => !value.hidden && !value.redacted && !value.private && !value.isPrivate && !value.synthetic &&
  value.display !== false && (value.visibility === undefined || value.visibility === 'public') &&
  (value.attribution === undefined || value.attribution === 'user')

// One per query. Retain counts across page reveals and live tail updates. A
// narrower time window can reuse the previous result via placeholder stamps.
export function historyLookup(store, query, options) {
  const { history } = store
  let cached
  return async since => {
    const before = history?.before
    if (!before) return []
    if (cached && before <= cached.before && since >= cached.since) return cached.hits
    if (options.tools || options.thinking || !history.find) {
      // The body index deliberately contains neither tool data nor thoughts.
      let first = 0
      while (since && first < before && earlier(messageTime(store.messages[first]), since)) first++
      if (first < before) {
        await history.ensure(first)
        if (history.before > first) throw Error('历史已更新，请重试')
      }
      cached = { before: history.before, since, hits: [] }
      return cached.hits
    }
    const hits = await history.find(query, before, since)
    if (!Array.isArray(hits)) throw Error('历史已更新，请重试')
    cached = { before, since, hits }
    return hits
  }
}

export async function revealMatch(history, match) {
  // Summary cards are inserted at page boundaries by the timeline projection.
  if (match.card || !history.reveal) {
    await history.ensure(match.index)
    if (history.before > match.index) throw Error('历史已更新，请重试')
  } else await history.reveal(match.index)
}

function findFields(row, store, model, cards, pattern, options) {
  const fields = []
  function scan(text, block, selector, ordinal = 0, child) {
    if (typeof text !== 'string' || !text) return
    let offsets, hit
    while ((hit = pattern.exec(text))) (offsets ??= []).push(hit.index)
    if (offsets) fields.push({ text, block, selector, ordinal, child, offsets })
  }
  if (row.card != null) {
    const card = cards[row.card]
    scan(card.summary, 0)
    scan(card.error, 0, undefined, 1)
    return fields
  }
  const m = displayed(store.messages[row.index], row.split)
  if (m.role === 'toolResult') {
    scan(m.toolName, 0, '.oc-tool-line b')
    scan(messageText(m), 0, '.oc-tool-detail > div > pre')
    return fields
  }
  let text = 0, tool = 0, thinking = 0
  blocks(m).forEach((b, i) => {
    if (b.type === 'text' && b.text) {
      if (publicField(b)) scan(b.text, i, '.oc-body > .oc-markdown, .oc-body > .oc-plain', text)
      text++
    } else if (b.type === 'thinking' && options.thinking && publicField(b)) {
      const thought = thinkingText(m, b)
      if (thought) scan(thought, i, '.oc-thinking > div', thinking++)
    } else if (b.type === 'toolCall' && options.tools && publicField(b)) {
      const execution = store.tools.get(b.id)
      const result = model.results.get(b.id)
      const args = toolArgumentText(b, execution, row.live)
      scan(b.name || result?.toolName || execution?.toolName, i, '.oc-tool', tool, '.oc-tool-line b')
      scan(args, i, '.oc-tool', tool, '.oc-tool-detail > pre')
      scan(toolText(execution, result), i, '.oc-tool', tool, '.oc-tool-detail > div > pre')
      tool++
    }
  })
  return fields
}

// Scan the actual projected rows (including split and resumed answers). Yield
// periodically so the renderer can cancel long searches between chunks.
export function timelineScanner(query, options) {
  const pattern = searchPattern(query)
  const cache = new WeakMap()
  return function* scan({ store, model, compactions }, since, deferred) {
    const { messages, history } = store
    const rows = new Map(), matches = []
    function add(row, fields, pending = false) {
      if (!fields.length) return
      let count = 0
      for (const field of fields) count += field.offsets.length
      const match = { key: row.key, index: row.index, card: row.card != null, fields, count, pending }
      if (!pending) rows.set(row.key, match)
      matches.push(match)
    }
    for (let i = model.rows.length - 1; i >= 0; i--) {
      if ((i & 31) === 0) yield
      const row = model.rows[i]
      if (row.header || row.card != null) continue
      if (row.step != null && !options.tools && (!options.thinking || row.calls)) continue
      const m = messages[row.index]
      if (!m || m.deferred || !publicField(m)) continue
      if (m.role !== 'user' && m.role !== 'assistant' && !(options.tools && m.role === 'toolResult')) continue
      if (since && earlier(messageTime(m), since)) continue
      const source = row.split ? row : m
      let entry = cache.get(source)
      if (!entry || entry.message !== m || row.calls?.some((id, j) =>
        entry.tools[j] !== store.tools.get(id) || entry.results[j] !== model.results.get(id))) {
        const fields = findFields(row, store, model, compactions, pattern, options)
        entry = { message: m, fields, tools: row.calls?.map(id => store.tools.get(id)), results: row.calls?.map(id => model.results.get(id)) }
        cache.set(source, entry)
      }
      add(row, entry.fields)
    }
    if (options.summary) for (let card = compactions.length - 1; card >= 0; card--) {
      const item = compactions[card], index = Math.min(messages.length, Math.max(0, item.at))
      const time = stamp({ timestamp: item.ended || item.started || item.timestamp }) || stamp(messages[index])
      if (earlier(time, since)) continue
      const row = { card, index, key: `c:${item.id}` }
      add(row, findFields(row, store, model, compactions, pattern, options), index < history?.before)
    }
    for (let i = deferred.length - 1; i >= 0; i--) {
      const { index, count } = deferred[i]
      const m = messages[index]
      if (m?.deferred && !(since && earlier(messageTime(m), since))) matches.push({ index, count, pending: true })
    }
    // A revealed page may be surrounded on both sides by placeholders. A card
    // at index i precedes message i. Stable order preserves split body rows.
    if (deferred.length || options.summary) matches.sort((a, b) => b.index - a.index || Number(!!a.card) - Number(!!b.card))
    let count = 0
    for (const match of matches) {
      match.first = count
      count += match.count
    }
    return { query, rows, matches, count }
  }
}

export function matchAt(results, position) {
  let low = 0, high = results.matches.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (results.matches[mid].first > position) high = mid
    else low = mid + 1
  }
  return results.matches[low - 1]
}

export function hitAt(results, position) {
  const match = matchAt(results, position)
  if (!match || match.pending) return
  let offset = match.count - 1 - (position - match.first)
  for (const field of match.fields) {
    if (offset < field.offsets.length) return { key: match.key, field, offset, query: results.query }
    offset -= field.offsets.length
  }
}

// Anchor on the original occurrence when a stream appends another hit or a
// deferred message resolves into multiple rows with different block keys.
export function selection(results, model, target, previous) {
  const old = previous && matchAt(previous.results, previous.current)
  if (!old && target == null) return 0
  const index = old?.index ?? target
  const resolved = model.byIndex.get(index)?.index ?? index
  const offset = old ? old.count - 1 - (previous.current - old.first) : null
  const same = old?.key && results.rows.get(old.key)
  if (same) return same.first + Math.max(0, same.count - 1 - offset)
  const first = results.matches.findIndex(m => m.index === resolved && !m.card && (old || m.pending || m.key.startsWith('m:')))
  if (first === -1) return 0
  const start = results.matches[first].first
  if (offset == null) return start
  let end = first
  while (end + 1 < results.matches.length && results.matches[end + 1].index === resolved && !results.matches[end + 1].card) end++
  return Math.max(start, results.matches[end].first + results.matches[end].count - 1 - offset)
}
