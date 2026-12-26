import React, { useCallback, useLayoutEffect, useMemo, useState } from 'react'
import { AlertCircle, Ban, CheckCircle2, ChevronRight, ChevronsDownUp, LoaderCircle } from 'lucide-react'
import CompactionContext from './CompactionContext.jsx'
import './compactions.css'

const timestamp = t => typeof t === 'number' ? t : Date.parse(t)
const statusNames = { running:'正在压缩', done:'已压缩', failed:'压缩失败', skipped:'已跳过压缩', cancelled:'已取消压缩' }
const reasons = { threshold:'达到压缩阈值', overflow:'上下文溢出', idle:'空闲维护', incomplete_response:'响应未完成' }
const stages = { preparing:'准备上下文', summarizing:'生成摘要', compacting:'压缩上下文', saving:'写入会话', retrying:'正在重试' }

function fromSummary(m,index) {
  return {
    id:`native-${m.id ?? index}`, nativeEntryId:m.id, status:'done', at:index, ended:timestamp(m.timestamp),
    summary:m.summary || m.shortSummary, tokensBefore:m.tokensBefore, tokensAfter:m.tokensAfter,
    method:m.method, warning:m.warning, durationMs:m.durationMs, firstKeptEntryId:m.firstKeptEntryId
  }
}
function sameCommit(a,b) {
  if (b.status !== 'done') return false
  if (a.nativeEntryId && b.nativeEntryId) return a.nativeEntryId === b.nativeEntryId
  if (a.firstKeptEntryId && b.firstKeptEntryId && a.firstKeptEntryId !== b.firstKeptEntryId) return false
  if (a.summary && b.summary && a.summary === b.summary) return true
  return a.ended && b.ended && Math.abs(a.ended-b.ended) < 1500
}
function mergeFields(a,b) {
  const merged = {...a}
  for (const [key,value] of Object.entries(b)) if (value != null && !Number.isNaN(value)) merged[key] = value
  return merged
}
// Reserve strong matches before falling back to summary text. A repeated
// summary on an older commit must not consume a newer event's anchor.
function pairCommits(commits, candidates) {
  const pairs = [], matches = new Map()
  for (const commit of commits) {
    for (const row of candidates) {
      if (!sameCommit(commit,row)) continue
      const delta = Number.isFinite(commit.ended) && Number.isFinite(row.ended)
        ? Math.abs(commit.ended-row.ended) : Infinity
      const text = commit.summary && commit.summary === row.summary
      // Nearby completions can be distinct. Conflicting summaries need a
      // shared retained entry to corroborate a time-only match.
      const exact = commit.nativeEntryId && commit.nativeEntryId === row.nativeEntryId
      const sharedEntry = commit.firstKeptEntryId && commit.firstKeptEntryId === row.firstKeptEntryId
      if (!exact && !text && commit.summary && row.summary && !sharedEntry) continue
      pairs.push({commit,row,rank:exact ? -1 : delta < 1500 ? (text ? 0 : 1) : 2,delta})
    }
  }
  pairs.sort((a,b) => a.rank-b.rank || a.delta-b.delta)
  const remaining = new Set(candidates)
  for (const {commit,row} of pairs) {
    if (matches.has(commit) || !remaining.delete(row)) continue
    matches.set(commit,row)
  }
  return {matches,remaining}
}

function latestById(rows) {
  const latest = new Map()
  for (const row of rows) {
    const record = {...row}
    // Only a transcript marker carries an absolute message index.
    delete record.at
    for (const field of ['started','ended']) {
      if (typeof record[field] === 'string') record[field] = timestamp(record[field])
    }
    latest.set(row.id,record)
  }
  return latest
}

