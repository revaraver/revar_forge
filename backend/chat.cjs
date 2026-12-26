'use strict'

const { randomUUID, createHash } = require('node:crypto')
const {paths} = require('./engine.cjs')
const { createReplyTracker } = require('./reply-completion.mjs')
const { createHistoryPages } = require('./history-pages.cjs')
const { contactTitle, searchText } = require('./forge-chat.ts')
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const HISTORY_PAGE_CHARS = 6000
const SEARCH_PAGE_SIZE = 8
const SEARCH_TTL = 10 * 60 * 1000
const SEARCH_GRANTS = 512
const visible = value => !value.hidden && !value.redacted && !value.synthetic && value.display !== false
function publicReply(m) {
  if (!visible(m) || !['stop','end_turn',undefined].includes(m.stopReason)) return ''
  if (typeof m.content === 'string') return m.content.trim()
  if (!Array.isArray(m.content) || m.content.some(b => b.type === 'toolCall')) return ''
  return m.content.filter(b => b.type === 'text' && visible(b) && typeof b.text === 'string').map(b => b.text).join('').trim()
}
function publicUserText(m) {
  if (typeof m.content === 'string') return m.content.trim()
  if (!Array.isArray(m.content)) return ''
  return m.content.filter(b => b && b.type === 'text' && visible(b) && typeof b.text === 'string').map(b => b.text).join('\n').trim()
}
function historyKey(role, m, text) {
  const timestamp = Number.isFinite(m.timestamp) || typeof m.timestamp === 'string' ? m.timestamp : null
  const hash = createHash('sha256').update(JSON.stringify(m.journalEntryId ?? null)).update(text).digest('base64url').slice(0, 22)
  return {r:role, t:timestamp, h:hash}
}
function publicHistoryMessage(m) {
  if (!m || typeof m !== 'object' || !visible(m)) return
  if (m.role === 'user') {
    if (m.attribution === 'agent') return
    const text = publicUserText(m)
    return text ? {role:'user', text, key:historyKey('user', m, text)} : undefined
  }
  if (m.role === 'assistant') {
    const text = publicReply(m)
    return text ? {role:'assistant', text, key:historyKey('assistant', m, text)} : undefined
  }
}
function encodeHistoryCursor(sessionId, boundary) {
  const {r, t, h, e} = boundary
  return Buffer.from(JSON.stringify({v:2, s:sessionId, r, t, h, e}), 'utf8').toString('base64url')
}
function decodeHistoryCursor(cursor, sessionId) {
  if (cursor == null || cursor === '') return null
  if (typeof cursor !== 'string' || cursor.length > 512) throw Error('历史游标无效，请从最新历史重新读取')
  let value
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) } catch { throw Error('历史游标无效，请从最新历史重新读取') }
  if (!value || value.v !== 2 || value.s !== sessionId || !['user', 'assistant'].includes(value.r) ||
      !(value.t === null || typeof value.t === 'string' || Number.isFinite(value.t)) ||
      typeof value.h !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(value.h) ||
      !Number.isSafeInteger(value.e) || value.e < 0)
    throw Error('历史游标无效，请从最新历史重新读取')
  return {r:value.r, t:value.t, h:value.h, e:value.e}
}
const sameHistoryKey = (a, b) => a.r === b.r && a.t === b.t && a.h === b.h
// Only public user text and final public assistant text leave this module.
// Tool calls, thinking, attachments, hidden/system records and Fuse sessions never do.
async function* publicHistoryNewest(pages, owner, {file, sessionId}) {
  const snapshot = await pages.offline(owner, {file, sid:sessionId}, true)
  const token = snapshot.historyPage?.token
  try {
    const emit = list => {
      const result = []
      for (let i = list.length - 1; i >= 0; i--) {
        const item = publicHistoryMessage(list[i])
        if (item) result.push(item)
      }
      return result
    }
    const before = snapshot.historyPage?.before ?? 0
    yield* emit(snapshot.messages.slice(before))
    if (!token) return
    let end = before
    while (end > 0) {
      const older = await pages.page(owner, {token, before:end})
      if (!Number.isSafeInteger(older.from) || older.from >= end) throw Error('无法继续读取更早的历史')
      yield* emit(older.messages)
      end = older.from
    }
  } finally {
    if (token) pages.release(owner, token)
  }
}

