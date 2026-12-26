import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { historyLookup, hitAt, matchAt, nextRange, revealMatch, searchPattern, searchSince, selection, timelineScanner } from './timelineSearchModel.mjs'

const settingsKey = 'forge.timelineSearch'
const fields = { summary: '压缩摘要', tools: '工具名称、参数和结果', thinking: '公开思考与思考摘要' }
const defaults = { all: false, summary: false, tools: false, thinking: false }
function readOptions() {
  let saved
  try { saved = JSON.parse(localStorage.getItem(settingsKey)) } catch { return defaults }
  return Object.fromEntries(Object.keys(defaults).map(key => [key, saved?.[key] === true]))
}

const none = { count: 0, rows: new Map(), matches: [], query: '' }

export function useSearch({ model, store, compactions, version, show }) {
  const input = useRef(null)
  const [options, setOptions] = useState(readOptions)
  const [request, setRequest] = useState({ value: '' })
  const [state, setState] = useState(null)
  const setValue = useCallback(value => setRequest({ value }), [])
  const openHit = useCallback(({ searchText, index }) => setRequest({ value: searchText, index, days: 0 }), [])
  const days = request.days ?? (options.all ? 0 : 2)
  const query = request.value.trim()
  const history = store.history
  const latest = useRef(null), controller = useRef(null)
  latest.current = { model, store, compactions, show, structure: store.structure, before: history?.before }
  useEffect(() => {
    const sync = e => { if (!e.key || e.key === settingsKey) setOptions(readOptions()) }
    window.addEventListener(settingsKey, sync)
    window.addEventListener('storage', sync)
    return () => { window.removeEventListener(settingsKey, sync); window.removeEventListener('storage', sync) }
  }, [])
  function change(key, value) {
    localStorage.setItem(settingsKey, JSON.stringify({ ...options, [key]: value }))
    window.dispatchEvent(new Event(settingsKey))
    if (key === 'all') setValue(request.value)
  }

  // One job per input/range. Page arrivals while locating a match only mark
  // the job dirty. They neither restart the IPC query nor scan partial pages.
  const job = useMemo(() => ({ request, options, history, store }), [request, options, history, store])
  useEffect(() => {
    if (!query) { setState(null); return }
    const lookup = historyLookup(store, query, options)
    const scan = timelineScanner(query, options)
    let timer, cancelled = false, running = false, dirty = false
    let results = none, current = 0, error = '', deferred = []
    function publish() {
      const pending = matchAt(results, current)?.pending
      setState({ job, results, current, error, loading: !!pending && !error })
      if (pending && !error) schedule(0)
    }
    function schedule(delay = 150) {
      if (running) { dirty = true; return }
      if (timer != null && delay) return
      clearTimeout(timer)
      timer = setTimeout(run, delay)
    }
    async function run() {
      timer = undefined
      running = true
      dirty = false
      const selected = matchAt(results, current)
      if (selected?.pending && !error && (selected.card ? selected.index < history.before : store.messages[selected.index]?.deferred)) {
        try {
          await revealMatch(history, selected)
          if (store.messages[selected.index]?.deferred && !selected.card) throw Error('未能读取目标消息，请重试')
        } catch (e) {
          if (cancelled) return
          error = e.message || '读取历史失败'
          running = false
          publish()
          return
        }
        if (cancelled) return
      }
      const since = searchSince(store.messages, days)
      if (!error) try {
        deferred = await lookup(since)
      } catch (e) {
        error = e.message || '读取历史失败'
      }
      if (cancelled) return
      const snapshot = latest.current
      dirty = false
      // Page data may already have replaced the placeholders before React has
      // committed the corresponding rows. Wait for that projection, or the
      // selected message could disappear from both halves of the result.
      const iterator = scan(snapshot, since, deferred)
      function chunk() {
        if (snapshot.structure !== store.structure || snapshot.before !== history?.before) {
          running = false
          if (snapshot.model !== latest.current.model) schedule(0)
          return
        }
        const until = performance.now() + 6
        do {
          const step = iterator.next()
          if (!step.done) continue
          const previous = { results, current }
          results = step.value
          current = selection(results, snapshot.model, request.index, previous)
          running = false
          publish()
          if (dirty) schedule()
          return
        } while (performance.now() < until)
        timer = setTimeout(chunk, 0)
      }
      chunk()
    }
    controller.current = {
      schedule,
      step(delta) {
        if (!results.count) return
        if (results.count === 1 && !results.matches[0].pending) return latest.current.show({ key: results.matches[0].key, search: true })
        current = (current + delta + results.count) % results.count
        publish()
      },
      retry() {
        error = ''
        setState({ job, results, current, error, loading: true })
        schedule(0)
      }
    }
    schedule(request.index == null ? 90 : 0)
    return () => { cancelled = true; clearTimeout(timer); controller.current = null }
  }, [job])
  const cards = query && options.summary && compactions.map(c => `${c.id}/${c.status}/${c.summary?.length}/${c.error}`).join('|')
  useEffect(() => { controller.current?.schedule() }, [model, version, cards, history?.before])
  const active = state?.job === job ? state : null
  const results = active?.results ?? none, current = active?.current ?? 0
  const hit = useMemo(() => hitAt(results, current), [results, current])
  const hitId = hit && `${hit.key}/${hit.field.block}/${hit.field.selector}/${hit.field.ordinal}/${hit.field.child}/${hit.field.offsets[hit.offset]}/${query}`
  useLayoutEffect(() => { if (hitId) latest.current.show({ key: hit.key, search: true }) }, [hitId])
  return { input, value: request.value, setValue, openHit, results, current, hit, options, change, days,
    more: () => setRequest({ value: request.value, days: nextRange[days] }),
    step: delta => controller.current?.step(delta), loading: !!query && (!active || active.loading),
    error: active?.error, retry: () => controller.current?.retry() }
}

