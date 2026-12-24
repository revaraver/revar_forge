import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { blocks, messageText, thinkingText, toolText } from './ompMessage.js'
import { displayed } from './timelineModel.js'
import { toolArgumentText } from './toolSummary.js'

// A hit references the original block, not the mounted DOM. Keep offsets grouped
// by field so stepping through a large log never needs to mount previous pages.
function findFields(row, store, model, cards, pattern) {
  const fields = []
  function scan(text, block, selector, ordinal = 0, child) {
    if (typeof text !== 'string' || !text) return
    const offsets = []
    for (const hit of text.matchAll(pattern)) offsets.push(hit.index)
    if (offsets.length) fields.push({ text, block, selector, ordinal, child, offsets })
  }
  if (row.card != null) {
    const card = cards[row.card]
    scan(card.summary, 0)
    scan(card.error, 0)
  } else {
    const m = displayed(store.messages[row.index], row.split)
    if (m.role === 'toolResult') {
      scan(m.toolName, 0, '.oc-tool-line b')
      scan(messageText(m), 0, '.oc-tool-detail > div > pre')
    } else {
      let text = 0, tool = 0, thinking = 0
      blocks(m).forEach((b, i) => {
        if (b.type === 'text' && b.text) scan(b.text, i, '.oc-body > .oc-markdown, .oc-body > .oc-plain', text++)
        const thought = thinkingText(m, b)
        if (thought) scan(thought, i, '.oc-thinking > div', thinking++)
        if (b.type !== 'toolCall') return
        const execution = store.tools.get(b.id)
        const result = model.results.get(b.id)
        const args = toolArgumentText(b, execution, row.live)
        scan(b.name || result?.toolName || execution?.toolName, i, '.oc-tool', tool, '.oc-tool-line b')
        scan(args, i, '.oc-tool', tool, '.oc-tool-detail > pre')
        scan(toolText(execution, result), i, '.oc-tool', tool, '.oc-tool-detail > div > pre')
        tool++
      })
      scan(m.errorMessage, -1, '.oc-body > .oc-error')
    }
  }
  return fields
}

const none = { count: 0, rows: new Map(), query: '' }
export function useSearch({ model, store, compactions, version, show }) {
  const [value, setValue] = useState('')
  const [results, setResults] = useState(none)
  const [position, setPosition] = useState(0)
  const input = useRef(null)
  const query = value.trim()
  const request = useRef(null)
  const before = !!store.history?.before
  const historyError = store.history?.error
  const latest = useRef()
  latest.current = { model, compactions }
  useEffect(() => {
    setPosition(0)
    setResults(none)
    if (!query) return
    // Never publish a partial hit count or a false negative for unloaded rows.
    if (before) {
      if (!historyError) {
        const load = setTimeout(()=>store.history.ensure(0).catch(()=>{}),100)
        return () => clearTimeout(load)
      }
      return
    }
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
    const index = new WeakMap()
    let timer, dirty = false, scheduled = true
    function search() {
      dirty = false
      const { model: scannedModel, compactions: scannedCards } = latest.current
      const rows = new Map()
      let count = 0, cursor = 0
      function chunk() {
        const until = performance.now() + 7
        while (cursor < scannedModel.rows.length) {
          const row = scannedModel.rows[cursor++]
          if (row.header) continue
          const message = store.messages[row.index]
          const source = row.card != null || row.split ? row : message
          let entry = index.get(source)
          const changed = row.calls?.some((id, i) => entry?.tools[i] !== store.tools.get(id) || entry?.results[i] !== scannedModel.results.get(id))
          if (!entry || entry.message !== message || changed || row.card != null) {
            const fields = findFields(row, store, scannedModel, scannedCards, pattern)
            entry = { message, fields, tools: row.calls?.map(id => store.tools.get(id)), results: row.calls?.map(id => scannedModel.results.get(id)) }
            index.set(source, entry)
          }
          if (entry.fields.length) {
            const first = count
            for (const field of entry.fields) count += field.offsets.length
            rows.set(row.key, { fields: entry.fields, first, end: count })
          }
          if ((cursor & 15) === 0 && performance.now() >= until) {
            timer = setTimeout(chunk, 0)
            return
          }
        }
        setResults({ rows, count, query })
        scheduled = false
        if (dirty) request.current()
      }
      chunk()
    }
    request.current = () => {
      dirty = true
      if (scheduled) return
      scheduled = true
      timer = setTimeout(search, 200)
    }
    timer = setTimeout(search, 100)
    return () => { clearTimeout(timer); request.current = null }
  }, [query, store, before, historyError])
  const cards = query && compactions.map(c => `${c.id}/${c.status}/${c.summary?.length}/${c.error}`).join('|')
  useEffect(() => { request.current?.() }, [model, version, cards])
  const current = Math.min(position, Math.max(0, results.count - 1))
  const hit = useMemo(() => {
    for (const [key, row] of results.rows) {
      if (current >= row.end) continue
      let offset = current - row.first
      for (const field of row.fields) {
        if (offset < field.offsets.length) return { key, field, offset, query: results.query }
        offset -= field.offsets.length
      }
    }
  }, [results, current])
  const hitId = hit && query === results.query && `${hit.key}/${hit.field.block}/${hit.field.selector}/${hit.field.child}/${hit.field.offsets[hit.offset]}/${current}/${query}`
  useLayoutEffect(() => { if (hitId) show({ key: hit.key, search: true }) }, [hitId, show])
  const step = delta => {
    if (results.count === 1) show({ key: hit.key, search: true })
    else if (results.count) setPosition((current + delta + results.count) % results.count)
  }
  return { input, value, setValue, results, current, hit, step, loading: query !== results.query,
    incomplete: !!(query && before && historyError), retry: () => store.history.ensure(0).catch(()=>{}) }
}

