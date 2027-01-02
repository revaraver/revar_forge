'use strict'
const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID, createHash } = require('node:crypto')
const { Worker, parentPort, workerData } = require('node:worker_threads')

// OMP journals may end in an incomplete line while the worker is appending.
async function walk(file, visit) {
  const sql=process.env.FORGE_SQL_PRIMARY==='1' && !require('node:fs').existsSync(file) && await require('./sql-history-reader.cjs').openSqlHistoryFile(file)
  const handle = sql || await fs.open(file, 'r')
  try {
    const lines=sql?require('node:readline').createInterface({input:handle.createReadStream(),crlfDelay:Infinity}):handle.readLines({autoClose:false})
    for await (const line of lines) {
      if (!line) continue
      let entry
      try { entry = JSON.parse(line) } catch { continue }
      if (entry?.type) visit(entry)
    }
  } finally { await handle.close() }
}

function fields(result) {
  const { summary, shortSummary, tokensBefore, tokensAfter, method, warning, firstKeptEntryId, durationMs } = result
  return {summary:summary || shortSummary, tokensBefore, tokensAfter, method, warning, firstKeptEntryId, durationMs}
}

// get_messages returns the rebuilt context, which can contain just the latest
// summary followed by retained messages. Recover older entries on this path only.
async function nativeRecords(file) {
  const nodes = new Map()
  let leaf
  await walk(file, entry => {
    if (entry.type === 'session' || entry.type === 'title') return
    const parent = Object.hasOwn(entry, 'parentId') ? entry.parentId : leaf
    leaf = entry.id ?? nodes.size
    const record = entry.type === 'compaction' ? {
      id:`native-${leaf}`, nativeEntryId:entry.id, status:'done', ended:Date.parse(entry.timestamp), ...fields(entry)
    } : null
    nodes.set(leaf, {parent, record})
  })
  const rows = []
  while (nodes.has(leaf)) {
    const {parent, record} = nodes.get(leaf)
    nodes.delete(leaf)
    if (record) rows.push(record)
    leaf = parent
  }
  return rows.reverse()
}

const parts = ['input','output','cacheRead','cacheWrite']
async function usageFiles(files) {
  const calls = [], failures = []
  for (const {file,id} of files) {
    const start = calls.length
    try {
      await walk(file, entry => {
        const m = entry.type === 'model_usage' ? entry : entry.type === 'message' && entry.message?.role === 'assistant' ? entry.message : null
        const u = m?.usage
        if (!u) return
        // Forks inherit the original entry IDs and timestamps.
        const key = entry.id ? `${entry.timestamp}/${entry.id}` : `${id}/${calls.length}`
        calls.push([key,id,m.purpose || 'conversation',...parts.map(k => u[k] || 0),u.cost?.total,...parts.map(k => u.cost?.[k])])
      })
    } catch (error) {
      if (!['ENOENT','EPERM','EACCES','EBUSY'].includes(error.code)) throw error
      calls.length = start
      failures.push(id)
    }
  }
  return {calls, failures}
}
if (parentPort && workerData?.forgeUsage) {
  usageFiles(workerData.forgeUsage).then(data => parentPort.postMessage(data))
}
function scanGroup(files) {
  return new Promise((resolve,reject) => {
    const worker = new Worker(__filename,{workerData:{forgeUsage:files}})
    worker.once('message',resolve)
    worker.once('error',reject)
    worker.once('exit',code => { if (code) reject(Error(`用量统计进程退出 (${code})`)) })
  })
}
function aggregate() {
  return {calls:0, total:0, priced:0, cost:0, parts:{}, purposes:Object.create(null)}
}
function addUsage(sum, row) {
  sum.calls++
  parts.forEach((key,index) => {
    const part = sum.parts[key] ??= {tokens:0,cost:0,priced:0}
    sum.total += row[index+3]
    part.tokens += row[index+3]
    if (Number.isFinite(row[index+8])) { part.priced++; part.cost += row[index+8] }
  })
  const purpose = sum.purposes[row[2]] ??= {calls:0,cost:0,priced:0}
  purpose.calls++
  if (Number.isFinite(row[7])) {
    sum.priced++; sum.cost += row[7]
    purpose.priced++; purpose.cost += row[7]
  }
}
async function projectStats(rows, sid) {
  const count = Math.min(24,rows.length,Math.ceil(rows.reduce((n,r) => n+r.size,0) / (8*1024*1024)) || 1)
  const groups = Array.from({length:count},() => [])
  rows.sort((a,b) => b.size-a.size).forEach(({file,id},i) => groups[i%count].push({file,id}))
  const project = aggregate(), session = aggregate(), seen = new Set()
  let unavailable = 0
  await Promise.all(groups.map(async group => {
    const {calls,failures} = await scanGroup(group)
    unavailable += failures.length
    for (const row of calls) {
      if (row[1] === sid) addUsage(session,row)
      if (seen.has(row[0])) continue
      seen.add(row[0]); addUsage(project,row)
    }
  }))
  return {project,session,files:rows.length,unavailable}
}

