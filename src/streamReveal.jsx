import React, { createContext, useContext, useMemo, useRef } from 'react'

// Antigravity smooth streaming stagger scheduler (HBb / JBb / KBb / PBb).
// Spreads newly arrived words/CJK segments and block elements across an adaptive
// EMA burst window with a 200ms fade-in, so both streaming chunks and one-shot
// non-streaming replies reveal smoothly line-by-line without re-animating seen text.

const CATCHUP_FACTOR = 4 / 3
const MAX_BURST_MS = 500
const DEFAULT_INTERVAL_MS = 240
const MAX_STEP_MS = 70
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u
const wordSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'word' })
  : null

let renderTurn = 0
let turnQueued = false
function currentTurn() {
  if (!turnQueued) {
    turnQueued = true
    queueMicrotask(() => { renderTurn++; turnQueued = false })
  }
  return renderTurn
}

export function createStaggerState() {
  return {
    horizon: 0,
    burstStart: -Infinity,
    lastClaim: -Infinity,
    burstDeadline: -Infinity,
    interval: null,
    lastTurn: undefined
  }
}

export function claimStaggerDelays(state, count) {
  if (count <= 0) return []
  const turn = currentTurn()
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const newBurst = state.lastTurn !== turn && now - state.lastClaim > 16
  state.lastTurn = turn
  state.lastClaim = now
  if (newBurst) {
    if (Number.isFinite(state.burstStart)) {
      const elapsed = Math.min(MAX_BURST_MS, now - state.burstStart)
      state.interval = state.interval === null ? elapsed : state.interval + 0.3 * (elapsed - state.interval)
    }
    const base = state.interval ?? DEFAULT_INTERVAL_MS
    const catchingUp = state.horizon > now
    state.burstStart = now
    state.burstDeadline = now + Math.min(MAX_BURST_MS, catchingUp ? base * CATCHUP_FACTOR : base)
    state.horizon = Math.max(now, state.horizon)
  }
  const step = Math.min(MAX_STEP_MS, Math.max(0, state.burstDeadline - state.horizon) / count)
  const delays = []
  for (let i = 0; i < count; i++) {
    delays.push(Math.round(state.horizon + i * step - state.burstStart))
  }
  state.horizon += count * step
  return delays
}

function fadeStyle(delay) {
  return { animation: `oc-fade-in 0.2s ease-out ${delay}ms backwards` }
}

function segmentWord(token) {
  if (wordSegmenter && CJK_RE.test(token)) {
    return Array.from(wordSegmenter.segment(token), ({ segment }) => segment)
  }
  return [token]
}

const BLOCK_TAGS = new Set(['p', 'ul', 'ol', 'pre', 'div', 'blockquote', 'table', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

function tokenizeChildren(children) {
  const result = []
  React.Children.toArray(children).forEach((node, nodeIndex) => {
    if (typeof node !== 'string') {
      const block = React.isValidElement(node) && BLOCK_TAGS.has(node.type)
      result.push({ key: `node-${nodeIndex}`, content: node, block })
      return
    }
    const words = node.split(' ')
    words.forEach((word, wordIndex) => {
      const isLast = wordIndex === words.length - 1
      if (!word && isLast) return
      const parts = segmentWord(word)
      parts.forEach((part, partIndex) => {
        const suffix = isLast || partIndex !== parts.length - 1 ? '' : ' '
        result.push({ key: `${nodeIndex}-${wordIndex}-${partIndex}`, content: part + suffix })
      })
    })
  })
  return result
}

const StreamRevealContext = createContext({ state: null, reduced: false })

export function StreamRevealProvider({ animate, children }) {
  // main.jsx resolves both the app preference and the system setting here.
  const reduced = globalThis.document?.documentElement.dataset.motion === 'reduce'
  const scheduler = useRef(null)
  const state = animate && !reduced ? (scheduler.current ??= createStaggerState()) : null
  const value = useMemo(() => ({ state, reduced }), [state, reduced])
  return <StreamRevealContext.Provider value={value}>{children}</StreamRevealContext.Provider>
}

export function useBlockReveal() {
  const { state, reduced } = useContext(StreamRevealContext)
  const delayRef = useRef(undefined)
  if (reduced) delayRef.current = null
  else if (delayRef.current === undefined) delayRef.current = state ? claimStaggerDelays(state, 1)[0] : null
  return delayRef.current === null ? undefined : fadeStyle(delayRef.current)
}

export function StaggerText({ children }) {
  const { state, reduced } = useContext(StreamRevealContext)
  const seenRef = useRef(null)
  const staticRef = useRef(null)
  return useMemo(() => {
    // Keep the final fades on normal stream completion. Reduced motion can
    // bypass segmentation even if the preference changed during a reply.
    if (reduced || (!state && !seenRef.current)) {
      seenRef.current = null
      staticRef.current = children
      return children
    }
    const seen = seenRef.current ??= new Map()
    if (staticRef.current != null) {
      for (const { key } of tokenizeChildren(staticRef.current)) seen.set(key, null)
      staticRef.current = null
    }
    const tokens = tokenizeChildren(children)
    let freshCount = 0
    if (state) {
      for (const { key, block } of tokens) if (!block && !seen.has(key)) freshCount++
    }
    const delays = freshCount ? claimStaggerDelays(state, freshCount) : null
    let cursor = 0
    return tokens.map(({ key, content, block }) => {
      if (block) return React.cloneElement(content, { key })
      if (!seen.has(key)) seen.set(key, delays ? delays[cursor++] : null)
      const delay = seen.get(key)
      return <span key={key} style={delay === null ? undefined : fadeStyle(delay)}>{content}</span>
    })
  }, [children, state, reduced])
}
