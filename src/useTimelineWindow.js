import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { rowIndex } from './historyPages.mjs'

const MAX_PAGE = 40
const margin = 450

function saveAnchor(scroll, list) {
  const rows = list.children
  if (!rows.length) return null
  const top = scroll.getBoundingClientRect().top
  let low = 0, high = rows.length - 1
  while (low < high) {
    const mid = (low + high) >> 1
    if (rows[mid].getBoundingClientRect().bottom <= top) low = mid + 1
    else high = mid
  }
  // A tray can lose its entire body on settlement. When it crosses the top
  // edge, anchor the visible reply immediately below it instead.
  const next = rows[low + 1]
  const row = rows[low].hasAttribute('data-process') && next?.hasAttribute('data-answer') &&
    next.getBoundingClientRect().top < top + scroll.clientHeight ? next : rows[low]
  return { key: row.dataset.unit, group: row.dataset.group, offset: row.getBoundingClientRect().top - top }
}

function center(row, scroll, target) {
  if (target.offset != null) {
    scroll.scrollTop = Math.max(0, scroll.scrollTop + row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - target.offset)
    if (target.pulse) {
      const subject = row.querySelector('.oc-user') ?? row
      if (typeof subject.animate === 'function') {
        subject.animate([{ opacity: 1 }, { opacity: 0.35 }, { opacity: 1 }], { duration: 700, easing: 'ease-in-out' })
      }
    }
    return
  }
  const heading = target.heading != null && row.querySelectorAll('.oc-markdown :is(h1,h2,h3,h4,h5,h6)')[target.heading]
  const range = target.search && row.querySelector('.ot-content')?.currentMatch
  const subject = range || heading || row.querySelector('.ot-excerpt') || row
  for (const previous of scroll.querySelectorAll('[data-outline-hit]')) previous.removeAttribute('data-outline-hit')
  if (heading && !range) heading.setAttribute('data-outline-hit','')
  if (range) {
    // The code block or result may have independent x/y scrollbars.
    for (let el = range.startContainer.parentElement; el && el !== row; el = el.parentElement) {
      if (el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth) continue
      const box = el.getBoundingClientRect(), rect = range.getBoundingClientRect()
      if (rect.top < box.top || rect.bottom > box.bottom) el.scrollTop += rect.top - box.top - el.clientHeight / 2
      if (rect.left < box.left || rect.right > box.right) el.scrollLeft += rect.left - box.left - el.clientWidth / 2
    }
  }
  const rect = subject.getBoundingClientRect()
  scroll.scrollTop += rect.top - scroll.getBoundingClientRect().top - Math.max(14, (scroll.clientHeight - rect.height) / 2)
}

// Antigravity's latest turn uses 75cqh minus its reserved 50px and a 48px
// tail. Forge has 17px of flow padding. Measure the available scroll viewport.
const TAIL_CLEARANCE = 31
const RESUME_DISTANCE = 2

