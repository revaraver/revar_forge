import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react'

const key = 'forge.chat.reading'
const listeners = new Set()
let marks, visit

function load() {
  try { return JSON.parse(localStorage.getItem(key) || '{}') }
  catch { return {} }
}
const snapshot = () => marks ??= load()
function subscribe(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
function publish(next) {
  marks = next
  for (const listener of listeners) listener()
}
function setMark(id, value) {
  if (snapshot()[id] === value) return
  const next = { ...marks }
  if (value) next[id] = value
  else delete next[id]
  try { localStorage.setItem(key, JSON.stringify(next)) }
  catch { visit?.toast('无法保存阅读标记，请检查本地存储空间') }
  publish(next)
}
export function useReadingMarks() {
  return useSyncExternalStore(subscribe, snapshot)
}

// A visit belongs to the main selection, not to a mounted timeline. Reloading
// a worker, restoring focus or choosing another shortcut to it keeps the visit.
export function useReadingVisit(id, state, acknowledge, toast) {
  const unreadAt = state?.unread && !state.error ? state.unreadAt || 0 : null
  const current = useMemo(() => {
    const mark = snapshot()[id]
    // Restoring the last session at startup isn't a deliberate return to it.
    const resumeLater = !!visit && mark === 'later'
    return { id, toast, resumeLater, tracking: mark === 'partial', opening: mark === 'later' ? null : unreadAt }
  }, [id])
  useLayoutEffect(() => { visit = current }, [current])
  useLayoutEffect(() => {
    function sync(event) {
      if (event.key && event.key !== key) return
      const next = load()
      if (visit && next[visit.id] !== snapshot()[visit.id]) visit.resumeLater = false
      publish(next)
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  return { current, unreadAt, acknowledge }
}

function syncPosition(current) {
  if (!current.tracking || current.above == null || document.hidden || !document.hasFocus()) return
  if (snapshot()[current.id] === 'later' && !current.resumeLater) return
  current.resumeLater = false
  current.tracking = current.above
  setMark(current.id, current.above ? 'partial' : undefined)
}

export function useReadingPosition(id, visible, above, reading) {
  const { current, unreadAt, acknowledge } = reading || {}
  useEffect(() => {
    if (!visible || !current) return
    current.above = above
    if (unreadAt == null) syncPosition(current)
    return () => { current.above = undefined }
  }, [current, visible, above, unreadAt])
  useEffect(() => {
    if (!visible || !current) return
    let timer
    function stop() { clearTimeout(timer) }
    function start() {
      stop()
      if (document.hidden || !document.hasFocus()) return
      if (unreadAt == null && !current.resumeLater) return syncPosition(current)
      timer = setTimeout(() => {
        if (visit !== current || current.above == null || document.hidden || !document.hasFocus()) return
        current.tracking = true
        syncPosition(current)
        if (unreadAt != null) acknowledge(id, unreadAt)
      }, 2000)
    }
    start()
    window.addEventListener('focus', start)
    window.addEventListener('blur', stop)
    document.addEventListener('visibilitychange', start)
    return () => {
      stop()
      window.removeEventListener('focus', start)
      window.removeEventListener('blur', stop)
      document.removeEventListener('visibilitychange', start)
    }
  }, [current, visible, id, unreadAt, acknowledge])
  return useSyncExternalStore(subscribe, () => snapshot()[id] === 'later')
}

export function toggleReadLater(id) {
  const current = visit?.id === id ? visit : null
  if (current) current.resumeLater = false
  const automatic = current?.tracking && current.above ? 'partial' : undefined
  setMark(id, snapshot()[id] === 'later' ? automatic : 'later')
}

export function forgetReadingMark(id) {
  if (visit?.id === id) visit.tracking = false
  setMark(id, undefined)
}
