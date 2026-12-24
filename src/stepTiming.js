import { useLayoutEffect, useReducer } from 'react'
import { thinkingText } from './ompMessage.js'

// Only an incoming frame starts the reading interval. History, repaints and
// subsequent terminal events must not restart it.
export const READ_MS = 5000
const thoughtKey = /^p:\d+:\d+$/
function startReading(store, key) {
  store.steps.set(key, Date.now() + READ_MS)
  if (thoughtKey.test(key)) store.pendingThoughtPaint?.add(key)
}
export function trackStep(store, key, running) {
  const previous = store.steps.get(key)
  if (running ? previous === Infinity : Number.isFinite(previous)) return
  if (running) {
    store.pendingThoughtPaint?.delete(key)
    store.steps.set(key, Infinity)
  } else if (thoughtKey.test(key) || localStorage.getItem('forge.foldTiming') === 'delay') {
    startReading(store, key)
  } else if (!store.steps.delete(key)) return
  store.structure++
}

// Responses can flush an empty reasoning item together with the first text.
// Only a live event can start an empty status. Only readable text needs time
// to stay open once the stream advances to the next block.
export function trackThinking(store, key, frame, i, old) {
  const { message, assistantMessageEvent: event } = frame
  const block = message.content[i], previous = old?.content?.[i]
  const here = (event?.contentIndex ?? i) === i
  const streaming = here && (event?.type === 'thinking_start' || event?.type === 'thinking_delta')
  const ended = frame.type === 'message_end' || i < message.content.length - 1 ||
    event?.contentIndex > i || (here && event?.type === 'thinking_end')
  const running = store.steps.get(key) === Infinity
  const text = thinkingText(message, block)
  if (!/\S/.test(text)) {
    if (ended) {
      store.pendingThoughtPaint?.delete(key)
      if (store.steps.delete(key)) store.structure++
    } else if (streaming || block.thinking?.trim?.()) trackStep(store, key, true)
    return
  }
  // A snapshot can already contain a tool slot while this block still streams.
  if (streaming && frame.type !== 'message_end' && event.contentIndex === i) {
    trackStep(store, key, true)
    return
  }
  const changed = text !== thinkingText(old, previous)
  if (ended && changed && !running) {
    // A final snapshot may complete the text after the first thinking_end.
    // Give the updated text a full interval, ignoring repeated snapshots.
    startReading(store, key)
    store.structure++
  } else if (running || streaming || changed) trackStep(store, key, !ended)
}

export function finishSteps(store) {
  for (const [key, until] of store.steps) if (until === Infinity) trackStep(store, key, false)
}

// One timer per mounted timeline, shared by all of its steps. Inactive cached
// conversations retain absolute deadlines, not running timers.
export function useStepExpiry(store) {
  const [, paint] = useReducer(n => n + 1, 0)
  useLayoutEffect(() => {
    store.pendingThoughtPaint ??= new Set()
    store.timelineViews = (store.timelineViews || 0) + 1
    return () => { if (!--store.timelineViews) delete store.pendingThoughtPaint }
  }, [store])
  useLayoutEffect(() => {
    // Start the visible interval once per update, on the first committed view.
    for (const key of store.pendingThoughtPaint) {
      if (Number.isFinite(store.steps.get(key))) store.steps.set(key, Date.now() + READ_MS)
    }
    store.pendingThoughtPaint.clear()
    let next = Infinity
    for (const until of store.steps.values()) next = Math.min(next, until)
    if (!Number.isFinite(next)) return
    const timer = setTimeout(() => {
      const now = Date.now()
      for (const [key, until] of store.steps) if (until <= now && !store.pendingThoughtPaint?.has(key)) store.steps.delete(key)
      store.structure++
      paint()
    }, Math.max(0, next - Date.now()) + 16)
    return () => clearTimeout(timer)
  }, [store, store.structure])
}