export default function useTimelineWindow(sid, items, target, setTarget, history, rememberReading, unreadIndex, unreadKey, answerKey) {
  const scroll = useRef(null), flow = useRef(null), list = useRef(null), runway = useRef(null)
  const storageKey = `forge.chat.scroll.${sid}`
  const [saved] = useState(() => {
    if (unreadIndex != null) return null
    const record = JSON.parse(localStorage.getItem(storageKey) || 'null')
    return record?.key ? record : null
  })
  const anchor = useRef(saved), follow = useRef(!saved), handled = useRef(null)
  const replyTop = useRef(null)
  const opening = useRef(true), bypass = useRef(null), automatic = useRef(null)
  const restoreIndex = unreadIndex ?? (saved && rowIndex(saved.key))
  const restoring = opening.current && !target && restoreIndex != null && !!history?.gaps.some(gap => gap.from <= restoreIndex && restoreIndex < gap.to)
  useLayoutEffect(() => {
    if (restoring && !history.error) history.reveal(restoreIndex).catch(() => {}) // history exposes the retry UI
  }, [history, restoring, restoreIndex])
  const lastScrollTop = useRef(0), lastMaxScroll = useRef(0), programmaticTop = useRef(null)
  const tail = useRef(null)
  const [above, setAbove] = useState(!!saved)
  const [windowKey, setWindowKey] = useState(saved?.key)
  // Parsing 120 Markdown rows can dominate a warm switch. Measure the first
  // screen and grow the buffer for compact rows before paint, keeping the anchor.
  const [page, setPage] = useState(5)
  const last = Math.max(0, items.length - page * 3)
  const positions = useMemo(() => {
    const result = new Map()
    items.forEach((row, index) => result.set(row.key, index))
    return result
  }, [items])
  const place = key => positions.get(key) ?? -1
  const pending = target && handled.current !== target
  const wanted = pending ? target.key : opening.current && unreadKey ? unreadKey : windowKey
  let index = wanted ? place(wanted) : -1
  if (index < 0 && anchor.current && !follow.current) {
    index = place(anchor.current.key)
    if (index < 0 && anchor.current.group) index = place(anchor.current.group)
  }
  const start = index < 0 ? last : Math.max(0, Math.min(last, index - page))
  const end = Math.min(start + page * 3, items.length)
  const render = useRef(null)
  const recenter = useRef(null)
  function recordProgrammatic(node) {
    programmaticTop.current = node.scrollTop
    lastScrollTop.current = node.scrollTop
    lastMaxScroll.current = Math.max(0, node.scrollHeight - node.clientHeight)
  }
  const jump = useCallback(() => {
    opening.current = false
    bypass.current = answerKey
    automatic.current = null
    follow.current = true
    anchor.current = null
    replyTop.current = null
    setTarget(null)
    rememberReading(null)
    setAbove(false)
    setWindowKey(null)
    const node = scroll.current
    if (node) {
      node.scrollTop = node.scrollHeight
      recordProgrammatic(node)
    }
  }, [setTarget, rememberReading, answerKey])
  function atBottom(node) {
    // Allow fractional layout rounding, but respect even a one-line scroll up.
    return end === items.length && node.scrollHeight - node.scrollTop - node.clientHeight <= 2
  }
  function setRunway(px) {
    const el = runway.current
    if (!el) return
    const height = `${Math.max(TAIL_CLEARANCE, px)}px`
    if (el.style.height !== height) el.style.height = height
  }
  function syncRunway(node) {
    const el = runway.current
    if (!el || end !== items.length) {
      list.current.style.paddingTop = ''
      return
    }
    const outgoing = flow.current.querySelector('.ot-outgoing')
    const questions = list.current.querySelectorAll('.ot-question')
    const question = outgoing || questions[questions.length - 1]
    const key = question?.dataset.unit
    const prior = tail.current
    const sameTurn = question && prior && (outgoing ? prior.pending : key === prior.key || prior.pending)
    const viewport = node.clientHeight
    const height = question ? el.getBoundingClientRect().top - question.getBoundingClientRect().top : 0
    let extra = question ? Math.max(0, Math.round(viewport * .75) - 50 - height) : 0
    // Output consumes the room reserved for this turn. Never refill it when
    // Todo, tools or a delayed thought collapse above already visible text.
    if (sameTurn && prior.width === node.clientWidth) {
      const growth = Math.max(0, height - prior.height)
      extra = Math.min(extra, Math.max(0, prior.extra + viewport - prior.viewport - growth))
    } else if (outgoing && prior && prior.width === node.clientWidth) {
      // The optimistic bubble can occupy the existing blank space. Adding a
      // second full turn allowance here would push the previous reply away.
      const added = el.getBoundingClientRect().top - list.current.getBoundingClientRect().bottom
      extra = Math.min(extra, Math.max(0, prior.extra + viewport - prior.viewport - added))
    }
    setRunway(TAIL_CLEARANCE + extra)
    // When the whole transcript fits, scrollTop cannot go negative to absorb
    // a closing tray. Keep only that deficit above the list until text grows.
    const listEl = list.current
    const natural = flow.current.getBoundingClientRect().height - (parseFloat(listEl.style.paddingTop) || 0)
    const floor = sameTurn && prior.width === node.clientWidth && prior.viewport === viewport ? Math.min(viewport, prior.extent) : 0
    const leading = Math.max(0, floor - natural)
    const padding = leading > .5 ? `${leading}px` : ''
    if (listEl.style.paddingTop !== padding) listEl.style.paddingTop = padding
    tail.current = {key, pending:!!outgoing, viewport, width:node.clientWidth, height, extra, extent:natural + leading}
  }
  function older() {
    if (start > 0) {
      setWindowKey(items[start].key)
    } else if (history?.earliest && !history.loading && !history.error) {
      if (anchor.current) setWindowKey(anchor.current.key)
      history.ensure().catch(()=>{})
    }
  }
  function onWheel(event) {
    const node = scroll.current
    // At the upper limit Chromium no longer emits scroll events. A wheel
    // gesture here still asks for history, even when the first page fits.
    if (event.deltaY >= 0 || node.scrollTop > 1 || (!start && !history?.earliest)) return
    for (let el=event.target; el && el!==node; el=el.parentElement) {
      if (el.scrollTop > 0 && el.scrollHeight > el.clientHeight) return
    }
    automatic.current = null
    follow.current = false
    anchor.current = saveAnchor(node, list.current)
    setAbove(true)
    older()
  }
  function onScroll() {
    const node = scroll.current
    if (!node.clientHeight) return
    const curTop = node.scrollTop
    const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight)
    // Ignore the scroll event from positioning the reply or programmatic auto-follow.
    if (replyTop.current === curTop) return
    if (programmaticTop.current != null && Math.abs(programmaticTop.current - curTop) <= 1) {
      programmaticTop.current = null
      lastScrollTop.current = curTop
      lastMaxScroll.current = maxScroll
      return
    }
    programmaticTop.current = null
    replyTop.current = null
    const deltaTop = curTop - lastScrollTop.current
    const clampedByShrink = maxScroll < lastMaxScroll.current - 1 && curTop >= maxScroll - 2
    if (deltaTop && !clampedByShrink) automatic.current = null
    if (deltaTop < 0 && !clampedByShrink) follow.current = false
    else if (deltaTop > 0 && end === items.length && maxScroll - curTop <= RESUME_DISTANCE) {
      bypass.current = answerKey
      follow.current = true
    }
    lastScrollTop.current = curTop
    lastMaxScroll.current = maxScroll
    rememberReading(follow.current ? null : node, list.current)
    setAbove(!follow.current)
    anchor.current = follow.current ? null : saveAnchor(node, list.current)
    if (follow.current) setWindowKey(null)
    else if (curTop < margin && deltaTop < 0) older()
    else if (end < items.length && node.scrollHeight - curTop - node.clientHeight < margin) setWindowKey(items[end - page].key)
    // Leave room for the next echo. Pinning the first row of the middle
    // page here drops the tail on append and clamps scrollTop for one frame.
    else if (!windowKey && start > 0) setWindowKey(anchor.current?.key ?? items[start + page].key)
  }
  useLayoutEffect(() => {
    const node = scroll.current
    function position() {
      if (!node.clientHeight) return
      syncRunway(node)
      const rows = list.current.children
      if (page < MAX_PAGE && (start > 0 || end < items.length) &&
          list.current.offsetHeight < node.clientHeight + 3 * margin) {
        setPage(Math.min(MAX_PAGE, page * 2))
      }
      if (restoring) return
      if (opening.current && !target && unreadKey) {
        const row = rows[place(unreadKey) - start]
        if (!row) return
        center(row, node, { offset: 8 })
        if (!atBottom(node)) {
          follow.current = false
          anchor.current = { key: unreadKey, offset: 8 }
          setWindowKey(unreadKey)
          setAbove(true)
        }
        recordProgrammatic(node)
      }
      opening.current = false
      if (automatic.current && items[place(automatic.current)]?.progress) {
        // A streaming text block acquired a tool call. Resume progress following.
        automatic.current = null
        anchor.current = null
        follow.current = true
        setWindowKey(null)
        setAbove(false)
      }
      if (target && handled.current !== target) {
        automatic.current = null
        const slot = place(target.key)
        const row = rows[slot - start]
        if (!row) return
        handled.current = target
        follow.current = false
        setWindowKey(target.key)
        center(row, node, target)
        if ((target.replyStart && (items[slot].timing?.live || !atBottom(node))) || (target.offset != null && !atBottom(node))) {
          // Anchor the target row itself at its exact top offset so saveAnchor()
          // does not latch onto the trailing margin of the preceding row and drift
          // when lazy images or virtual pages resize.
          anchor.current = { key: target.key, offset: target.offset }
          rememberReading(node, list.current)
          replyTop.current = node.scrollTop
          lastScrollTop.current = node.scrollTop
          lastMaxScroll.current = Math.max(0, node.scrollHeight - node.clientHeight)
          setAbove(true)
        } else {
          replyTop.current = null
          onScroll()
        }
      } else if (follow.current) {
        const answer = answerKey && bypass.current !== answerKey && rows[place(answerKey) - start]
        const bottom = node.scrollHeight - node.clientHeight
        const offset = 14
        const limit = answer && node.scrollTop + answer.getBoundingClientRect().top - node.getBoundingClientRect().top - offset
        if (answer && bottom - Math.max(0, limit) > RESUME_DISTANCE) {
          node.scrollTop = Math.max(0, limit)
          follow.current = false
          automatic.current = answerKey
          anchor.current = { key: answerKey, offset: answer.getBoundingClientRect().top - node.getBoundingClientRect().top }
          setWindowKey(answerKey)
          setAbove(true)
        } else node.scrollTop = node.scrollHeight
        recordProgrammatic(node)
      } else if (anchor.current) {
        const held = anchor.current
        const slot = place(held.key)
        const row = rows[(slot < 0 ? place(held.group) : slot) - start]
        if (row) {
          const offset = slot < 0 ? 0 : Math.max(held.offset, 1 - row.offsetHeight)
          const desired = node.scrollTop + row.getBoundingClientRect().top - node.getBoundingClientRect().top - offset
          // A taller viewport or shorter content can make the old position
          // unreachable. Reserve only the missing distance, relative to the
          // mounted anchor, never an absolute scrollTop from a previous page.
          if (desired < -.5 && start === 0) {
            const head = parseFloat(list.current.style.paddingTop) || 0
            list.current.style.paddingTop = `${head - desired}px`
          }
          const missing = desired + node.clientHeight - node.scrollHeight
          if (runway.current && missing > .5) setRunway(runway.current.getBoundingClientRect().height + missing)
          node.scrollTop = desired
          recordProgrammatic(node)
          if (replyTop.current != null) replyTop.current = node.scrollTop
        } else if (slot < 0 && place(held.group) < 0 && rows.length) {
          anchor.current = saveAnchor(node, list.current)
          setWindowKey(anchor.current?.key)
          recordProgrammatic(node)
        }
      }
    }
    render.current = position
    recenter.current = () => {
      const row = list.current?.children[place(target.key) - start]
      if (row?.dataset.unit !== target.key || !node.clientHeight) return
      center(row, node, target)
      onScroll()
    }
    position()
    // Prepending a virtual slice or an all-hidden page may leave the reader
    // at the edge without another scroll event. Continue until there is room.
    if (!restoring && !follow.current && node.clientHeight && node.scrollTop < margin && !pending &&
        (start > 0 || (history?.earliest && !history.loading && !history.error))) {
      const frame = requestAnimationFrame(() => {
        if (!follow.current && node.scrollTop < margin) older()
      })
      return () => cancelAnimationFrame(frame)
    }
  })
  // Expanding a matched tool happens in a child effect, after the initial jump.
  useLayoutEffect(() => {
    if (!target?.search) return
    const frame = requestAnimationFrame(() => recenter.current())
    return () => cancelAnimationFrame(frame)
  }, [target])
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => render.current())
    observer.observe(scroll.current)
    observer.observe(flow.current)
    const save = () => {
      if (opening.current) return
      if (follow.current || !anchor.current) localStorage.removeItem(storageKey)
      else {
        const held = anchor.current
        const line = list.current?.querySelector('.ot-unread')
        const offset = held.offset + (line?.parentElement.dataset.unit === held.key ? line.offsetHeight : 0)
        localStorage.setItem(storageKey, JSON.stringify({ ...held, offset }))
      }
    }
    window.addEventListener('pagehide', save)
    return () => { observer.disconnect(); window.removeEventListener('pagehide', save); save() }
  }, [storageKey])
  return { scroll, flow, list, runway, start, end, jump, above, onScroll, onWheel, restoring }
}
