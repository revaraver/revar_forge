import { createContext, useContext, useLayoutEffect, useMemo, useState } from 'react'
import { flushSync } from 'react-dom'

export const ChatVisible = createContext(true)
export const MotionCovered = createContext(false)

// One clock for all panes. Only visual work is queued here. RPCs and store
// updates continue synchronously, even while Chromium suspends the window.
const pending = new Set()
const fading = new Map()
const clocks = new Set()
const labels = new Map()
let nextLabel = Infinity
const interval = 100

// Windows have different performance.now() origins. Align their first paint
// to the same wall-clock boundary and use monotonic deadlines thereafter.
function nextBoundary(now, period) {
  return now + (period - (performance.timeOrigin + now) % period)
}
let timer, indicator, deadline = Infinity, nextPaint = Infinity, nextSecond = Infinity, nextDelta = 0
let listening = false, painting = false

function finishReducedFades() {
  if (!fading.size || document.documentElement.dataset.motion === 'full') return
  for (const node of fading.keys()) node.style.opacity = ''
  fading.clear()
  schedule()
}

function schedule() {
  if (painting) return
  if (!listening) {
    listening = true
    document.addEventListener('visibilitychange', schedule)
    new MutationObserver(finishReducedFades).observe(document.documentElement, { attributeFilter: ['data-motion'] })
  }
  const now = performance.now()
  if (document.hidden || !(indicator || pending.size || fading.size)) nextPaint = Infinity
  else if (nextPaint === Infinity) nextPaint = pending.size && !indicator ? Math.max(now, nextDelta) : nextBoundary(now, interval)
  if (!clocks.size) nextSecond = Infinity
  else if (nextSecond === Infinity) nextSecond = nextBoundary(now, 1000)

  // Live ticks carry all due labels. A static transcript only wakes when a
  // displayed relative time actually changes.
  const due = document.hidden ? Infinity : nextPaint === Infinity ? Math.min(nextSecond, nextLabel) : nextPaint
  if (due === deadline) return
  if (deadline !== Infinity) clearTimeout(timer)
  deadline = due
  if (due !== Infinity) timer = setTimeout(paint, Math.max(0, Math.ceil(due - now)))
}

function paint() {
  const now = performance.now()
  // Advance exactly once per callback, even if the timer fired a little early.
  // Keep the intended cadence through normal jitter, rebase after long stalls.
  const tick = now - deadline > interval / 2 ? now : deadline
  deadline = Infinity
  if (document.hidden) return schedule()
  painting = true
  try {
    nextPaint = indicator ? nextBoundary(tick + interval / 2, interval) : tick + interval
    if (indicator) indicator(now)
    for (const [node, start] of fading) {
      const elapsed = now - start
      if (elapsed >= 200) {
        node.style.opacity = ''
        fading.delete(node)
      } else if (elapsed > 0) {
        node.style.opacity = 1 - 0.7 * (1 - elapsed / 200) ** 2
      }
    }
    const second = tick >= nextSecond
    if (second) nextSecond = tick + 1000
    const refreshLabels = tick >= nextLabel
    if (pending.size) nextDelta = nextPaint
    if (pending.size || second || refreshLabels) flushSync(() => {
      for (const draw of pending) draw()
      pending.clear()
      if (!second && !refreshLabels) return
      const time = Date.now()
      if (second) for (const update of clocks) update(time)
      if (refreshLabels) {
        nextLabel = Infinity
        for (const [update, due] of labels) {
          if (due > tick) nextLabel = Math.min(nextLabel, due)
          else {
            labels.delete(update)
            update(time)
          }
        }
      }
    })
  } finally {
    painting = false
    schedule()
  }
}

export function setIndicatorClock(callback) {
  indicator = callback
  schedule()
}

export function scheduleTimeLabel(update, delay) {
  const due = nextBoundary(performance.now() + delay, 1000)
  labels.set(update, due)
  if (due < nextLabel) {
    nextLabel = due
    schedule()
  }
  return () => {
    if (!labels.delete(update) || due !== nextLabel) return
    nextLabel = Infinity
    for (const at of labels.values()) nextLabel = Math.min(nextLabel, at)
    schedule()
  }
}

export function useElapsedClock(active) {
  const visible = useContext(ChatVisible)
  const covered = useContext(MotionCovered)
  const running = visible && !covered && active
  const [now, setNow] = useState(0)
  const resumed = useMemo(Date.now, [running])
  useLayoutEffect(() => {
    if (!running) return
    clocks.add(setNow)
    if (clocks.size === 1) schedule()
    return () => {
      clocks.delete(setNow)
      if (!clocks.size) schedule()
    }
  }, [running])
  return Math.max(now, resumed)
}

export function revealAfter(delay) {
  return node => {
    if (document.hidden || document.documentElement.dataset.motion !== 'full') return
    const now = performance.now()
    node.style.opacity = delay ? '0' : '0.3'
    fading.set(node, now + delay)
    if (fading.size === 1) schedule()
    return () => {
      fading.delete(node)
      node.style.opacity = ''
      if (!fading.size) schedule()
    }
  }
}

export function useChatRepaint(setVersion, visible = true) {
  // The view stays attached to its store. Keep repaint and cancel stable so
  // hiding a pane never triggers a detach, a jobs read or a draft restore.
  const view = useMemo(() => {
    let frame = null, enabled = false, dirty = false
    function draw() {
      frame = null
      dirty = false
      setVersion(value => value + 1)
    }
    function cancel() {
      if (pending.delete(draw)) schedule()
      if (frame !== null) cancelAnimationFrame(frame)
      frame = null
    }
    function repaint(type) {
      dirty = true
      if (!enabled || frame !== null) return
      if (type === 'message_update' || type === 'tool_execution_update' || type === 'tool_stream_update') {
        if (pending.has(draw)) return
        pending.add(draw)
        schedule()
      } else {
        // A boundary event includes every earlier delta and must not wait for the clock.
        if (pending.delete(draw)) schedule()
        frame = requestAnimationFrame(draw)
      }
    }
    function resume() {
      enabled = true
      if (dirty) draw()
      return () => {
        enabled = false
        cancel()
      }
    }
    return { repaint, cancel, resume }
  }, [setVersion])
  useLayoutEffect(() => {
    if (visible) return view.resume()
  }, [view, visible])
  return view
}