const rangeLabel = days => days ? `近 ${days} 天` : '全部'
export function FindBar({ search, close }) {
  const { input, value, setValue, results, current, step, loading, days, options, change } = search
  const [menu, setMenu] = useState(false)
  const panel = useRef(null)
  const group = useId()
  useEffect(() => {
    if (!menu) return
    const dismiss = e => { if (!panel.current?.contains(e.target)) setMenu(false) }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('focusin', dismiss) }
  }, [menu])
  return <div className="ot-find" role="search" onKeyDown={e => {
    if (menu && e.key === 'Escape') { e.stopPropagation(); setMenu(false); input.current?.focus() }
  }}>
    <div ref={panel}>
      <button className="icon ot-find-options" aria-label="查找选项" title="查找选项" aria-expanded={menu} onClick={() => setMenu(!menu)}><Search/></button>
      {menu && <div className="ot-find-menu" role="group" aria-label="查找选项">
        <strong>默认查找范围</strong>
        <label><input type="radio" name={group} value="progressive" checked={!options.all} onChange={() => change('all', false)}/>渐进查找（近 2 天起）</label>
        <label><input type="radio" name={group} value="all" checked={options.all} onChange={() => change('all', true)}/>默认查找全部</label>
        <strong>除用户和助手正文外，还查找</strong>
        {Object.entries(fields).map(([key, title]) => <label key={key}><input type="checkbox" name={key} checked={options[key]} onChange={e => change(key, e.target.checked)}/>{title}</label>)}
      </div>}
    </div>
    <input aria-label="查找当前对话" placeholder="查找当前对话" ref={input} value={value} onChange={e => setValue(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); step(e.shiftKey ? -1 : 1) } }}/>
    <span aria-live="polite">{results.count ? `${current + 1} / ${results.count}` : loading ? '查找中' : search.error ? '未查完' : value.trim() ? '无匹配' : ''}</span>
    <button className="icon" title="上一处 · Shift + Enter" disabled={!results.count} onClick={() => step(-1)}><ChevronUp/></button>
    <button className="icon" title="下一处 · Enter" disabled={!results.count} onClick={() => step(1)}><ChevronDown/></button>
    <button className="icon" title="关闭查找 · Esc" onClick={close}><X/></button>
    <div className="ot-find-scope">
      <span className="ot-find-range" title="按对话最后一条有效消息的时间计算">{rangeLabel(days)}</span>
      {days > 0 && <button className="ot-find-more" disabled={!value.trim()} onClick={search.more}>搜索更多 · {rangeLabel(nextRange[days])}</button>}
      {search.error ? <button className="ot-find-retry" title={search.error} onClick={search.retry}>历史未读全，重试</button> :
        loading && !!results.count && <span>正在定位…</span>}
    </div>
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
  for (const hit of text.matchAll(searchPattern(query))) {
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
  }, [matches?.fields, hit, query])
  const at = hit?.field.offsets[hit.offset], text = hit?.field.text
  return <>
    <div className="ot-content" ref={root}>{children}</div>
    {hit && excerpt && <div className="ot-excerpt">{text.slice(Math.max(0, at - 45), at)}<mark>{text.slice(at, at + query.length)}</mark>{text.slice(at + query.length, at + query.length + 55)}</div>}
  </>
}
