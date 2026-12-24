import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { queuedDraft } from './attachmentPaths.mjs'

const pending = new Map()
const editors = new Set()
const draftKey = sid => `forge.chat.draft.${sid}`
const empty = () => ({ text: '', files: [] })
let database
export function openDatabase() {
  if (!database) database = new Promise((resolve, reject) => {
    const request = indexedDB.open('forge.chat.drafts', 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore('text')
      request.result.createObjectStore('files')
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => {
      database = null
      reject(request.error)
    }
  })
  return database
}
function localDraft(key) {
  const value = localStorage.getItem(key)
  return value ? JSON.parse(value) : null
}
async function load(key) {
  if (pending.has(key)) return pending.get(key).draft
  const prior = localDraft(key)
  if (prior) return prior
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['text', 'files'])
    const text = tx.objectStore('text').get(key)
    const files = tx.objectStore('files').get(key)
    tx.oncomplete = () => {
      const { current = [], saved = [] } = files.result || {}
      const { body = '', savedText } = text.result || {}
      resolve(pending.get(key)?.draft || { text: body, files: current, ...(savedText != null && { saved: { text: savedText, files: saved } }) })
    }
    tx.onabort = () => reject(tx.error)
  })
}

// Keep images in their own object store so typing doesn't re-clone megabytes
// of base64. A transaction updates both halves of an attachment change.
async function writeDraft(key, draft, changeFiles) {
  const db = await openDatabase()
  await new Promise((resolve, reject) => {
    const tx = db.transaction(changeFiles ? ['text', 'files'] : 'text', 'readwrite')
    const text = tx.objectStore('text')
    if (draft.text || draft.saved) text.put({ body: draft.text, savedText: draft.saved?.text }, key)
    else text.delete(key)
    if (changeFiles) {
      const files = tx.objectStore('files')
      if (draft.files.length || draft.saved?.files.length) files.put({ current: draft.files, saved: draft.saved?.files }, key)
      else files.delete(key)
    }
    tx.oncomplete = resolve
    tx.onabort = () => reject(tx.error)
  })
}

// Track the write itself, even after the composer has unmounted. A failed
// fallback stays readable in memory and must block a successful exit ACK.
function persist(key, draft, changeFiles) {
  const entry = { draft }
  pending.set(key, entry)
  entry.done = writeDraft(key, draft, changeFiles).then(() => {
    if (pending.get(key) !== entry) return
    localStorage.removeItem(key)
    return true
  }).catch(() => {
    if (pending.get(key) !== entry) return
    // An empty draft must also mask a stale IndexedDB value after a send.
    localStorage.setItem(key, JSON.stringify(draft))
    return false
  }).then(written => {
    if (pending.get(key) === entry) pending.delete(key)
    return written
  }, error => {
    entry.error = error
    throw error
  })
  return entry.done
}

export function saveInitialDraft(sid, text) {
  return persist(draftKey(sid), { text, files: [] }, true)
}

async function flushDrafts(retryFailed) {
  // A user can type, switch chats or finish attaching files during a commit.
  // Recheck all composers, including ones mounted while we were waiting.
  for (;;) {
    for (const editor of editors) editor.save()
    const writes = []
    for (const [key, entry] of pending) {
      if (!entry.error) writes.push(entry.done)
      else if (retryFailed) writes.push(persist(key, entry.draft, true))
    }
    if (!writes.length) break
    await Promise.allSettled(writes)
    retryFailed = false
  }
  if (pending.size) throw Error(`有 ${pending.size} 个会话的草稿或附件无法写入本地存储，请保留窗口并检查可用空间。`)
}

function currentEditor(key) {
  for (const editor of editors) if (editor.key === key && editor.ready.current) return editor
}

export async function restoreQueueDraft(sid, items, shared = false) {
  const key = draftKey(sid)
  const before = currentEditor(key)?.latest.current
  // The popup may have saved a newer draft during the all-window flush.
  // Prefer shared storage over a clean, stale main-window editor in that case.
  const stored = shared || !before ? await load(key) : before
  const editor = currentEditor(key)
  const draft = editor && (editor.dirty() || (before && editor.latest.current !== before)) ? editor.latest.current : stored
  const restored = queuedDraft(items)
  const next = { ...draft, text: [restored.text, draft.text].filter(Boolean).join('\n\n'),
    files: restored.files.length ? [...restored.files, ...draft.files] : draft.files }
  if (!editor) return persist(key, next, true)
  editor.update(next)
  editor.save()
  await pending.get(key)?.done
}

