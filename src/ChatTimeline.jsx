import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {createPortal} from 'react-dom'
import TurnRail from './TurnRail.jsx'
export const TimelineToolbar=React.createContext(null)
import { Bookmark, ChevronRight, CircleAlert, Clock3, FileDiff, ListTree, Search, Undo2 } from 'lucide-react'
import BusyDots from './BusyDots.jsx'
import { useElapsedClock } from './chatPaint.js'
import { ChatMessage, fileBadge } from './ChatMessage.jsx'
import { collectTurnFileChanges, describeTurnFocus, formatWorkedFor } from './toolSummary.js'
import { Plan, PlanChip, resultPlan } from './ProgressShelf.jsx'
import { displayed, elapsed, human, project, stageTimes, stamp } from './timelineModel.js'
import { isReply } from '../backend/message-clock.mjs'
import useTimelineWindow from './useTimelineWindow.js'
import { rowIndex } from './historyPages.mjs'
import { canForkMessage, rewindBlocked } from './chatRewind.mjs'
import { replyStart } from './replyStart.mjs'
import { useStepExpiry } from './stepTiming.js'
import { Directory, Rewind, useNavigation } from './TimelineNavigation.jsx'
import { FindBar, MarkedContent, useSearch } from './TimelineSearch.jsx'
import './timeline.css'

export { locateMessage } from './TimelineNavigation.jsx'

const noSubscription = () => () => {}
const complete = () => 'complete'