export function restored(messages,rows,native) {
  const commits = latestById(native)
  const events = [...latestById(rows).values()]
  const anchors = new Set([...events,...commits.values()].map(row => timestamp(row.anchor)).filter(Number.isFinite))
  const markers = new Map(), positions = new Map()
  const times = messages.map((m,i) => {
    const time = timestamp(m.timestamp)
    if (anchors.has(time)) positions.set(time,i+1)
    if (m.role === 'compactionSummary') {
      const marker = fromSummary(m,i)
      if (m.id != null && commits.has(marker.id)) {
        commits.set(marker.id,{...mergeFields(marker,commits.get(marker.id)),at:i})
      } else markers.set(marker.id,marker)
    }
    return time
  })
  const unmarked = [...commits.values()].filter(row => row.at == null)
  // With only summary text to go on, the rebuilt context retains the newest.
  const paired = pairCommits(unmarked.reverse(),[...markers.values()].reverse())
  for (const [commit,marker] of paired.matches) {
    commits.set(commit.id,{...mergeFields(marker,commit),at:marker.at})
  }
  const all = [...commits.values(),...paired.remaining]
  const {matches,remaining} = pairCommits(all,events)
  const records = []
  function insert(record,markerAt) {
    // RPC counts refer to the rebuilt context, not the displayed history.
    let at = markerAt ?? positions.get(timestamp(record.anchor))
    if (at == null) {
      const when = Number.isFinite(record.started) ? record.started : record.ended
      // A leading summary may be newer than the retained messages. Require
      // evidence on the left before assigning a time-based boundary.
      const previous = Number.isFinite(when) ? times.findLastIndex(time => time <= when) : -1
      if (previous >= 0) at = previous+1
      else if (record.status === 'running') at = messages.length
    }
    if (at != null) records.push({...record,at})
  }
  for (const commit of all) {
    const match = matches.get(commit)
    if (!match) insert(commit,commit.at)
    else {
      const merged = mergeFields(match,commit)
      if (commit.tokensAfter != null) merged.snapshot = false
      insert({...merged,id:match.id,ended:match.ended || commit.ended},commit.at)
    }
  }
  for (const row of remaining) insert(row)
  return records.sort((a,b) => a.at-b.at || (a.started || a.ended || 0)-(b.started || b.ended || 0))
}

export function useCompactions({id,sid,store,readonly}) {
  const key = sid || store.state?.sessionId || id
  // Only the raw history survives a tab switch. Anchors refer to the current transcript.
  const initial = useMemo(() => {
    const history = store.compactionHistory
    const data = history?.key === key ? history.data : null
    return {data,records:restored(store.messages,data?.rows ?? [],data?.native ?? [])}
  },[store,key])
  const [snapshot,setSnapshot] = useState(null)
  useLayoutEffect(() => {
    let disposed = false
    let records = initial.records
    const live = new Map()
    function render() {
      const byId = new Map(records.map(row => [row.id,row]))
      for (const row of live.values()) {
        let previous = byId.get(row.id)
        if (!previous && row.status === 'done') {
          previous = records.find(r => r.id.startsWith('native-') && byId.has(r.id) && sameCommit(r,row) &&
            (r.nativeEntryId && row.nativeEntryId || Math.abs(r.ended-row.ended) < 1500))
          if (previous) byId.delete(previous.id)
        }
        byId.set(row.id,{...mergeFields(previous,row),at:row.boundary})
      }
      setSnapshot({store,key,records:[...byId.values()].sort((a,b) => a.at-b.at)})
    }
    const off = window.forge.on(event => {
      if (event.type !== 'compaction' || event.sid !== key) return
      store.compactionHistory = null
      const row = event.record
      const previous = live.get(row.id)
      let boundary = previous?.boundary ?? records.find(r => r.id === row.id)?.at
      if (boundary == null) {
        const anchor = row.anchor == null ? -1 : store.messages.findLastIndex(m => m.timestamp === row.anchor)
        boundary = anchor >= 0 ? anchor + 1 : store.messages.length
      }
      live.set(row.id,{...mergeFields(previous,row),boundary})
      render()
    })
    let history = store.compactionHistory
    if (history?.key !== key) {
      history = {key,request:window.forge.call('compactions',{id,sid:key,readonly})}
      store.compactionHistory = history
    }
    if (!history.data || history.data !== initial.data) history.request.then(data => {
      // A live event may have detached this request. Never put it back on the store.
      history.data = data
      if (disposed) return
      records = restored(store.messages,data.rows,data.native)
      render()
    },error => {
      if (store.compactionHistory === history) store.compactionHistory = null
      if (!disposed) console.warn('无法读取压缩记录',error)
    })
    return () => { disposed = true; off() }
  },[key,id,store,readonly,initial])
  return snapshot?.store === store && snapshot.key === key ? snapshot.records : initial.records
}