export function FindBar({ search, close }) {
  const { input, value, setValue, results, current, step, loading } = search
  return <div className="ot-find" role="search">
    <Search/><input aria-label="查找当前对话" placeholder="查找当前对话" ref={input} value={value} onChange={e => setValue(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); step(e.shiftKey ? -1 : 1) } }}/>
    {search.incomplete ? <button onClick={search.retry}>历史未读全，重试</button> :
      <span aria-live="polite">{loading ? '查找中' : results.count ? `${current + 1} / ${results.count}` : value.trim() ? '无匹配' : ''}</span>}
    <button className="icon" title="上一处 · Shift + Enter" disabled={!results.count} onClick={() => step(-1)}><ChevronUp/></button>
    <button className="icon" title="下一处 · Enter" disabled={!results.count} onClick={() => step(1)}><ChevronDown/></button>
    <button className="icon" title="关闭查找 · Esc" onClick={close}><X/></button>
  </div>
}

function rangesIn(root, field, query) {
  const container = field.selector ? root.querySelectorAll(field.selector)[field.ordinal] : root
  const node = field.child ? container?.querySelector(field.child) : container
  if (!node) return []
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
  const pieces = []
  let text = ''
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.length || n.parentElement.closest('.oc-code > div, .ot-excerpt') || n.parentElement.closest('button') && !node.matches('b')) continue
    pieces.push({ node: n, offset: text.length })
    text += n.data
  }
  const ranges = []
  let part = 0
  const locate = offset => {
    while (part + 1 < pieces.length && pieces[part + 1].offset <= offset) part++
    return [pieces[part].node, offset - pieces[part].offset]
  }
  for (const hit of text.matchAll(new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu'))) {
    const range = new Range()
    range.setStart(...locate(hit.index))
    const [last, offset] = locate(hit.index + hit[0].length - 1)
    range.setEnd(last, offset + 1)
    ranges.push(range)
  }
  return ranges
}

// CSS highlights leave React's text nodes and Markdown links untouched. If a
// match only occurs in source syntax, show that exact excerpt next to the row.
export function MarkedContent({ matches, query, hit, children }) {
  const root = useRef(null)
  const [excerpt, setExcerpt] = useState(false)
  useLayoutEffect(() => {
    if (!matches || !CSS.highlights) { setExcerpt(!!hit); return }
    const registry = CSS.highlights
    for (const name of ['forge-find', 'forge-current']) if (!registry.has(name)) registry.set(name, new Highlight())
    const all = registry.get('forge-find'), current = registry.get('forge-current')
    const node = root.current
    let marked = [], active
    function clear() {
      for (const range of marked) all.delete(range)
      if (active) current.delete(active)
      marked = []
      active = null
      delete node.currentMatch
    }
    function paint() {
      clear()
      for (const field of matches.fields) {
        const ranges = rangesIn(node, field, query)
        for (const range of ranges) { all.add(range); marked.push(range) }
        if (hit?.field === field && ranges.length === field.offsets.length) active = ranges[hit.offset]
      }
      if (active) { current.add(active); node.currentMatch = active }
      setExcerpt(!!hit && !active)
    }
    paint()
    const observer = new MutationObserver(paint)
    observer.observe(node, { subtree: true, characterData: true, childList: true })
    return () => { observer.disconnect(); clear() }
  }, [matches, hit, query])
  const at = hit?.field.offsets[hit.offset], text = hit?.field.text
  return <>
    <div className="ot-content" ref={root}>{children}</div>
    {hit && excerpt && <div className="ot-excerpt">{text.slice(Math.max(0, at - 45), at)}<mark>{text.slice(at, at + query.length)}</mark>{text.slice(at + query.length, at + query.length + 55)}</div>}
  </>
}
