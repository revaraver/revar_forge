import { useEffect, useLayoutEffect, useSyncExternalStore } from 'react'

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
export function useReadingVisit(id, unread, toast) {
  useLayoutEffect(() => {
    if (visit?.id === id) return
    const mark = snapshot()[id]
    // Restoring the last session at startup isn't a deliberate return to it.
    const resumeLater = !!visit && mark === 'later'
    visit = { id, toast, resumeLater, tracking: unread || mark === 'partial' || resumeLater }
  }, [id, unread, toast])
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
}

function syncPosition() {
  if (!visit.tracking || visit.above == null) return
  if (snapshot()[visit.id] === 'later' && !visit.resumeLater) return
  visit.resumeLater = false
  setMark(visit.id, visit.above ? 'partial' : undefined)
}

// Capture focus acknowledgements too. The unread flag may be set and cleared
// between two React commits, or before the history has finished loading.
export function beginReading(id) {
  if (visit?.id !== id) return
  visit.tracking = true
  syncPosition()
}

export function useReadingPosition(id, visible, above) {
  useEffect(() => {
    if (!visible || visit?.id !== id) return
    const current = visit
    current.above = above
    syncPosition()
    return () => { current.above = undefined }
  }, [id, visible, above])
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
