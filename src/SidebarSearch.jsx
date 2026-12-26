import React, { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { Archive } from 'lucide-react'
import { nearMatcher } from '../backend/near-match.mjs'

export const searchModes = { both: '标题和正文', title: '只搜标题', body: '只搜正文' }
export const searchBatch = { title: 5, body: 6, legacy: 6, nearTitle: 5, nearBody: 6 }
const sections = { title: '标题', body: '正文', legacy: '原版搜索', nearTitle: '相近标题', nearBody: '相近正文' }
const roles = { user: '用户', assistant: '助手' }
const localPreview = ['agy']

export function entryTitle({ session, fuseName }) {
  const title = session.title?.trim()
  if (fuseName && (!title || title === '新对话' || title.startsWith('[Fuse ·'))) return `Fuse · ${fuseName}`
  return title
}

// Streaming activity replaces the entry objects, but usually leaves their titles unchanged.
function titleMatcher(text) {
  const matcher = nearMatcher(text)
  if (!matcher) return null
  const cache = new Map()
  return title => {
    const cached = cache.get(title)
    if (cached !== undefined) return cached
    const match = matcher.find(title)
    cache.set(title, match)
    return match
  }
}

function indexHits(groups) {
  const hits = new Map()
  for (const hit of groups) hits.set(hit.id, hit)
  return hits
}

export function useSidebarSearch(sources, text, mode, standalone, currentOnly, entries) {
  const [result, setResult] = useState(null)
  const [nearResult, setNearResult] = useState(null)
  const findTitle = useMemo(() => titleMatcher(text), [text])
  const deferredText = useDeferredValue(text)
  const waitingTitle = mode !== 'body' && findTitle && deferredText !== text
  const [revision, refresh] = useState(0)
  const single = sources.length === 1 && sources[0]
  const method = !text || mode === 'title' ? null : single === 'omp' ? 'searchBody' : standalone ? 'archiveSearch' : null
  const legacy = currentOnly && single === 'omp-legacy' && mode === 'both'
  const current = method && result?.sources === sources && result.text === text && result.revision === revision && result.legacy === legacy ? result : null
  useEffect(() => {
    setResult(null)
    if (!method) return
    const off = standalone && window.forge.on(event => {
      if (event.type === 'searchIndex' && event.phase !== 'running' && sources.includes(event.source)) refresh(n => n + 1)
    })
    let stale = false
    const timer = setTimeout(async () => {
      const next = { sources, text, revision, legacy }
      try {
        const data = await window.forge.call(method, method === 'searchBody' ? { text } : { text, sources })
        if (stale) return
        next.hits = indexHits(data.groups)
        next.incomplete = data.incomplete
        // The old OMP lookup also checks paths, IDs and tools. Never treat it as a body hit.
        if (legacy && data.incomplete?.includes('omp-legacy')) {
          setResult({ ...next, pending: true })
          next.legacyIds = new Set(await window.forge.call('legacySearch', { text }))
        }
      } catch (error) {
        next.error = `${next.hits ? '原版' : '正文'}搜索失败：${error.message || error}`
      }
      if (!stale) setResult(next)
    }, legacy ? 300 : 150)
    return () => { stale = true; clearTimeout(timer); if (off) off() }
  }, [method, text, sources, standalone, legacy, revision])
  const previewSources = standalone ? current?.incomplete : localPreview
  const exact = useMemo(() => {
    const hits = current?.hits
    if (!text || mode === 'title' || !previewSources?.length) return hits
    let combined
    for (const entry of entries) {
      const source = entry.session.source || 'omp'
      if (source === 'omp' || !previewSources.includes(source) || hits?.has(entry.sid) || !entry.preview?.toLowerCase().includes(text)) continue
      combined ??= new Map(hits)
      combined.set(entry.sid, { preview: true, snippet: entry.preview })
    }
    return combined || hits
  }, [current?.hits, previewSources, entries, text, mode])

  // Each completed exact request owns a fresh hits map. Keep the source key stable
  // across streaming updates, and let a hit suppress suggestions only in its source.
  const request = standalone && findTitle && current?.hits
  const scope = useMemo(() => {
    if (!request) return ''
    if (!exact.size) return JSON.stringify(sources)
    const covered = new Set()
    for (const entry of entries) {
      if (exact.has(entry.sid)) covered.add(entry.session.source || 'omp')
      if (covered.size === sources.length) return ''
    }
    return JSON.stringify(sources.filter(source => !covered.has(source)))
  }, [request, exact, entries, sources])
  useEffect(() => {
    setNearResult(null)
    if (!scope) return
    let stale = false
    window.forge.call('archiveSearch', { text, sources: JSON.parse(scope), near: true }).then(data => {
      if (!stale) setNearResult({ request, scope, hits: indexHits(data.groups), incomplete: data.incomplete })
    }, error => {
      if (!stale) setNearResult({ request, scope, error: `相近正文搜索失败：${error.message || error}` })
    })
    return () => { stale = true }
  }, [request, text, scope])
  const near = nearResult?.request === request && nearResult?.scope === scope ? nearResult : null
  const incomplete = near?.incomplete?.length ? [...new Set([...(current.incomplete || []), ...near.incomplete])] : current?.incomplete
  const loading = method && !current ? '正在搜索正文' : waitingTitle ? '正在搜索相近标题' :
    scope && !near ? '正在搜索相近正文' : current?.pending ? '正在执行原版搜索' : ''
  return { hits: exact, nearHits: near?.hits, findTitle: waitingTitle ? null : findTitle, legacyIds: current?.legacyIds,
    incomplete, loading, error: current?.error || near?.error, retry: () => refresh(n => n + 1) }
}

// Count a conversation only once even if it matches in multiple sections.
export function searchRows(entries, text, mode, { hits, nearHits, findTitle, legacyIds }, limits, order, groups) {
  const titles = [], bodies = [], legacy = [], nearTitles = [], nearBodies = [], matched = [], rows = []
  for (const entry of entries) {
    const value = mode !== 'body' && entryTitle(entry)
    const title = value && value.toLowerCase().includes(text)
    const match = value && !title && findTitle?.(value)
    const body = mode !== 'title' && hits?.has(entry.sid)
    const hit = mode !== 'title' && !body && nearHits?.get(entry.sid)
    const original = !title && !body && legacyIds?.has(entry.sid)
    if (title) titles.push(entry)
    if (body) bodies.push(entry)
    if (original) legacy.push(entry)
    if (match) nearTitles.push({ key: `nearTitle:${entry.key}`, entry, match })
    if (hit) nearBodies.push({ key: `nearBody:${entry.key}`, entry, hit })
    if (title || match || body || hit || original) matched.push(entry)
  }
  groups.set('none', matched)
  function append(section, items, near) {
    if (!items.length) return
    const label = sections[section], size = items.length, limit = limits[section]
    rows.push({ key: `heading:${section}`, heading: label, size, near })
    for (let i = 0; i < size && i < limit; i++) {
      const entry = items[i]
      rows.push(section === 'body' ? { key: `body:${entry.key}`, entry, hit: hits.get(entry.sid) } : entry)
    }
    if (size > limit) rows.push({ key: `next:${section}`, next: section, label, remaining: size - limit })
  }
  append('title', order.arrange('title', titles))
  append('body', order.arrange('body', bodies))
  if (legacy.length) append('legacy', order.arrange('legacy', legacy))
  append('nearTitle', nearTitles.sort((a, b) => a.match.distance - b.match.distance), 'title')
  append('nearBody', nearBodies.sort((a, b) => a.hit.distance - b.hit.distance), 'body')
  return { rows, count: matched.length }
}

export function highlighted(value, text, excerpt = false, match) {
  if (match) {
    const { matchedText } = match
    const at = excerpt ? value.indexOf(matchedText) : match.start
    if (at < 0) return <mark>{matchedText}</mark>
    const start = Math.max(0, at - (excerpt ? 8 : 3))
    return <>{start > 0 && '…'}{value.slice(start, at)}<mark>{matchedText}</mark>{value.slice(at + matchedText.length)}</>
  }
  const lower = value.toLowerCase()
  let at = lower.indexOf(text)
  if (at < 0) return value
  // Leave room for the match in a two-line preview even in a narrow rail.
  const start = excerpt && at > 8 ? at - 8 : 0
  const parts = []
  if (start) parts.push('…')
  let from = start
  while (at >= 0) {
    if (at > from) parts.push(value.slice(from, at))
    from = at + text.length
    parts.push(<mark key={at}>{value.slice(at, from)}</mark>)
    at = lower.indexOf(text, from)
  }
  if (from < value.length) parts.push(value.slice(from))
  return parts
}

export function BodyResult({ entry, hit, title, sourceLabel, text, time, cursor, active, onClick, onContextMenu }) {
  const role = roles[hit.role] || hit.role
  const near = !!hit.matchedText
  const date = hit.timestamp != null ? new Date(hit.timestamp).toLocaleString() : ''
  return <button className={`on-body-result${cursor ? ' cursor' : ''}${active ? ' active' : ''}`}
    data-source={entry.session.source || 'omp'} data-near={near ? 'body' : undefined}
    title={[sourceLabel, title, role, date, hit.snippet].filter(Boolean).join('\n')} onClick={onClick} onContextMenu={onContextMenu}>
    <span className="on-result-header"><small className="on-result-source">{sourceLabel}</small>
      <span className="on-result-title">{entry.data.archived && <Archive aria-label="已归档" />}{title}</span>
    </span>
    <span className="on-result-preview">{highlighted(hit.snippet, text, true, near && hit)}</span>
    <span className="on-result-meta">
      {role && <span>{role}</span>}{date && <time title={date}>{time}</time>}<span>{near ? '近似匹配' : hit.preview ? '预览匹配' : `${hit.count} 条匹配`}</span>
    </span>
  </button>
}
