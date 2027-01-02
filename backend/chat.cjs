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

// Contact and receipt access require the worker's private pipe. The desktop
// can resolve a source + ticket to a navigation target only.
// Keep receipts independent of UI tabs and worker restarts, for this daemon only.
function createChat({owners,workers,group,connect,rows,isShuttingDown,inheritProject,createEmpty,conversationSearch,topics,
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
    const scoped = p.topicGroupId !== undefined
    if (scoped && (!uuid.test(p.topicGroupId) || explicitArchive || !topics)) throw Error('无法核对话题组权限')
    if (p.evidence && !scoped) throw Error('执行证据只允许按本组权限查阅')
    const ompOnly = scoped || p.ompOnly || address.startsWith('session://')
    const id = address.replace(/^(?:agy:|session:\/\/)/, '')
    if (!uuid.test(id) || (explicitArchive ? ompOnly : id === sid || group(id)))
      throw Error('请指定另一条普通对话或 Antigravity 对话的完整 ID')
    const verify = () => {
      check(source,sid)
      if (scoped) topics.authorize(sid,id,p.evidence ? 'evidence' : 'history',p.topicGroupId)
      if (!explicitArchive && group(id)) throw Error('目标不是普通对话或已由 Fuse 管理')
    }
    verify()
    const row = !explicitArchive && (await rows()).find(r => r.id === id && r.source === 'omp')
    verify()
    if (!explicitArchive && (row ? typeof row.file !== 'string' : ompOnly || owners.has(id) || workers.has(id) || group(id)))
      throw Error('未找到该普通 OMP 对话，请检查完整 ID')
    // Bind cursors to the resolved source, even for an unqualified UUID.
    const sessionId = row ? id : `agy:${id}`
    if (p.evidence) {
      const result = await require('./topic-evidence.cjs').topicEvidence(historyPages,{
        owner:`topic-evidence:${sid}:${randomUUID()}`,file:row.file,sessionId,cursor:p.cursor
      })
      verify()
      return result
    }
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
    verify()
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
  // Only an explicitly nominated recipient may be resumed for a final report.
  // No report is sent by roster updates, board activity or receipt polling.
  async function handoff(item,id,reply) {
    const {route,sourceId,sessionId,ticket,title} = item
    const eligible = () => !isShuttingDown() && !group(id) && topics.canReport(route,sourceId,sessionId,id)
    item.delivery[id] = 'pending'
    try {
      if (!eligible()) throw Error('组员身份已变化')
      let receiver = owners.get(id)
      if (!receiver) {
        const row = (await rows()).find(r => r.source === 'omp' && r.id === id)
        if (!row || !eligible()) throw Error('收件人不可用')
        receiver = owners.get(id)
        if (!receiver) {
          if (workers.has(id) || (await connect({id,sid:id,cwd:row.cwd})).sid !== id) throw Error('会话标识已变更')
          receiver = owners.get(id)
        }
      }
      check(receiver,id)
      if (receiver.started) await receiver.started
      check(receiver,id)
      if (!eligible() || receiver.live || receiver.dictating || receiver.recovery.busy || receiver.compactQueue.holding)
        throw Error('当前无法接收汇报')
      await receiver.jobs.chatReply({ticket,sessionId,requestedBy:sourceId,title,status:'completed',reply})
      item.delivery[id] = 'sent'
    } catch (error) {
      item.delivery[id] = 'failed'
      item.reportErrors ??= {}
      item.reportErrors[id] = error.message
    }
  }
  function finish(item,status,error,reply) {
    if (item.done) return
    const {route,sourceId,sessionId} = item
    const ownReply = !route || (route.recipients.has(sourceId) && topics.canReport(route,sourceId,sessionId,sourceId))
    Object.assign(item,{status,error,reply:ownReply ? reply : undefined,done:true})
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
    if (status === 'completed' && reply) {
      if (source && ownReply) void sendReceipt(source,item)
      if (route) for (const id of route.ids) if (id !== sourceId) void handoff(item,id,reply)
    }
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
    if (human || contact || (frame?.type === 'message_end' && ['forge-contact-reply','forge-schedule'].includes(m?.customType))) {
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
    // Install membership before the first contact can start a model request.
    if (created && p.topic) topics.attach(sourceId,sessionId,p.topic)
    if (item.route) {
      if (created) item.route.targetJoined = topics.reports(sourceId,sessionId,[],item.route.groupId).targetJoined
      for (const id of item.route.ids) {
        if (!topics.canReport(item.route,sourceId,sessionId,id)) throw Error('汇报对象已改变，请重新选择')
      }
    }
    if (!created && p.listen !== false && p.action !== 'dispatch') {
      const batch = batches.get(target)
      if (batch && batch.sourceId !== sourceId) throw Error('其他对话正在等待该目标回复，请稍后再试')
    }
    if (!created) topics?.authorize(sourceId,sessionId,p.notice ? 'notice' : p.action,p.topicGroupId,true,
      source.turn === p.sourceTurn ? p.requestedMember : undefined)
    else if (topics && !topics.access(sourceId).write && p.topic?.mode !== 'join') throw Error('工程只读成员只能创建组内研究下级')
    if (p.action === 'dispatch') {
      target.admitting++
      const admitted = Promise.withResolvers()
      const {agent,name,message,refs} = p
      const started = ({agentId,jobId}) => {
        Object.assign(item,{agentId,jobId,status:'running'})
        admitted.resolve()
      }
      const run = async () => {
        try {
          const result = await target.jobs.chatTask({ticket,sourceId,agent,name,message,refs},started)
          if (result.agentId) item.agentId = result.agentId
          finish(item,result.status,result.error,result.reply)
        } catch (error) { finish(item,'failed',error.message) }
        finally { target.admitting--; admitted.resolve() }
      }
      void run()
      return admitted.promise
    }
    if (p.listen !== false) {
      let batch = batches.get(target)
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
        ...(item.route && {reportTo:item.route.ids}), ...(p.notice && {notice:true}),
        ...(p.refs && {refs:p.refs}),
        title:!created && !target.hasName ? p.title : undefined})
      if (delivered?.title && target.sid === sessionId) target.contactNamed(delivered.title)
      if (p.listen === false) finish(item,'sent')
      else item.accepted = true
    } finally { target.admitting-- }
  }
  async function request(source,p,sid) {
    check(source,sid)
    if (p.action === 'topic') {
      if (!['brief','ack'].includes(p.topic?.op) && (!p.turn || !p.callId)) throw Error('请先确认本轮话题组操作')
      if (['create','add'].includes(p.topic?.op)) {
        await topics.validate(p.topic,sid)
        check(source,sid)
      }
      return topics.run(p.topic,sid,p.requestedMember)
    }
    if (p.action === 'topicReport') {
      if (!['send','steer','dispatch','create'].includes(p.mode) || !topics ||
          (p.mode === 'create' ? p.topic?.mode !== 'join' : p.topic !== undefined)) throw Error('汇报只适用于本组任务')
      p = {...p,action:p.mode}
    } else if (p.action === 'topicCreate') {
      if (!p.topic?.mode) throw Error('请指定新对话的话题组关系')
      p = {...p,action:'create'}
    } else if (p.topic) throw Error('请使用话题组建对话接口')
    if (p.action === 'forward') {
      if (!['send','steer','create','dispatch'].includes(p.mode) || !p.refs?.length) throw Error('无效的跨对话引用')
      p = {...p,action:p.mode}
    }
    if (p.notice) {
      if (p.action !== 'send' || !p.topicGroupId || (p.reportTo !== undefined && (!Array.isArray(p.reportTo) || p.reportTo.length)))
        throw Error('仅可向本组负责人发送无需回送的告知')
      p = {...p,reportTo:[],listen:false,waitSeconds:0}
    }
    if (p.reportTo !== undefined && (!topics || !['send','steer','dispatch','create'].includes(p.action) ||
        (p.action === 'create' && p.topic?.mode !== 'join'))) throw Error('汇报只适用于本组任务')
    const {action,waitSeconds = action === 'wait' ? 20 : 0} = p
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
      if ((!created && !['send','steer','dispatch'].includes(action)) || !p.callId || !p.turn || typeof p.message !== 'string' || !p.message.trim()) throw Error('请指定操作和非空消息')
      if (action === 'dispatch' && (!['task','scout'].includes(p.agent) || p.name !== undefined && !/^[A-Z][A-Za-z0-9]{0,31}$/.test(p.name))) throw Error('无效的普通子代理类型或名称')
      if (!created && (!uuid.test(p.sessionId) || p.sessionId === sid || group(p.sessionId))) throw Error('请指定另一条普通对话的完整 ID')
      const key = JSON.stringify([sid,p.turn,p.callId])
      item = calls.get(key)
      if (!item) {
        p = {...p,title:contactTitle(p.title,created)}
        if (created) {
          if (topics) {
            const caller = topics.access(sid)
            if (caller.grouped && !caller.research) throw Error('没有新建研究对话的权限')
            if (!caller.write && p.topic?.mode !== 'join') throw Error('工程只读成员只能创建组内研究下级')
          }
          if (p.topic) p.topic = topics.plan(sid,p.topic)
        } else {
          if (p.topicGroupId !== undefined && (!topics || !uuid.test(p.topicGroupId))) throw Error('无法核对话题组权限')
          p.sourceTurn = source.turn
          const topicGroupId = topics?.authorize(sid,p.sessionId,p.notice ? 'notice' : action,p.topicGroupId,false,p.requestedMember)
          if (topicGroupId) p.topicGroupId = topicGroupId
        }
        const sessionId = created ? randomUUID() : p.sessionId
        let route
        if (p.reportTo !== undefined) {
          route = topics.reports(sid,sessionId,p.reportTo,p.topicGroupId,created)
          p.topicGroupId = route.groupId
          p.listen = !!route.ids.length
        }
        listen = route ? route.recipients.has(sid) : p.listen === true
        item = {key,sourceId:sid,sessionId,created,ticket:randomUUID(),status:'queued',waiters:new Set(),
          ...(route && {route,title:p.title,delivery:{}})}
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
    // A second wait must not take over an armed callback. Explicit inline
    // waits still suppress the callback only if they consume the final reply.
    const subscribed = item.listener === source
    const inline = action === 'wait' && p.listen === false
    if (action !== 'status' && waitSeconds && !item.done && (!subscribed || inline) && !waiting() &&
        (!item.route || item.route.recipients.has(sid))) {
      const {promise,resolve} = Promise.withResolvers()
      const timer = setTimeout(resolve,waitSeconds*1000)
      item.waiters.add(resolve)
      try { await promise } finally { clearTimeout(timer); item.waiters.delete(resolve) }
    }
    check(source,sid)
    // Only the original call can arm delivery, once it returns without a result.
    if (listen && !item.done) item.listener = source
    const {ticket,sessionId,status,reply,error,created} = item
    return {ticket,sessionId,link:`session://${sessionId}`,created,status:waiting() ? 'waiting' : status,reply,error,
      ...(item.listener === source && {subscribed:true}),
      ...(item.route && {reportTo:item.route.ids,delivery:{...item.delivery},reportErrors:item.reportErrors}),
      ...(item.agentId && {agentId:item.agentId,jobId:item.jobId})}
  }
  function chatTarget({sid,ticket}) {
    const item = tickets.get(ticket)
    return item && item.sourceId === sid ? {sessionId:item.sessionId} : null
  }
  return {request,observe,closed,chatTarget}
}
module.exports = {createChat,publicReply,HISTORY_PAGE_CHARS}