function updateMetrics(row, frame) {
  const progress = frame.progress
  const percent = frame.percent ?? progress?.percent ?? (Number.isFinite(progress?.current) && progress.total > 0 ? Math.round(1000*progress.current/progress.total)/10 : undefined)
  const stage = frame.stage ?? progress?.stage
  const speed = frame.tokensPerSecond ?? progress?.tokensPerSecond
  if (typeof stage === 'string') row.stage = stage
  if (Number.isFinite(percent) && percent >= 0 && percent <= 100) row.percent = percent
  if (Number.isFinite(speed) && speed >= 0) row.speed = speed
  if (Number.isFinite(frame.tokensBefore)) row.tokensBefore = frame.tokensBefore
  if (Number.isFinite(frame.tokensAfter)) row.tokensAfter = frame.tokensAfter
  if (Number.isFinite(frame.durationMs)) row.durationMs = frame.durationMs
}

module.exports = function ({dataDir, broadcast, call, storage}) {
  const sessions = new Map(), pending = new Map(), scans = new Map()
  const dir = path.join(dataDir,'compactions')
  const journal = sid => path.join(dir,createHash('sha256').update(sid).digest('hex')+'.jsonl')
  function publish(s, record, save = true) {
    broadcast({type:'compaction',id:s.id,sid:s.sid,record:{...record}})
    if (!save) return
    const file = journal(s.sid), line = JSON.stringify({type:'record',record})+'\n'
    const write = (pending.get(file) || Promise.resolve()).then(async () => {
      await fs.mkdir(dir,{recursive:true})
      await fs.appendFile(file,line)
    }).catch(error => broadcast({type:'rpc',id:s.id,frame:{type:'notice',level:'error',message:`保存压缩记录失败：${error.message}`}}))
    pending.set(file,write)
    write.finally(() => { if (pending.get(file) === write) pending.delete(file) })
  }
  function bind(id,sid) {
    let s = sessions.get(id)
    if (s?.sid !== sid) {
      s = {id,sid,count:0,streaming:new Set()}
      sessions.set(id,s)
    }
    return s
  }
  function recordContext(id,{type,sid,entryId,firstKeptEntryId,snapshot}) {
    if (type === 'compactionIdentity') {
      // The independent extension pipe can beat even auto_compaction_start.
      // Match the committed boundary before assigning a native ID to the card.
      const s = sessions.get(id)
      if (!entryId || s?.sid !== sid || s.latest?.nativeEntryId === entryId) return
      const row = s.latest
      if (row?.status === 'done' && !row.nativeEntryId && firstKeptEntryId && row.firstKeptEntryId === firstKeptEntryId) {
        row.nativeEntryId = entryId
        publish(s,row)
      } else {
        s.identity = {entryId,firstKeptEntryId}
      }
      return
    }
    if (!snapshot?.entryId || !storage) return
    const notice = {type:'compactionContext',id,sid,entryId:snapshot.entryId,firstKeptEntryId:snapshot.firstKeptEntryId}
    return storage.saveContext(sid,snapshot).then(saved=>{
      if (saved) broadcast(notice)
    },error=>broadcast({type:'rpc',id,frame:{type:'notice',level:'warning',message:`保存压缩上下文失败：${error.message}`}}))
  }
  async function compactionContext({id,sid,entryId,firstKeptEntryId}) {
    if (!sid || (!entryId && !firstKeptEntryId)) return null
    const saved = await storage?.readContext(sid,{entryId,firstKeptEntryId})
    if (saved) return saved
    // No connection or new model call just to inspect an old card.
    return entryId ? call('compactionExcerpt',{id,sid,entryId}) : null
  }
  function remember(id,{sid,state,messages}) {
    const s = bind(id,sid || state.sessionId || id)
    s.file = state.sessionFile
    s.hasSummary = messages.some(m => m.role === 'compactionSummary')
    s.count = messages.length
    s.tail = messages.at(-1)?.timestamp
    if (state.isCompacting && !s.running && !s.latest) {
      s.running = {id:randomUUID(),status:'running',at:s.count,anchor:s.tail}
      publish(s,s.running)
    }
  }
  function observe({type,id,sid,frame,closed,error}) {
    if (type === 'worker') {
      if (closed) {
        const s = sessions.get(id)
        if (s?.running) publish(s,{...s.running,status:'failed',error:error || '会话连接已中断',ended:Date.now()})
        sessions.delete(id)
      } else if (sid) bind(id,sid)
      return
    }
    const s = sessions.get(id)
    if (type !== 'rpc' || !s) return
    if (frame.type === 'command_output' && (frame.text || frame.output || frame.content || frame.message)) s.count++
    if (frame.type === 'message_start' || frame.type === 'message_update' || frame.type === 'message_end') {
      if (!frame.message) return
      if (!s.streaming.has(frame.messageId) && (frame.type === 'message_start' || !s.tail || s.tail !== frame.message.timestamp)) s.count++
      s.tail = frame.message.timestamp
      if (frame.type === 'message_end') s.streaming.delete(frame.messageId)
      else s.streaming.add(frame.messageId)
      return
    }
    const match = /^(?:(auto|manual)_)?compaction_(start|progress|update|end)$/.exec(frame.type)
    if (!match) return
    const [,kind,phase] = match
    // The extension pipe can deliver the final phase after the RPC commit.
    if (!s.running && (phase === 'progress' || phase === 'update')) return
    const row = s.running ??= {id:randomUUID(),at:s.count,anchor:s.tail,status:'running'}
    if (kind) row.kind = kind
    if (frame.reason) row.reason = frame.reason
    if (frame.action || frame.mode) row.method = frame.action || frame.mode
    if (phase === 'start') row.started ??= Date.now()
    if (phase === 'end' && !frame.result && !frame.skipped && !frame.aborted && !frame.errorMessage) {
      row.error = 'OMP 未报告压缩结果'
    }
    updateMetrics(row,frame)
    if (phase !== 'end') return publish(s,row,phase === 'start')
    s.running = null
    const identity = s.identity
    s.identity = undefined
    row.ended = Date.now()
    row.status = frame.result ? 'done' : frame.skipped ? 'skipped' : frame.aborted ? 'cancelled' : 'failed'
    if (frame.errorMessage) row.error = frame.errorMessage
    if (frame.result) {
      for (const [key,value] of Object.entries(fields(frame.result))) if (value != null) row[key] = value
      if (identity && identity.firstKeptEntryId === row.firstKeptEntryId) row.nativeEntryId = identity.entryId
      updateMetrics(row,frame.result)
      s.hasSummary = true
    }
    s.latest = row
    publish(s,row)
    // Only use the first post-commit snapshot. A later turn's context size is
    // not evidence of the result of this compression.
    if (row.status === 'done' && row.tokensAfter == null) {
      const count = s.count
      call('rpc',{id,cmd:{type:'get_state'}}).then(state => {
        const after = state.contextUsage?.tokens
        if (state.isCompacting || sessions.get(id) !== s || s.running || s.latest !== row || count !== s.count || !Number.isFinite(after)) return
        row.tokensAfter = after
        row.snapshot = true
        publish(s,row)
      },() => {})
    }
  }
  async function compactions({id,sid,readonly}) {
    const s = sessions.get(id)
    sid ||= s?.sid || id
    const file = journal(sid), rows = new Map()
    await pending.get(file)
    try { await walk(file, e => { if (e.type === 'record') rows.set(e.record.id,e.record) }) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    const active = s?.sid === sid ? s.running : [...sessions.values()].find(item => item.sid === sid && item.running)?.running
    if (s?.sid === sid && s.latest) rows.set(s.latest.id,s.latest)
    if (active) rows.set(active.id,active)
    for (const row of rows.values()) {
      if (row.status === 'running' && row !== active) Object.assign(row,{status:'failed',error:'连接中断，未收到压缩结果'})
    }
    let native = []
    if (!readonly && s?.sid === sid && s.hasSummary && s.file) {
      try { native = await nativeRecords(s.file) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    return {rows:[...rows.values()],native}
  }
  async function projectUsage({id}) {
    const worker = (await call('workers')).find(w => w.id === id) || (await call('nativeModes')).find(w => w.id === id)
    if (!worker) throw Error('请先连接会话')
    const key = worker.sid || id
    if (!scans.has(key)) scans.set(key,call('projectRows').then(rows => projectStats(rows.filter(require('./scopes.cjs').inProject(dataDir,key,worker.cwd)),key)).finally(() => scans.delete(key)))
    return scans.get(key)
  }
  return {observe,remember,compactions,compactionContext,recordContext,projectUsage}
}