// Only the last open process panel and the trailing reply belong to this jump.
const nestedScrollers = '.ot-tray, .oc-thinking > div, .oc-tool-detail pre, .oc-agent-prompt, .oc-tool-links[data-agents], .oc-job-notice + .oc-plain, .oc-code pre'
function useNestedTail(view, trayKey, replyKey) {
  const [above, setAbove] = useState(false)
  const lastAbove = useRef(false)
  const updateAbove = useCallback(value => {
    if (lastAbove.current === value) return
    lastAbove.current = value
    setAbove(value)
  }, [])
  const pending = useRef(false)
  const boxes = useRef([])
  const { list, start, end, jump } = view
  useLayoutEffect(() => {
    const roots = [trayKey, replyKey].filter(Boolean).map(key =>
      list.current.querySelector(`:scope > [data-unit="${CSS.escape(key)}"]`)).filter(Boolean)
    const sync = () => updateAbove(boxes.current.some(el => el.clientHeight && el.scrollHeight - el.clientHeight - el.scrollTop > 2))
    const resize = new ResizeObserver(sync)
    const collect = () => {
      resize.disconnect()
      boxes.current = roots.flatMap(root => [...root.querySelectorAll(nestedScrollers)])
      for (const box of boxes.current) resize.observe(box)
      sync()
    }
    // New words are plain text spans. Only structural edits can add or
    // remove scroll containers. Existing containers can still gain content.
    const changes = new MutationObserver(records => {
      for (const record of records) {
        for (const nodes of [record.addedNodes, record.removedNodes]) {
          for (const node of nodes) {
            if (node.nodeType === 1 && (node.localName !== 'span' || node.childElementCount)) return collect()
          }
        }
      }
      if (boxes.current.length) sync()
    })
    for (const root of roots) {
      root.addEventListener('scroll', sync, true)
      changes.observe(root, { childList: true, subtree: true })
    }
    collect()
    return () => {
      changes.disconnect()
      resize.disconnect()
      for (const root of roots) root.removeEventListener('scroll', sync, true)
    }
  }, [list, start, end, trayKey, replyKey, updateAbove])
  // The outer jump may first need to mount the last virtual page.
  useLayoutEffect(() => {
    if (!pending.current) return
    pending.current = false
    for (const el of boxes.current) el.scrollTop = el.scrollHeight
    updateAbove(false)
  })
  const jumpToBottom = useCallback(() => {
    pending.current = true
    jump()
    updateAbove(false)
  }, [jump, updateAbove])
  return { above: view.above || above, jumpToBottom, pending, trayKey }
}
export function useTimeline(props) {
  const { session, sid, store, compactions, readonly, moving, refreshing, toast } = props
  useStepExpiry(store)
  useSyncExternalStore(store.history?.subscribe ?? noSubscription, store.history?.status ?? complete)
  const live = !!(store.busy || store.background || store.retrying || store.pending.length)
  const forkDisabled = !!(refreshing || moving || store.forking || store.failed || store.draining)
  const disabled = forkDisabled || rewindBlocked(store)
  const fold = session.config?.autoFold ?? true
  const boundaries = compactions.map(c => `${c.at}:${c.id}`).join('|')
  const [target, setTarget] = useState(null)
  const [overrides, setOverrides] = useState(() => new Map())
  const model = useMemo(() => project(store, compactions, live, overrides), [store, store.messages.length, store.structure, boundaries, live, overrides])
  // A message can end before its turn does. Only the trailing answer owns the
  // progress indicator, never a preceding answer when work resumes below it.
  const tail = model.rows.at(-1)
  const liveReply = tail?.timing?.live && !store.finished.has(tail.index) && !store.failed && !moving &&
    !(store.outgoing && !store.outgoing.queue) && !store.awaiting && !store.compacting ? tail : null
  // Capture only panels the reader actually saw while live. Scrolling through
  // settled history must never reopen a previously collapsed panel.
  const [reading, setReading] = useState(new Set())
  const rememberReading = useCallback((node, list) => {
    const visible = new Set()
    if (node) {
      const view = node.getBoundingClientRect()
      for (const row of list.querySelectorAll(':scope > [data-reading-panel]')) {
        const rect = row.getBoundingClientRect()
        if (rect.bottom > view.top && rect.top < view.bottom) visible.add(row.dataset.unit)
      }
    }
    setReading(old => old.size === visible.size && [...old].every(key => visible.has(key)) ? old : visible)
  }, [])
  const [mode, setMode] = useState(null)
  const [selected, setSelected] = useState(null)
  const [selectedDiffKey, setSelectedDiffKey] = useState(null)
  const [hoveredTrays, setHoveredTrays] = useState(() => new Set())
  const setTrayHovered = useCallback((trayKey, hovering) => {
    setHoveredTrays(prev => {
      if (hovering ? prev.has(trayKey) : !prev.has(trayKey)) return prev
      const next = new Set(prev)
      if (hovering) next.add(trayKey)
      else next.delete(trayKey)
      return next
    })
  }, [])
  useEffect(() => {
    function syncReviewState(e) {
      if (e.detail?.sessionId === session.id) setSelectedDiffKey(e.detail.selectionKey ?? null)
    }
    window.addEventListener('forge:diff-review-state', syncReviewState)
    return () => window.removeEventListener('forge:diff-review-state', syncReviewState)
  }, [session.id])
  const openDiffReview = useCallback((selectionKey, review, label) => {
    setSelectedDiffKey(selectionKey)
    props.open?.({
      kind: 'browser',
      key: 'browser:diff-review',
      title: `审查 · ${label}`,
      url: `forge://review/${encodeURIComponent(label)}`,
      review: { ...review, selectionKey }
    })
  }, [props.open])
  const escape = useRef(null)
  const show = useCallback(location => {
    setTarget(location)
    const index = rowIndex(location.key)
    if (!location.search && store.history?.before > index && store.messages[index]?.deferred) store.history.ensure(index).catch(e => {
      setTarget(current => current === location ? null : current)
      toast(e.message)
    })
  }, [store, toast])
  const search = useSearch({ ...props, model, show })
  const close = useCallback(() => {
    setMode(null)
    search.setValue('')
  }, [search.setValue])
  const history = store.history
  const reply = useMemo(() => replyStart(model.rows, store.messages, history?.before), [model, store, history?.before])
  const seeking = target?.replyHistory
  function goToReply() {
    close()
    if (reply.key) show({ ...reply })
    else setTarget({ replyHistory: history })
  }
  // Keep the request in the normal navigation state so another jump cancels it.
  useEffect(() => {
    if (!seeking) return
    if (seeking !== history || !reply) {
      setTarget(null)
      if (seeking === history) toast('没有可定位的回复正文')
      return
    }
    if (reply.key) return show({ ...reply })
    let cancelled = false
    history.ensure(reply.load).catch(error => {
      if (cancelled) return
      setTarget(null)
      toast(error.message)
    })
    return () => { cancelled = true }
  }, [seeking, history, reply, show, toast])
  const openSearchHit = useCallback(detail => {
    setMode('find')
    search.openHit(detail)
  }, [search.openHit])
  const navigation = useNavigation({ ...props, model, show, close, openSearchHit })
  const key = target?.search ? search.hit?.key : target?.key
  const { items, expanded, trays, memberParent, turnSummaryAnchor, trayKey } = useMemo(() => {
    const expanded = new Set()
    const trays = new Map()
    const memberParent = new Map()
    const absorbed = new Set()
    const turnSummaryAnchor = new Map()
    const segments = []
    let seg = []
    for (const row of model.rows) {
      if (!row.header && row.card == null && human(store.messages[row.index])) {
        if (seg.length) segments.push(seg)
        seg = []
        continue
      }
      seg.push(row)
    }
    if (seg.length) segments.push(seg)

    for (const turnRows of segments) {
      const totals = turnRows.filter(r => r.total)
      if (!totals.length) continue
      // Collect in native block order. A standalone reply, just like a
      // compaction card, separates the thoughts and tools on either side.
      let list = [], panel, lastVisibleAnswer
      function finishPanel() {
        if (panel) {
          trays.set(panel.key, list)
          for (const m of list) {
            memberParent.set(m.key, panel.key)
            if (!m.parent) absorbed.add(m.key)
          }
        }
        list = []
        panel = null
      }
      for (const row of turnRows) {
        if (row.total) {
          panel = row
          lastVisibleAnswer = null
        } else if (!row.header) {
          if (row.parent || row.step != null) list.push(row)
          else {
            finishPanel()
            if (row.card == null) lastVisibleAnswer = row
          }
        }
      }
      finishPanel()
      // The file review still covers the entire user turn exactly once.
      const last = totals.at(-1)
      if (!last.live || lastVisibleAnswer) {
        const summary = totals.length === 1 ? last : {key:totals[0].key, members:totals.flatMap(t => t.members)}
        turnSummaryAnchor.set(lastVisibleAnswer?.key || last.key, summary)
      }
    }
    for (const row of model.rows) {
      if (row.total) {
        const list = trays.get(row.key) || row.members
        const anyThoughtReading = list.some(m => m.step != null && !m.calls && (m.live || m.active))
        const defaultOpen = row.live || anyThoughtReading || reading.has(row.key) || hoveredTrays.has(row.key) || !fold
        if (overrides.get(row.key)?.open ?? defaultOpen) expanded.add(row.key)
      }
      if (row.key === key) {
        const parentKey = row.parent?.key || memberParent.get(row.key)
        if (parentKey) expanded.add(parentKey)
      }
    }
    const items = model.rows.filter(row => {
      if (row.parent) return false
      if (row.header && !row.total) return false
      if (absorbed.has(row.key)) return false
      return true
    })
    // Never present two disjoint pages as adjacent turns.
    let slot = 0
    for (const gap of history?.gaps ?? []) {
      if (!gap.from) continue
      while (slot < items.length && items[slot].index < gap.from) slot++
      items.splice(slot++,0,{key:`gap:${gap.to}`,index:gap.from,gap})
    }
    const lastUser = model.users.at(-1)?.index ?? -1
    const trayKey = items.findLast(row => row.total && row.index > lastUser && expanded.has(row.key))?.key
    return { items, expanded, trays, memberParent, turnSummaryAnchor, trayKey }
  }, [model, overrides, fold, key, store.messages, hoveredTrays, reading])
  const windowTarget = useMemo(() => {
    if (!target || seeking) return null
    const parentKey = memberParent.get(target.key)
    return parentKey ? { ...target, key: parentKey, memberKey: target.key } : target
  }, [target, seeking, memberParent])
  // Capture the boundary once. Later replies and acknowledgements must not move it.
  const [opening] = useState(() => {
    const at = props.openingUnread
    const length = store.messages.length
    if (at == null) return { length }
    const index = at ? store.messages.findIndex(m => m?.role === 'assistant' && stamp(m) === at && (m.deferred || isReply(m))) : -1
    return { length, index: index >= 0 ? index : model.rows.findLast(row => row.timing)?.index }
  })
  const unreadKey = useMemo(() => {
    if (opening.index == null) return
    return items.find(row => row.index >= opening.index && row.index < opening.length && row.timing)?.key
  }, [opening, items])
  const answerKey = tail?.timing && (liveReply || tail.index >= opening.length) && isReply(store.messages[tail.index]) ? tail.key : null
  const view = useTimelineWindow(sid, items, windowTarget, setTarget, history, rememberReading, opening.index, unreadKey, answerKey)
  const nested = useNestedTail(view, trayKey, tail?.timing ? tail.key : null)
  const pin = (group, open) => setOverrides(old => {
    const next = new Map(old)
    next.set(group.key, { open, until: group.members?.at(-1)?.key })
    return next
  })
  const holdRow = (row, button) => {
    const offset = button.closest('.ot-unit').getBoundingClientRect().top - view.scroll.current.getBoundingClientRect().top
    // This row is already mounted. A compaction ID is not a history index.
    setTarget({ key: row.key, offset })
  }
  const toggle = (row, button) => {
    holdRow(row, button)
    pin(row, !expanded.has(row.key))
  }
  const rewind = useCallback(() => {
    if (readonly) return
    if (forkDisabled) return toast('请等当前操作结束后再试')
    const last = model.users.at(-1)
    if (!last) return toast('还没有可回退的消息')
    close()
    setSelected(last.index)
  }, [model, forkDisabled, readonly, toast, close])
  function keyDown(e) {
    const previous = escape.current
    if (!e.repeat) escape.current = null
    if (e.key !== 'Escape' || e.repeat || e.nativeEvent.isComposing || e.defaultPrevented || selected != null) return
    if (mode) {
      e.stopPropagation()
      close()
      view.scroll.current.closest('.oc-chat').querySelector('.oc-compose textarea')?.focus()
      return
    }
    const field = e.target
    if (!field.matches('.oc-compose textarea') || field.value || field.readOnly || disabled || field.closest('.oc-compose').querySelector('.oc-attachments')) return
    if (previous != null && e.timeStamp - previous <= 550) {
      e.preventDefault()
      e.stopPropagation()
      rewind()
    } else escape.current = e.timeStamp
  }
  useLayoutEffect(() => {
    if (!refreshing && mode === 'find') search.input.current?.select()
  }, [mode, search.input, refreshing])
  useEffect(() => {
    if (refreshing) return
    function shortcut(e) {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'f' || e.defaultPrevented || e.isComposing) return
      const chat = view.scroll.current.closest('.oc-chat')
      if (!chat.clientHeight || document.querySelector('dialog[open], [aria-modal="true"]')) return
      const focused = e.target.closest?.('.oc-chat')
      if (focused ? focused !== chat : e.target.matches?.('input, textarea, [contenteditable="true"]')) return
      e.preventDefault()
      setMode('find')
      search.input.current?.select()
    }
    function request(e) {
      if (e.detail?.id !== session.id) return
      const focused = document.activeElement?.closest('.oc-chat')
      if (!focused || focused === view.scroll.current.closest('.oc-chat')) rewind()
    }
    window.addEventListener('keydown', shortcut)
    window.addEventListener('forge:rewind', request)
    return () => { window.removeEventListener('keydown', shortcut); window.removeEventListener('forge:rewind', request) }
  }, [rewind, view.scroll, search.input, session.id, refreshing])
  return { ...props, ...view, items, model, liveReply, navigation, show, mode, setMode, search, close, disabled, forkDisabled, selected, setSelected, selectedDiffKey, openDiffReview, setTrayHovered, keyDown, toggle, pin, expanded, trays, turnSummaryAnchor, target,
    overrides, fold, holdRow, reading, unreadKey, nested, above: nested.above, goToReply: reply && goToReply, seekingReply: !!seeking }
}