export async function prepareDesktopExit(queues) {
  const errors = []
  const failedSids = new Set()
  const flush = async retryFailed => {
    try { await flushDrafts(retryFailed) } catch (error) { errors.push(error.message) }
  }
  await flush(true)
  for (const { sid, queue } of queues) {
    try {
      if (!sid || !queue) throw Error('缺少会话或队列信息')
      const items = [...(queue.steering || []), ...(queue.followUp || [])]
      if (items.length) await restoreQueueDraft(sid, items, true)
      if (queue.truncated || queue.imagesDropped) errors.push(`${sid} 的队列不完整，${items.length ? '已保存 OMP 返回的内容，' : ''}部分消息或图片无法恢复。`)
    } catch (error) {
      failedSids.add(sid)
      errors.push(`${sid} 的排队消息无法保存到草稿：${error.message}`)
    }
  }
  if (queues.length) await flush(false)
  // Report only recoverable queue data that still needs an emergency copy.
  // OMP can return incomplete data even when everything received was saved.
  for (const {sid, queue} of queues) {
    if ((queue?.steering?.length || queue?.followUp?.length) && pending.has(draftKey(sid))) failedSids.add(sid)
  }
  if (errors.length) return { error: [...new Set(errors)].join('\n'), failedSids: [...failedSids] }
  return {}
}

export function useDraft(key, toast) {
  const [draft, setDraft] = useState(empty)
  const [loaded, setLoaded] = useState(false)
  const latest = useRef(draft)
  const previous = useRef(null)
  const filesWritten = useRef(null)
  const ready = useRef(false)
  const active = useRef(false)
  const timer = useRef(null)
  const warned = useRef(false)
  const notify = useRef(toast)
  notify.current = toast
  function save() {
    clearTimeout(timer.current)
    const next = latest.current
    const old = previous.current
    if (!ready.current || old === next) return
    previous.current = next
    const stored = filesWritten.current
    persist(key, next, stored?.files !== next.files || stored?.saved !== next.saved).then(written => {
      filesWritten.current = written ? next : null
    }, () => {
      if (pending.get(key)?.draft !== next) return
      filesWritten.current = null
      if (!warned.current) notify.current('草稿存储空间不足，请在关闭窗口前保存附件和内容。')
      warned.current = true
    })
  }
  function update(next) {
    const old = latest.current
    latest.current = next
    if (active.current) setDraft(next)
    clearTimeout(timer.current)
    if (!active.current || old.files !== next.files || old.saved !== next.saved || !next.text) save()
    else timer.current = setTimeout(save, 240)
  }
  useLayoutEffect(() => {
    active.current = true
    ready.current = false
    const editor = { key, latest, ready, update, save, dirty: () => previous.current !== latest.current }
    editors.add(editor)
    // A desktop relaunch may end the renderer before IndexedDB commits.
    // Keep a synchronous copy only when a draft still needs to be flushed.
    function onHide(){
      if(ready.current&&(editor.dirty()||pending.get(key)?.draft===latest.current)){
        try{localStorage.setItem(key,JSON.stringify(latest.current))}catch{}
      }
      save()
    }
    window.addEventListener('pagehide', onHide)
    return () => {
      active.current = false
      editors.delete(editor)
      window.removeEventListener('pagehide', onHide)
      save()
    }
  }, [key])
  useEffect(() => {
    let live = true
    load(key).then(restored => {
      if (!live) return
      latest.current = previous.current = restored
      // Migrate legacy localStorage drafts on their next edit, including files.
      filesWritten.current = pending.has(key) || localStorage.getItem(key) ? null : restored
      ready.current = true
      setDraft(restored)
      setLoaded(true)
    }, () => {
      if (!live) return
      notify.current('无法读取本地草稿，将尝试使用备用存储。')
      previous.current = latest.current
      ready.current = true
      setLoaded(true)
    })
    return () => { live = false }
  }, [key])
  return { draft, latest, loaded, update }
}