function* archiveHistoryNewest(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    yield {role:m.role, text:m.content, key:historyKey(m.role, m, m.content)}
  }
}

// No public broker method. The source is the worker owning the private pipe.
// Keep receipts independent of UI tabs and worker restarts, for this daemon only.
function createChat({owners,workers,group,connect,rows,isShuttingDown,inheritProject,createEmpty,conversationSearch,
  historyPages = createHistoryPages(paths().sessions)}) {
  const tickets = new Map(), calls = new Map(), batches = new Map()
  function check(w,sid) {
    if (isShuttingDown() || !w || w.closing || w.rewinding || w.sid !== sid || owners.get(sid) !== w || group(sid))
      throw Error('对话不可用、正在切换或由 Fuse 管理')
  }
  // Separate from contact receipts. The caller can neither choose a hit's
  // locator nor change the query, source or offset carried by a cursor.
  const grants = new Map()
  function issue(grant) {
    const now = Date.now()
    for (const [key,old] of grants) {
      if (grants.size < SEARCH_GRANTS && old.expires > now) break
      grants.delete(key)
    }
    const key = (grant.item ? 'hit_' : 'page_') + randomUUID()
    grants.set(key,{...grant,expires:now + SEARCH_TTL})
    return key
  }
  function lookup(key,sid,turn,hit) {
    const grant = grants.get(key)
    if (!grant || grant.sid !== sid || grant.turn !== turn || !!grant.item !== hit || grant.expires <= Date.now())
      throw Error(`${hit ? '搜索命中 ticket' : '搜索游标'} 无效或已过期，请在本会话本轮重新搜索`)
    return grant
  }
  async function search(worker,p,sid) {
    const {turn,source} = p
    const text = searchText(p)
    let offset = 0
    if (p.cursor != null && p.cursor !== '') {
      const page = lookup(p.cursor,sid,turn,false)
      if (page.source !== source || page.text.toLowerCase() !== text.toLowerCase())
        throw Error('搜索游标与 query 或 source 不匹配，请重新搜索')
      offset = page.offset
    }
    const exclude = id => id === sid || !!group(id)
    const {items,incomplete,hasMore} = await conversationSearch.search({text,sources:source ? [source] : undefined,
      offset,limit:SEARCH_PAGE_SIZE,exclude})
    check(worker,sid)
    const hits = []
    for (const item of items) {
      const {id,source,title,updated,snippet,role,timestamp,count} = item
      if (exclude(id)) continue
      const ticket = issue({sid,turn,text,item})
      const hit={id,source,title,updated,snippet,role,timestamp,count,ticket}
      if (item.matchedText) {
        hit.matchedText=item.matchedText
        hit.distance=item.distance
        delete hit.count
      }
      hits.push(hit)
    }
    const cursor = hasMore ? issue({sid,turn,text,source,offset:offset + items.length}) : null
    return {items:hits,incomplete,hasMore,cursor}
  }
  async function context(worker,{ticket,turn},sid) {
    const {item,text} = lookup(ticket,sid,turn,true)
    const {id,source} = item
    if (id === sid || group(id)) throw Error('目标不是其他普通对话或已由 Fuse 管理')
    const {messages,notice} = await conversationSearch.context(item,text)
    check(worker,sid)
    lookup(ticket,sid,turn,true)
    if (group(id)) throw Error('目标已由 Fuse 管理')
    return {id,source,messages,notice}
  }
  async function history(source, p, sid) {
    const address = typeof p.sessionId === 'string' ? p.sessionId.trim().toLowerCase() : ''
    const explicitArchive = address.startsWith('agy:')
    const ompOnly = p.ompOnly || address.startsWith('session://')
    const id = address.replace(/^(?:agy:|session:\/\/)/, '')
    if (!uuid.test(id) || (explicitArchive ? ompOnly : id === sid || group(id)))
      throw Error('请指定另一条普通对话或 Antigravity 对话的完整 ID')
    const row = !explicitArchive && (await rows()).find(r => r.id === id && r.source === 'omp')
    check(source, sid)
    if (!explicitArchive && (row ? typeof row.file !== 'string' : ompOnly || owners.has(id) || workers.has(id) || group(id)))
      throw Error('未找到该普通 OMP 对话，请检查完整 ID')
    // Bind cursors to the resolved source, even for an unqualified UUID.
    const sessionId = row ? id : `agy:${id}`
    const cursor = decodeHistoryCursor(p.cursor, sessionId)
    const archive = !row && require('./agy.cjs').agyRead({id:sessionId, textOnly:true})
    const newest = archive ? archiveHistoryNewest(archive.messages)
      : publicHistoryNewest(historyPages, `chat-history:${sid}:${randomUUID()}`, {file:row.file, sessionId})
    const pieces = []
    let chars = 0, found = !cursor, boundary = null, more = false
    for await (const item of newest) {
      let end = item.text.length
      if (cursor && !found) {
        if (!sameHistoryKey(item.key, cursor)) continue
        if (cursor.e > item.text.length) throw Error('历史游标已失效，请从最新历史重新读取')
        found = true
        end = cursor.e
      }
      if (end === 0) { boundary = {...item.key, e:0}; continue }
      const space = HISTORY_PAGE_CHARS - chars
      if (end <= space) {
        pieces.push({role:item.role, text:end === item.text.length ? item.text : item.text.slice(0, end)})
        chars += end
        boundary = {...item.key, e:0}
        continue
      }
      // The next message (or remaining prefix of a split one) cannot fit whole.
      // Prefer starting it on a fresh page, but a single message larger than the
      // page limit is split at the page tail and continued by cursor without loss.
      if (pieces.length) { more = true; break }
      let start = end - space
      if (/[\uDC00-\uDFFF]/.test(item.text[start])) start++
      pieces.push({role:item.role, text:item.text.slice(start, end)})
      boundary = {...item.key, e:start}
      more = true
      break
    }
    if (cursor && !found) throw Error('历史游标已失效，请从最新历史重新读取')
    check(source, sid)
    if (!explicitArchive && (group(id) || id === sid)) throw Error('目标不是普通对话或已由 Fuse 管理')
    pieces.reverse()
    return {
      sessionId,
      ...(archive ? {source:'agy', notice:archive.notice} : {link:`session://${sessionId}`}),
      messages:pieces,
      cursor: more && boundary ? encodeHistoryCursor(sessionId, boundary) : null,
      hasMore:more,
    }
  }
  function wake(item) {
    for (const resolve of item.waiters) resolve()
    item.waiters.clear()
  }
  async function sendReceipt(source,{sourceId,ticket,sessionId,status,reply,error}) {
    try {
      check(source,sourceId)
      await source.jobs.chatReply({ticket,sessionId,status,reply,error})
    } catch {
      // The original worker or its pipe may be gone. Keep the ticket queryable.
    }
  }
  function finish(item,status,error,reply) {
    if (item.done) return
    Object.assign(item,{status,error,reply,done:true})
    const batch = batches.get(item.target)
    if (batch) {
      batch.items.delete(item)
      if (batch.current === item) batch.current = null
      if (!batch.items.size) batches.delete(item.target)
    }
    delete item.target
    delete item.candidate
    // An outstanding wait() receives the same final answer inline. Avoid
    // scheduling an additional model turn to read that answer a second time.
    const source = item.waiters.size ? null : item.listener
    wake(item)
    delete item.listener
    // chatReply can start a model turn. Unsuccessful outcomes stay query-only.
    if (source && status === 'completed' && reply) void sendReceipt(source,item)
    // Bound completed receipt retention, never evict work in progress.
    if (tickets.size > 256) for (const [id,old] of tickets) {
      if (old.done) { tickets.delete(id); calls.delete(old.key) }
      if (tickets.size <= 256) break
    }
  }
  function closed(w) {
    const batch = batches.get(w)
    if (batch) for (const item of batch.items) finish(item,'interrupted','目标已关闭或切换，请核对历史，勿重复发送')
  }
  function observe(w,frame) {
    const batch = batches.get(w)
    if (!batch || frame?.type === 'message_update') return
    const m = frame?.message
    const human = frame?.type === 'message_start' && m?.role === 'user' && m.attribution !== 'agent'
    const contact = frame?.type === 'message_end' && m?.customType === 'forge-contact'
    if (human || contact || (frame?.type === 'message_end' && m?.customType === 'forge-contact-reply')) {
      // Only a matching contact can own the next answer. All other turns cut it off.
      const item = contact && tickets.get(m.details?.ticket)
      batch.current = batch.items.has(item) && item.sourceId === m.details.sourceId ? item : null
      batch.unrelated = !batch.current
      batch.settled = false
      if (batch.current) item.status = 'running'
    }
    const current = batch.current
    if (current) {
      if (frame?.type === 'message_end' && m?.role === 'assistant') {
        current.candidate = publicReply(m)
        current.cancelled = ['aborted','cancelled'].includes(m.stopReason)
      } else if (['tool_execution_start','auto_retry_start','agent_start'].includes(frame?.type) ||
                 (frame?.type === 'message_start' && m?.role === 'assistant') ||
                 (frame?.type === 'agent_end' && (frame.awaitingAsyncWork || frame.isTerminal === false || frame.yielded === false))) {
        current.candidate = ''
      }
    }
    if (frame?.type === 'session_settled' || (frame?.type === 'prompt_result' && frame.sessionSettled === true &&
        !frame.error && !['error','failed'].includes(frame.status))) batch.settled = true
    if (['agent_start','auto_retry_start','tool_execution_start','message_start'].includes(frame?.type)) batch.settled = false
    if (!batch.unrelated && frame?.type === 'prompt_result' && ['aborted','cancelled'].includes(frame.status)) batch.cancelled = true
    if (w.dialogs.size) for (const item of batch.items) wake(item)
    const event = frame ? {type:'rpc',id:w.sid,frame} : {type:'worker',id:w.sid,busy:w.busy}
    const outcome = batch.tracker.observe(event)
    if (!batch.settled || w.busy || w.recovery.busy) return
    if (frame && !outcome && !batch.cancelled && !current?.cancelled) return
    for (const item of batch.items) {
      // Settlement of an unrelated contact cannot consume a pending listener.
      if (item.status === 'queued' && (!item.accepted || batch.unrelated)) continue
      if (item.cancelled || batch.cancelled) finish(item,'cancelled','目标任务已取消')
      else if (outcome?.error) finish(item,'failed','目标执行失败，请在目标对话查看错误')
      else if (outcome?.completed && item.candidate) finish(item,'completed',undefined,item.candidate)
      else finish(item,'interrupted','未确认本条消息的独立最终回复，请查看目标对话')
    }
  }
  async function deliver(source,item,p) {
    const {sessionId,sourceId,ticket,created} = item
    const createOnConnect = created && !createEmpty
    let target = owners.get(sessionId)
    if (!target) {
      let row
      if (!created) row = (await rows()).find(r => r.id === sessionId && r.source === 'omp')
      else if (createOnConnect) row = {cwd:source.cwd}
      else {
        row = await createEmpty(sourceId,sessionId,source.cwd,p.title)
      }
      if (!row) throw Error('未找到该普通 OMP 对话，请检查完整 ID')
      check(source,sourceId)
      target = owners.get(sessionId)
      if (!target) {
        if (group(sessionId) || workers.has(sessionId)) throw Error('目标由 Fuse 管理或会话标识已变化')
        if (createOnConnect) inheritProject?.(sourceId, sessionId)
        const snapshot = await connect({id:sessionId,cwd:row.cwd,sid:createOnConnect ? undefined : sessionId})
        if (snapshot.sid !== sessionId) throw Error('目标会话标识已变化，未发送')
        target = owners.get(sessionId)
      }
    }
    check(target,sessionId)
    await target.started
    check(source,sourceId)
    check(target,sessionId)
    if (createOnConnect) await target.rpc({type:'set_session_name',name:p.title})
    check(source,sourceId)
    check(target,sessionId)
    if (target.compactQueue.holding || target.recovery.busy || target.recovery.state?.confirm)
      throw Error('目标正在压缩、处理压缩队列或恢复，未发送，请稍后再试')
    if (target.live || target.dictating) throw Error('目标在使用实时语音，未发送')
    if (p.listen !== false) {
      let batch = batches.get(target)
      if (batch && batch.sourceId !== sourceId) throw Error('其他对话正在等待该目标回复，请稍后再试')
      if (!batch) {
        batch = {sourceId,items:new Set(),tracker:createReplyTracker(),unrelated:target.busy}
        batch.tracker.snapshot([{id:sessionId,busy:target.busy}])
        batches.set(target,batch)
      }
      item.target = target
      batch.items.add(item)
    }
    target.turn++
    target.abortGuard = null
    target.admitting++
    try {
      const delivered = await target.jobs.chatMessage({ticket,sourceId,message:p.message,steer:p.action === 'steer',listen:p.listen,
        title:!created && !target.hasName ? p.title : undefined})
      if (delivered?.title && target.sid === sessionId) target.contactNamed(delivered.title)
      if (p.listen === false) finish(item,'sent')
      else item.accepted = true
    } finally { target.admitting-- }
  }
  async function request(source,p,sid) {
    check(source,sid)
    const {action,waitSeconds = 20} = p
    if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 60) throw Error('等待时间应为 0 到 60 秒')
    if (action === 'history' || action === 'search' || action === 'context') {
      if (!p.turn || !p.callId) throw Error('请先确认本轮对话授权')
      if (action === 'history') return history(source,p,sid)
      if (!conversationSearch) throw Error('对话搜索服务不可用')
      return action === 'search' ? search(source,p,sid) : context(source,p,sid)
    }
    let item, listen = false
    if (action === 'status' || action === 'wait') {
      item = tickets.get(p.ticket)
      if (!item || item.sourceId !== sid) throw Error('未找到属于本对话的回执，后台重启后请核对目标历史')
    } else {
      const created = action === 'create'
      if (typeof p.sessionId === 'string' && /^\s*agy:/i.test(p.sessionId)) throw Error('Antigravity 历史只读，不可发送消息或续聊')
      if ((!created && !['send','steer'].includes(action)) || !p.callId || !p.turn || typeof p.message !== 'string' || !p.message.trim()) throw Error('请指定操作和非空消息')
      if (!created && (!uuid.test(p.sessionId) || p.sessionId === sid || group(p.sessionId))) throw Error('请指定另一条普通对话的完整 ID')
      const key = JSON.stringify([sid,p.turn,p.callId])
      item = calls.get(key)
      if (!item) {
        p = {...p,title:contactTitle(p.title,created)}
        listen = p.listen === true
        item = {key,sourceId:sid,sessionId:created ? randomUUID() : p.sessionId,created,ticket:randomUUID(),status:'queued',waiters:new Set()}
        calls.set(key,item)
        tickets.set(item.ticket,item)
        const admission = deliver(source,item,p).catch(error => finish(item,'failed',error.message))
        // Startup can be waiting for an interactive approval. Always return a
        // ticket in time, even when the caller requested immediate admission.
        let timer
        try { await Promise.race([admission,new Promise(resolve => {timer = setTimeout(resolve,10000)})]) }
        finally { clearTimeout(timer) }
      }
    }
    const waiting = () => !item.done && owners.get(item.sessionId)?.dialogs.size
    if (action !== 'status' && !item.done && !waiting() && waitSeconds) {
      const {promise,resolve} = Promise.withResolvers()
      const timer = setTimeout(resolve,waitSeconds*1000)
      item.waiters.add(resolve)
      try { await promise } finally { clearTimeout(timer); item.waiters.delete(resolve) }
    }
    check(source,sid)
    // Only the original call can arm delivery, once it returns without a result.
    if (listen && !item.done) item.listener = source
    const {ticket,sessionId,status,reply,error,created} = item
    return {ticket,sessionId,link:`session://${sessionId}`,created,status:waiting() ? 'waiting' : status,reply,error}
  }
  return {request,observe,closed}
}
module.exports = {createChat,publicReply,HISTORY_PAGE_CHARS}
