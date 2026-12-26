import { attachHistory, rowIndex } from './historyPages.mjs'

const isLegacy = id => typeof id === 'string' && id.startsWith('legacy:')
const messageKey = m => `${m.role}/${m.timestamp}/${m.toolCallId || ''}`
const messageFrame = frame => frame?.message?.timestamp != null &&
  (frame.type === 'message_start' || frame.type === 'message_update' || frame.type === 'message_end')

function mixedIdentity({ id, sid, source }) {
  if (isLegacy(id)) return !!sid && sid !== id
  return isLegacy(sid) || source === 'omp-legacy'
}

// Approximate UTF-16 payloads without encoding or copying strings. Limit the
// descent into arbitrary tool arguments and results inside the IPC records.
function textBytes(value, depth = 8) {
  if (typeof value === 'string') return value.length * 2
  if (!value || typeof value !== 'object' || !depth) return 0
  let bytes = 0
  if (Array.isArray(value)) {
    for (const item of value) bytes += textBytes(item, depth - 1)
  } else {
    for (const key in value) bytes += textBytes(value[key], depth - 1)
  }
  return bytes
}

// Each window already receives every worker's events. Keep the data for recent
// conversations live without keeping their React trees or timers mounted.
export function createChatCache(api, create, receive, {
  limit = 8, ttl = 60 * 60_000, maxBytes = 256 * 1024 * 1024
} = {}) {
  const entries = new Map()
  const idle = new Map()
  const matches = (entry, { cwd, sid }) => entry && entry.cwd === cwd && (!sid || entry.sid === sid)
  function unpark(entry) {
    clearTimeout(entry.timer)
    clearTimeout(entry.measureTimer)
    entry.measureTimer = null
    idle.delete(entry)
  }
  function forget(entry) {
    if (entries.get(entry.id) === entry) entries.delete(entry.id)
    if (!entry.offline || !entry.views.size) entry.store?.history?.release()
    unpark(entry)
  }
  // Give a freshly connected view time to attach before charging its history.
  // Coalesce background streaming updates without renewing TTL or LRU order.
  function scheduleMeasure(entry) {
    if (entry.measureTimer != null || !idle.has(entry)) return
    entry.measureTimer = setTimeout(() => {
      entry.measureTimer = null
      const { messages, tools, compactionHistory } = entry.store
      let bytes = textBytes(messages) + textBytes(compactionHistory)
      if (tools) for (const tool of tools.values()) bytes += textBytes(tool)
      if (bytes > maxBytes) return forget(entry)
      idle.set(entry, bytes)
      let total = 0
      for (const size of idle.values()) total += size
      for (const [oldest, size] of idle) {
        if (total <= maxBytes) break
        total -= size
        forget(oldest)
      }
    }, 5_000)
  }
  function park(entry) {
    if (entry.views.size) return
    if (entries.get(entry.id) !== entry) { if (entry.offline) entry.store?.history?.release(); return }
    if (entry.store.history && !localStorage.getItem(`forge.chat.scroll.${entry.sid}`)) entry.store.history.trim()
    idle.set(entry, 0)
    entry.timer = setTimeout(() => forget(entry), ttl)
    while (idle.size > limit) forget(idle.keys().next().value)
    scheduleMeasure(entry)
  }
  function peek(params) {
    const entry = entries.get(params.id)
    return matches(entry, params) && !mixedIdentity(params) && entry.store ? entry : null
  }
  function connect(params) {
    const { id, cwd } = params
    // Legacy journals have no live counterpart. Never let a missing filename
    // (or an activation attempt) turn a read into a worker connection.
    const legacy = isLegacy(id)
    if (mixedIdentity(params)) return Promise.reject(Error('旧历史会话标识不匹配'))
    const sid = legacy ? id : params.sid
    const old = entries.get(id)
    const offline = legacy || !!params.historyFile
    if (matches(old, params) && (!old.offline || (offline && old.revision === params.revision))) {
      if (idle.has(old)) {
        unpark(old)
        park(old)
      }
      return old.loading || Promise.resolve(old)
    }
    if (old) forget(old)
    const entry = { id, cwd, sid, offline, revision:params.revision, views: new Set(), joining: new Map() }
    entries.set(id, entry)
    const load = offline ? api.call('offlineHistory', legacy ? {sid} : {sid,file:params.historyFile})
      : api.call('connect', {...params,pageHistory:true})
    entry.loading = load.then(async snapshot => {
      const mismatch = [snapshot.sid, snapshot.state?.sessionId].some(value =>
        value != null && (legacy ? value !== id : isLegacy(value)))
      if (entries.get(id) !== entry || mismatch) {
        if (snapshot.historyPage) api.call('releaseHistory',{token:snapshot.historyPage.token}).catch(()=>{})
        throw Error(mismatch ? '旧历史会话标识不匹配' : '会话进程已变化，请重新连接')
      }
      entry.sid = snapshot.sid || sid
      entry.store = create(snapshot)
      // A reconnect can finish before IPC delivers the start/end pair for
      // the resubmitted question already at the end of this snapshot.
      const last = snapshot.messages.at(-1)
      if (last?.role === 'user' && last.timestamp != null) entry.joinedUser = messageKey(last)
      if (snapshot.bodyIds) entry.store.bodyIds = snapshot.bodyIds
      if (snapshot.historyPage) attachHistory(entry, api, snapshot.historyPage)
      // A compressed journal may still be crossing IPC while new replies arrive.
      // The snapshot may already include some of them. Match its tail before
      // applying only the missing messages and the latest live partial.
      const tail = entry.joining
      entry.joining = null
      let persisted
      for (const event of tail.values()) {
        if (event.type === 'rpc') entry.store.visited = true
        if (messageFrame(event.frame)) {
          const { message, type } = event.frame
          const key = messageKey(message)
          if (!persisted) {
            persisted = new Set()
            for (const row of snapshot.messages) if (row) persisted.add(messageKey(row))
          }
          if (persisted.has(key)) {
            // A matching timestamp may still be a partial captured before
            // message_end. Finish that slot instead of losing the final text.
            const last = snapshot.messages.at(-1)
            if (!last || messageKey(last) !== key || last.role === 'user' || type === 'message_start') continue
            if (type === 'message_update' && last.stopReason && !snapshot.busy) continue
          }
        }
        receive(entry, event)
      }
      if (entry.store.history) {
        const saved = JSON.parse(localStorage.getItem(`forge.chat.scroll.${entry.sid}`) || 'null')
        if (saved?.key) await entry.store.history.ensure(rowIndex(saved.key)).catch(()=>{})
        if (entries.get(id) !== entry) throw Error('会话进程已变化，请重新连接')
      }
      entry.loading = null
      park(entry)
      return entry
    }).catch(error => { forget(entry); throw error })
    return entry.loading
  }
  function attach(entry, view) {
    unpark(entry)
    entry.views.add(view)
    return () => {
      if (entry.views.delete(view)) park(entry)
    }
  }
  api.on(event => {
    if (isLegacy(event.id) || isLegacy(event.sid)) return
    if (event.type === 'disconnect') {
      for (const entry of entries.values()) {
        if (isLegacy(entry.id)) continue
        if (entry.store) {
          entry.store.failed = true
          for (const view of entry.views) view.repaint()
        }
        forget(entry)
      }
      return
    }
    if (event.type === 'compaction') {
      for (const entry of entries.values()) {
        if (entry.store && entry.sid === event.sid) {
          entry.store.compactionHistory = null
          scheduleMeasure(entry)
        }
      }
      return
    }
    const entry = entries.get(event.id)
    if (!entry) return
    if (event.type === 'sessionDeleted') return forget(entry)
    if (entry.offline) {
      if (['reload','workerDetached','nativeMode','worker'].includes(event.type)) forget(entry)
      return
    }
    const worker = event.type === 'worker'
    const replaced = worker && ((entry.sid && event.sid && entry.sid !== event.sid) ||
      (entry.pid && event.pid && entry.pid !== event.pid))
    if (worker && event.pid) entry.pid = event.pid
    if (entry.store) {
      if (entry.joinedUser && messageFrame(event.frame)) {
        const replay = messageKey(event.frame.message) === entry.joinedUser
        if (!replay || event.frame.type === 'message_end') entry.joinedUser = null
        if (replay) return
      }
      receive(entry, event)
      if (event.type === 'rpc') scheduleMeasure(entry)
    } else if (event.type === 'rpc' || worker || event.type === 'workerDraining' || event.type === 'workerDrainCancelled') {
      // Only message updates replace a complete earlier frame. Keep incremental
      // tool output, queue changes, approvals and settlement in arrival order.
      const frame = event.frame
      const key = messageFrame(frame) ? frame.messageId ?? messageKey(frame.message) : event
      entry.joining.set(key, event)
    }
    if (replaced || (worker && (event.closed || event.error)) ||
        ['workerDetached', 'reload', 'nativeMode'].includes(event.type)) forget(entry)
  })
  return { peek, connect, attach }
}