function elapsed(ms) {
  const s = Math.max(0,ms)/1000
  if (s < 60) return `${s.toFixed(1)} 秒`
  return `${Math.floor(s/60)} 分 ${Math.floor(s%60)} 秒`
}
function Duration({record:r}) {
  const [now,setNow] = useState(Date.now)
  const ticking = r.status === 'running' && !!r.started
  useLayoutEffect(() => {
    if (!ticking) return
    const timer = setInterval(() => setNow(Date.now()),250)
    return () => clearInterval(timer)
  },[ticking])
  const ms = r.durationMs ?? ((ticking ? now : r.ended) - r.started)
  if (Number.isFinite(ms)) return <span>{elapsed(ms)}</span>
  if (!r.ended) return null
  return <time title="完成时间">{new Date(r.ended).toLocaleTimeString('zh-CN')}</time>
}
const tokens = n => n >= 1000 ? `${+(n/1000).toFixed(1)}K` : n.toLocaleString('zh-CN')
function CompactionDetails({record:r,id,sid,onToggle,onLocateTurn}) {
  const locate = useCallback(turn => onLocateTurn(turn,r.at),[onLocateTurn,r.at])
  return <CompactionContext key={`${sid}/${id}/${r.nativeEntryId}/${r.firstKeptEntryId}`}
    id={id} sid={sid} entryId={r.nativeEntryId} firstKeptEntryId={r.firstKeptEntryId} onToggle={onToggle} onLocateTurn={onLocateTurn && locate}>
    {r.summary ? <div className="occ-summary" tabIndex={0}>{r.summary}</div> : <div>此记录未附带摘要</div>}
  </CompactionContext>
}
export function CompactionCard({record:r,id,sid,forcedOpen = false,onToggle,onLocateTurn}) {
  const running = r.status === 'running'
  const [expanded,setExpanded] = useState(false)
  const open = expanded || forcedOpen || running
  const Glyph = running ? LoaderCircle : r.status === 'done' ? CheckCircle2 : r.status === 'failed' ? AlertCircle : Ban
  const before = r.tokensBefore, after = r.tokensAfter
  const reason = r.reason && (reasons[r.reason] || r.reason)
  const method = r.method && (r.method === 'compact' ? '摘要压缩' : r.method)
  const time = r.ended || r.started
  const seconds = (r.durationMs ?? (r.ended - r.started)) / 1000
  const throughput = r.status === 'done' && seconds > 0 && before > after && after != null ? (before-after)/seconds : null
  return <section className="oc-compression" data-status={r.status}>
    <button type="button" className="occ-head" aria-expanded={open} aria-disabled={running || forcedOpen} onClick={event => {
      if (running || forcedOpen) return
      onToggle?.(event.currentTarget)
      setExpanded(!expanded)
    }}>
      <Glyph className="occ-status" size={15}/>
      <strong>{r.kind === 'manual' ? '手动 · ' : r.kind === 'auto' ? '自动 · ' : ''}{statusNames[r.status]}</strong>
      {(before != null || after != null) && <span className="occ-change">
        {before != null ? tokens(before) : '—'}{!running && <> → {after != null ? `${r.snapshot ? '≈' : ''}${tokens(after)}` : '—'}</>}
      </span>}
      <Duration record={r}/>
      <ChevronRight size={14} className="occ-toggle"/>
    </button>
    {open && <div className="occ-body">
      {running && <div className="occ-stage"><ChevronsDownUp size={14}/>{stages[r.stage] || r.stage || '等待 OMP 返回压缩结果'}
        {r.percent != null && <><progress max="100" value={r.percent} aria-label="压缩进度"/>{r.percent}%</>}
      </div>}
      <div className="occ-meta">
        {time > 0 && <time>{new Date(time).toLocaleString('zh-CN')}</time>}
        {reason && <span>{reason}</span>}{method && <span>{method}</span>}
        {r.speed != null && <span>{r.speed.toLocaleString('zh-CN')} token/s</span>}
        {throughput != null && <span title="净减少的上下文 Token 除以本次总耗时">平均腾出 {tokens(Math.round(throughput))} token/s</span>}
      </div>
      {(before != null || after != null) && <div className="occ-meta">
        {before != null && <span>压缩前 {before.toLocaleString('zh-CN')} tokens</span>}
        {after != null && <span>{r.snapshot ? '压缩后窗口占用约' : '压缩后'} {after.toLocaleString('zh-CN')} tokens</span>}
        {before > 0 && after != null && after < before && <span>减少 {((1-after/before)*100).toFixed(1)}%</span>}
      </div>}
      {r.error && <div className="occ-message">{r.error}</div>}
      {r.warning && <div className="occ-message">{r.warning}</div>}
      {r.status === 'done' ? <CompactionDetails key={forcedOpen ? 'search' : 'read'} record={r} id={id} sid={sid}
        onToggle={onToggle} onLocateTurn={onLocateTurn}/> : r.summary && <div className="occ-summary" tabIndex={0}>{r.summary}</div>}
    </div>}
  </section>
}