function TurnTime({ turn, compact = false }) {
  const now = useElapsedClock(turn.live && Number.isFinite(turn.started))
  const ms = turn.live ? Math.max(0, now - turn.started) : turn.elapsed
  const time = compact ? formatWorkedFor(ms) : elapsed(ms)
  if (!time) return null
  return <span className="ot-time" title="本轮总耗时">{!compact && <Clock3/>}{time}</span>
}

// Follow new steps inside the tray without pushing a still-readable summary
// above the top fade. A user scroll or an explicit search retains priority.
function followTray(node, pinned, programmed, skippedReading) {
  if (!pinned.current || !node.clientHeight) return
  let top = node.scrollHeight - node.clientHeight
  const reading = node.querySelector('[data-reading] .oc-thinking > div')
  if (reading && reading !== skippedReading.current) {
    const inset = Math.ceil(node.clientHeight * 0.1)
    const start = reading.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop
    top = Math.min(top, Math.max(0, start - inset))
  }
  node.scrollTop = top
  programmed.current = node.scrollTop
}

function ProcessTray({ row, members, timeline, summary }) {
  const ref = useRef(null)
  const pinned = useRef(true)
  const programmed = useRef(null)
  const skippedReading = useRef(null)
  const [fade, setFade] = useState({ top: false, bottom: false })
  const [shown, setShown] = useState(false)
  const targetKey = timeline.target?.search ? timeline.search.hit?.key : timeline.target?.key
  const syncFade = node => {
    if (!node) return
    const top = node.scrollTop > 6
    const bottom = node.scrollHeight - node.clientHeight - node.scrollTop > 6
    setFade(prev => prev.top === top && prev.bottom === bottom ? prev : { top, bottom })
  }
  useEffect(() => {
    const id = requestAnimationFrame(() => setShown(true))
    return () => cancelAnimationFrame(id)
  }, [])
  useLayoutEffect(() => {
    if (!timeline.nested.pending.current || timeline.nested.trayKey !== row.key) return
    pinned.current = true
    skippedReading.current = ref.current.querySelector('[data-reading] .oc-thinking > div')
  })
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    if (targetKey) {
      const hitEl = node.querySelector(`[data-unit="${CSS.escape(targetKey)}"]`)
      if (hitEl) {
        hitEl.scrollIntoView({ block: 'center', behavior: 'instant' })
        syncFade(node)
        return
      }
    }
    if (row.live || node.querySelector('[data-reading]')) followTray(node, pinned, programmed, skippedReading)
    syncFade(node)
  }, [row.live, members, timeline.version, targetKey])
  useLayoutEffect(() => {
    const node = ref.current
    if (!node || !row.live || targetKey) return
    const observer = new ResizeObserver(() => {
      followTray(node, pinned, programmed, skippedReading)
      syncFade(node)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [row.live, targetKey])
  function onScroll({ currentTarget: node }) {
    syncFade(node)
    if (programmed.current === node.scrollTop) return
    programmed.current = null
    if (node.clientHeight) pinned.current = node.scrollHeight - node.clientHeight - node.scrollTop <= 8
  }
  const maskImage = fade.top && fade.bottom
    ? 'linear-gradient(to bottom, transparent, black 10%, black 90%, transparent)'
    : fade.top ? 'linear-gradient(to bottom, transparent, black 10%)'
    : fade.bottom ? 'linear-gradient(to bottom, black 90%, transparent)' : undefined
  let latestThoughtKey = null
  for (let i = members.length - 1; i >= 0; i--) {
    const m = members[i]
    if (m.step != null && !m.calls) { latestThoughtKey = m.key; break }
  }
  useEffect(() => () => timeline.setTrayHovered(row.key, false), [row.key, timeline.setTrayHovered])
  return <div ref={ref} className={'ot-tray' + (shown ? ' ot-tray-open' : '')} style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined} onScroll={onScroll}
    onPointerEnter={() => timeline.setTrayHovered(row.key, true)}
    onPointerLeave={() => timeline.setTrayHovered(row.key, false)}>
    {!row.live && !timeline.reading.has(row.key) && summary && <div className="ot-tray-summary">{summary}</div>}
    {members.map(member => {
      const hit = timeline.search.hit?.key === member.key ? timeline.search.hit : undefined
      const isThought = member.step != null && !member.calls
      // Dual-condition hold (`max(5s minimum hold, next thinking arrives)`):
      // Keep a thinking block expanded while streaming, while its 5s reading timer
      // is active, OR during a live turn until a newer thinking block starts.
      const keepOpen = isThought
        ? (member.live || member.active || ((row.live || timeline.reading.has(row.key)) && member.key === latestThoughtKey))
        : member.live
      return <div key={member.key} className={'ot-tray-item' + (member.progress ? ' ot-tray-note' : '')} data-unit={member.key} data-running={member.live || undefined} data-reading={member.publicSummary && member.active || undefined} data-located={(targetKey === member.key) || undefined}>
        <MarkedContent matches={timeline.search.results.rows.get(member.key)} query={timeline.search.results.query} hit={hit}>
          <Message row={member} timeline={timeline} hit={hit} inTray activeInTray={keepOpen}/>
        </MarkedContent>
      </div>
    })}
  </div>
}

function Execution({ row, timeline }) {
  const { model, store, expanded, toggle, trays } = timeline
  const [planOpen, setPlanOpen] = useState(false)
  const open = expanded.has(row.key)
  const members = trays.get(row.key) || row.members
  const images = row.calls.reduce((n,id) => {
    const content = (model.results.get(id) || store.tools.get(id)?.result)?.content
    return n + (Array.isArray(content) ? content.filter(b => b.type === 'image').length : 0)
  },0)
  const pending = row.live && !!store.pending.length
  const errors = row.calls.filter(id=>store.tools.get(id)?.isError || model.results.get(id)?.isError).length
  // get_state may still describe the previous turn throughout a tool loop.
  // Use only this turn's calls, including the interval before the journal echo.
  const turnPhases = useMemo(() => {
    for (let i = (row.todoCalls?.length ?? 0) - 1; i >= 0; i--) {
      const id = row.todoCalls[i], tool = store.tools.get(id), saved = model.results.get(id)
      if (saved?.isError || tool?.isError) continue
      const phases = resultPlan(saved) ?? resultPlan(tool?.result)
      if (phases) return phases.length ? phases : null
    }
    return null
  }, [row.todoCalls, model.results, store.tools, timeline.version])
  const showList = row.planLive || (open && timeline.reading.has(row.key))
  const livePhases = showList ? turnPhases : null
  const completedPhases = showList ? null : turnPhases
  const activeTodo = useMemo(() => {
    if (!livePhases) return ''
    for (const p of livePhases) {
      const cur = p?.tasks?.find(t => t.status === 'in_progress')
      if (cur?.content) return cur.content
    }
    return ''
  }, [livePhases])
  const focus = useMemo(() => describeTurnFocus(row, store, model.results, activeTodo), [row, store, model.results, activeTodo, timeline.version])
  const worked = !row.live ? formatWorkedFor(row.elapsed) : ''
  const headerLabel = row.beforeCompaction ? '压缩前的操作' : row.live ? focus : (worked ? `总耗时 ${worked}` : '已完成')
  return <div className="ot-work ot-total">
    {livePhases && <Plan phases={livePhases}/>}
    <div className="ot-focus-row">
      <button type="button" className="ot-process ot-focus-bar" aria-expanded={open} title={focus} onClick={event => toggle(row, event.currentTarget)}>
        {row.live && <BusyDots/>}
        <span className="ot-focus-title">{headerLabel}</span>
        <span className="ot-focus-meta">
          {row.live && <TurnTime turn={row} compact/>}
          {!!row.replies && <span>{row.replies} 封回信</span>}
          {!!images && <span>{images} 张图片</span>}
          {!!errors && <span className="oc-error"><CircleAlert/>{errors} 项出错</span>}
          {pending && <span className="ot-pending">等待确认</span>}
        </span>
        <ChevronRight className="ot-chevron"/>
      </button>
      {completedPhases && <PlanChip phases={completedPhases} expanded={planOpen} onToggle={() => setPlanOpen(v => !v)}/>}
    </div>
    {completedPhases && planOpen && <Plan phases={completedPhases} history cardOnly/>}
    {open && members.length > 0 && <ProcessTray row={row} members={members} timeline={timeline} summary={focus}/>}
  </div>
}

function Message({ timeline, row, hit, inTray = false, activeInTray = false, footerSlot = null }) {
  const { model, store, readonly, open, branch, inherit, navigation, disabled, setSelected } = timeline
  const original = store.messages[row.index]
  const streaming = original.role === 'assistant' && row.step == null && (store.streaming
    ? [...store.streaming.values()].includes(row.index)
    : store.tail?.[row.index - store.saved]?.ended === false)
  const animate = original.role === 'assistant' && row.step == null && (streaming || !!store.liveReplies?.has(row.index))
  const message = useMemo(() => displayed(original, row.split), [original, row.split])
  const user = human(message)
  // Fork lookup compares the original timestamp and text, including on a joined reply.
  const fork = !readonly && (user || row.timing) ? branch : undefined
  const eligible = fork && canForkMessage(store, row.index)
  const marked = navigation.current.has(row.key)
  // ChatMessage is memoized and tools are updated in place. Snapshot only the
  // calls on this particular visible row to propagate live stream changes.
  const active = row.calls ? new Map(row.calls.map(id => [id, store.tools.get(id)])) : null
  const stages = !inTray && row.group && stageTimes(row.split?.block === 0 ? original : message, row.calls, store, model.results)
  const actions = !inTray && <>
    <button className="icon ot-bookmark" title={marked ? '取消收藏' : '收藏消息'} aria-pressed={marked} onClick={() => navigation.toggle(row)}><Bookmark fill={marked ? 'currentColor' : 'none'}/></button>
    {user && !readonly && <button className="icon ot-undo" title="回到这条消息之前" disabled={disabled} onClick={() => setSelected(row.index)}><Undo2/></button>}
    {eligible && !streaming && original.role === 'assistant' && <button className="icon ot-undo-answer" title="回到这条回复之后" disabled={disabled} onClick={() => setSelected(row.index)}><Undo2/></button>}
  </>
  const duration = !inTray && row.timing && !row.timing.hasWork && !row.timing.live && <TurnTime turn={row.timing}/>
  return <>
    <ChatMessage message={message} streaming={streaming} animate={animate} footerSlot={footerSlot} actions={actions} duration={duration} active={active} resultMap={row.calls || message.role === 'toolResult' ? model.results : null} sourceSid={timeline.sid} openTab={open} selectedDiffKey={timeline.selectedDiffKey} onOpenDiffReview={timeline.openDiffReview} readonly={readonly}
      disabled={timeline.forkDisabled || (fork && !eligible)} onFork={fork && message !== original ? () => fork(original) : fork} onInherit={inherit} revealMatch={hit?.field.block}
      liveReply={row === timeline.liveReply} inlineProgress={row === timeline.liveReply && timeline.inlineProgress}
      process={row.step!=null || row.progress || inTray ? {live:row.live, active: inTray ? activeInTray : (row.active || timeline.session.config?.autoFold===false), manual:timeline.overrides.get(row.key)?.open, inTray} : undefined}
      onExpand={open => {
        timeline.pin(row,open)
        if (open && row.group) timeline.pin(row.group,true)
        if (open && row.parent && !row.parent.live) timeline.pin(row.parent,true)
      }}/>
    {message.stopReason === 'error' && !message.errorMessage && <div className="oc-error">本次请求出错</div>}
    {stages && row.active && <small className="ot-stages">{stages}</small>}
  </>
}

function TurnFilesCard({ totalRow, timeline }) {
  const { store, model, session, selectedDiffKey, openDiffReview } = timeline
  const summary = useMemo(() => collectTurnFileChanges(totalRow, store, model.results), [totalRow, store, model.results, timeline.version])
  const [expanded, setExpanded] = useState(false)
  if (!summary) return null
  const formatDir = dir => {
    if (!dir) return session?.cwd ? session.cwd.replace(/\\/g, '/') : ''
    return dir.replace(/\\/g, '/')
  }
  const allKey = `turn:${totalRow.key}:all`
  const allSelected = selectedDiffKey === allKey
  const openAll = () => openDiffReview(allKey, {
    scopeLabel: '本轮变更',
    focusFile: summary.files[0]?.key || null,
    additions: summary.additions,
    deletions: summary.deletions,
    files: summary.files
  }, summary.files.length === 1 ? summary.files[0].name : `${summary.files.length} 个文件`)
  const openSingleFile = file => {
    const fileKey = `turn:${totalRow.key}:file:${file.key}`
    openDiffReview(fileKey, {
      scopeLabel: '本轮文件变更',
      focusFile: file.key,
      additions: summary.additions,
      deletions: summary.deletions,
      files: summary.files
    }, file.name)
  }
  return <section className="ot-changes-card" aria-label="本轮更改的文件">
    <div className="ot-changes-head">
      <div className="ot-changes-head-left">
        <button type="button" className="ot-changes-toggle" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
          <span>{summary.files.length} 个文件已更改</span>
        </button>
        {(summary.additions > 0 || summary.deletions > 0) && <button type="button"
          className={'or-diff or-diff-btn' + (allSelected ? ' is-selected' : '')}
          aria-pressed={allSelected}
          title="在内置浏览器中审查本轮全部增减"
          onClick={openAll}>
          <span className="or-add">+{summary.additions}</span><span className="or-del">-{summary.deletions}</span>
        </button>}
        <button type="button" className="ot-changes-caret" aria-expanded={expanded} aria-label={expanded ? '收起更改文件列表' : '展开更改文件列表'} onClick={() => setExpanded(v => !v)}>
          <ChevronRight className="ot-chevron"/>
        </button>
      </div>
      <button type="button" className={'ot-changes-review' + (allSelected ? ' is-selected' : '')} onClick={openAll}><FileDiff/>审查</button>
    </div>
    {expanded && <div className="ot-changes-list">
      {summary.files.map(file => {
        const badge = fileBadge(file.name)
        const dir = formatDir(file.dir)
        const fileKey = `turn:${totalRow.key}:file:${file.key}`
        const isFileSelected = selectedDiffKey === fileKey
        return <div key={file.path} className={'ot-changes-file' + (isFileSelected ? ' is-selected' : '')} title={file.path} onClick={() => openSingleFile(file)}>
          {badge && <span className="or-badge" data-ext={badge[1]}>{badge[0]}</span>}
          <strong className="ot-changes-name">{file.name}</strong>
          {dir && <span className="ot-changes-dir">{dir}</span>}
          {(file.additions > 0 || file.deletions > 0) && <button type="button"
            className={'or-diff or-diff-btn' + (isFileSelected ? ' is-selected' : '')}
            aria-pressed={isFileSelected}
            title={`审查 ${file.name} 的增减变更`}
            onClick={e => { e.stopPropagation(); openSingleFile(file) }}>
            <span className="or-add">+{file.additions}</span><span className="or-del">-{file.deletions}</span>
          </button>}
        </div>
      })}
    </div>}
  </section>
}

function Unit({ row, timeline, renderCompaction, afterSlot }) {
  const { search, target, store, compactions, turnSummaryAnchor } = timeline
  if (row.gap) {
    const history = store.history
    return <div className="ot-unit ot-history-gap" data-unit={row.key}>
      <button className="minor" disabled={history.loading} onClick={()=>history.reveal(row.gap.from).catch(e=>timeline.toast(e.message))}>
        {history.loading ? '正在读取历史…' : '加载中间的对话'}
      </button>
      <button className="minor" disabled={history.loading} onClick={()=>history.reveal(row.gap.to-1).catch(e=>timeline.toast(e.message))}>从后往前加载</button>
    </div>
  }
  const hit = search.hit?.key === row.key ? search.hit : undefined
  const user = !row.header && row.card == null && human(store.messages[row.index])
  const located = !target?.quiet && target?.key === row.key && target.offset == null && (!target.search || !!hit)
  const changesSource = turnSummaryAnchor?.get(row.key)
  const changesCard = changesSource ? <TurnFilesCard totalRow={changesSource} timeline={timeline}/> : null
  return <div className={'ot-unit' + (row.group ? ' ot-child' : '') + (row.progress ? ' ot-progress' : '') + (user ? ' ot-question' : '')} data-unit={row.key} data-group={row.parent?.key} data-running={row.live || undefined} data-located={located || undefined}
    data-process={row.total || row.step != null || undefined} data-answer={row.timing ? true : undefined}
    data-reading-panel={row.total && timeline.expanded.has(row.key) && (row.live || timeline.reading.has(row.key)) || undefined}>
    {row.key === timeline.unreadKey && <div className="ot-unread" role="separator">以下是未读消息</div>}
    {row.header ? <><Execution row={row} timeline={timeline}/>{changesCard}</> :
      <MarkedContent matches={search.results.rows.get(row.key)} query={search.results.query} hit={hit}>
        {row.card != null ? renderCompaction(compactions[row.card], !!hit, button => timeline.holdRow(row, button)) : <Message row={row} timeline={timeline} hit={hit} footerSlot={changesCard}/>}
      </MarkedContent>}
    {afterSlot}
  </div>
}

export function Timeline({ timeline, renderCompaction, empty, header, children }) {
  const { mode, setMode, search, close, items, start, end, scroll, flow, list, onScroll, selected, setSelected } = timeline
  const directory = mode && mode !== 'find'
  const toolbar=React.useContext(TimelineToolbar)
  const visibleItems = items.slice(start, end)
  const controls=<>
        <button className="icon" title="查找当前对话 · Ctrl + F" onClick={() => setMode('find')}><Search/></button>
        <button className="icon" title="对话目录" aria-pressed={mode === 'outline'} onClick={() => mode === 'outline' ? close() : setMode('outline')}><ListTree/></button>
        <button className="icon" title="消息书签" aria-pressed={mode === 'marks' || mode === 'all'} onClick={() => mode === 'marks' ? close() : setMode('marks')}><Bookmark/></button>
  </>
  return <>
    {!timeline.refreshing && toolbar?.host && toolbar.sid===timeline.sid && !empty && createPortal(controls,toolbar.host)}
    {(!empty || mode) && (!toolbar || mode) && <div className={'ot-navigation'+(toolbar?' ot-overlay':'')}>
      {mode==='find'?<FindBar search={search} close={close}/>:!toolbar && controls}
      {directory && <Directory timeline={timeline} mode={mode} setMode={setMode} close={close}/>}
    </div>}
    <div className="ot-viewport">
    <TurnRail timeline={timeline}/>
    <div className="oc-scroll ot-scroll" ref={scroll} onScroll={onScroll} onWheel={timeline.onWheel}>
      <div className="oc-flow" ref={flow}>
        {start === 0 && header}
        {start === 0 && !!timeline.store.history?.earliest && <button className="minor" disabled={timeline.store.history.loading}
          onClick={()=>timeline.store.history.ensure().catch(()=>{})}>
          {timeline.store.history.error ? `${timeline.store.history.error} · 重试` : timeline.store.history.loading ? '正在读取历史…' : '更早的对话已隐藏 · 向上滚动加载'}
        </button>}
        <div ref={list} className="ot-list">
          {visibleItems.map(row => <Unit key={row.key} row={row} timeline={timeline} renderCompaction={renderCompaction}/>)}
        </div>
        {end === items.length && children}
        {end === items.length && <div ref={timeline.runway} className="ot-runway" aria-hidden="true"/>}
      </div>
    </div>
    </div>
    {!timeline.refreshing && selected != null && <Rewind timeline={timeline} selected={selected} dismiss={() => setSelected(null)}/>}
  </>
}
