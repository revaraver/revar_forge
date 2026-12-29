'use strict'
// Index the OMP journal away from the Electron event loop. Only offsets, turn
// previews and compaction markers survive the scan, never a second transcript.
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID, createHash } = require('node:crypto')
const { headings } = require('./outline-headings.mjs')
const checksum = bytes => createHash('sha256').update(bytes).digest('base64')
const { Worker, parentPort, workerData } = require('node:worker_threads')
const { asMessage, hydrateImages } = require('./history.cjs')
const { publicText, countHits, visible } = require('./conversation-journal.cjs')
const { markMessage } = require('./fork-journal.cjs')
const { withHistoryFile, sqlJournalStat } = require('./sql-history-reader.cjs')
const { treeRecord, sessionTree } = require('./session-tree.cjs')
const pageSize = 96
const key = m => `${m.role}/${m.timestamp}/${m.toolCallId || ''}`
function preview(m) {
  if (m.redacted) return ''
  const value = typeof m.content === 'string' ? m.content : Array.isArray(m.content) && m.content.find(b=>b.type==='text' && !b.hidden && !b.redacted && b.display!==false)?.text
  return typeof value === 'string' ? value.slice(0,170) : ''
}
function answerHeadings(m) {
  if (m.redacted || m.stopReason==='toolUse') return []
  if (!Array.isArray(m.content)) return typeof m.content==='string' ? headings(m.content).map(h=>({...h,block:0})) : []
  if (m.content.some(b=>b.type==='toolCall')) return []
  const result=[]
  let block=0, body=false, boundary=false, lines=[]
  function flush() {
    for (const h of headings(lines.join('\n'))) result.push({...h,block})
    lines=[]
  }
  for (const [i,b] of m.content.entries()) {
    if (b.hidden || b.redacted || b.display===false) continue
    if (b.type==='thinking' && !b.narration) {
      if (body && (b.thinking?.trim() || b.duration>0)) boundary=true
      continue
    }
    const text=b.type==='text' ? b.text : b.type==='thinking' && b.narration ? b.thinking : ''
    if (!text?.trim() && b.type!=='image') continue
    if (boundary) { flush(); block=i; boundary=false }
    body=true
    if (text) lines.push(text)
  }
  flush()
  return result
}
function stub(m) {
  if (m.role === 'compactionSummary') return m
  const summary = {role:m.role,timestamp:m.timestamp,hidden:true,deferred:true}
  if (m.role==='user' && !m.hidden && m.display!==false && m.attribution!=='agent') {
    summary.turn = true
    summary.content = preview(m)
  }
  if (m.role==='assistant' && !m.hidden && m.display!==false) {
    summary.content = preview(m)
    summary.calls = Array.isArray(m.content) ? m.content.filter(b=>b.type==='toolCall' && ['task','subagent'].includes(b.name)) : []
    const titles=answerHeadings(m)
    if (titles.length) summary.headings=titles
  }
  if (m.role==='toolResult' && ['todo','todo_write','task','subagent'].includes(m.toolName)) {
    summary.toolName = m.toolName
    summary.details = m.details
    summary.content = m.content
    summary.isError = m.isError
  }
  return summary
}
// Keep the rewind index independent of renderer stubs. Even task results and
// image blocks must stay on the indexing thread. Match ChatMessage.messageText.
function rewindRecord(entry, {target,files}) {
  const {type,id,message:m}=entry
  if (type!=='message' || !m || (m.role!=='user' && m.role!=='assistant')) return
  if (target.role==='assistant') {
    // Keep only turn boundaries and the candidate ID, never the reply body.
    const event={role:m.role}
    if (m.role==='assistant' && (m.timestamp ?? Date.parse(entry.timestamp))===target.timestamp) event.text=publicText(entry)
    markMessage(event,entry,target)
    if (event.shown) return event.match ? {id,match:true} : {role:m.role}
    return
  }
  const human=m.role==='user' && m.attribution!=='agent'
  const visible=!m.hidden && m.display!==false && (human || m.role==='assistant')
  let match=visible && m.role===target.role && m.timestamp===target.timestamp
  if (match && target.text!==undefined) {
    const text=typeof m.content==='string' ? m.content : Array.isArray(m.content)
      ? m.content.filter(b=>b.type==='text').map(b=>b.text).join('\n') : m.text || m.summary || m.output || ''
    match=text===target.text
  }
  if (match || (files && human)) return {id,match,visible,turn:m.timestamp==null ? null : String(m.timestamp)}
}
// Shared with the SQL page builder. Keep tool previews and branch settings
// identical on the native fallback and on the indexed path.
function projectEntry(entry,start,length,hash,intents) {
  const m=asMessage(entry)
  const record=m && {id:entry.id,start,length,hash,stub:stub(m),key:key(m)}
  if (record && (m.role==='user' || m.role==='assistant') && visible(entry) && visible(m) &&
      (typeof m.content==='string' ? m.content : Array.isArray(m.content) && m.content.some(b=>b.type==='text' && b.text && visible(b)))) record.body=true
  const node={parent:entry.parentId,record}
  if(entry.type==='custom' && entry.customType==='tool_execution_start' &&
     typeof entry.data?.toolCallId==='string' && typeof entry.data.intent==='string' && entry.data.intent.trim()) {
    intents[entry.data.toolCallId]=entry.data.intent.trim()
  }
  if (entry.type==='model_change' && entry.resolvedModelIsFallback!==true &&
      (!entry.role || entry.role==='default') && typeof entry.model==='string') {
    const slash=entry.model.indexOf('/')
    if (slash>0) node.model={provider:entry.model.slice(0,slash),id:entry.model.slice(slash+1)}
  }
  if (entry.type==='thinking_level_change') node.level=entry.configured || entry.thinkingLevel
  if (entry.type==='custom' && entry.customType==='forge-effort') {
    node.level=entry.data?.level
    const route=entry.data?.route, slash=route?.indexOf('/')
    if (slash>0) node.model={provider:route.slice(0,slash),id:route.slice(slash+1)}
  }
  return node
}
function indexJournal({file, sid, legacy, ...options}) {
  return withHistoryFile(file,legacy,handle=>indexHandle(handle,sid,options))
}
// A search worker already runs off the main thread. Project each entry while
// scanning, retaining only text and empty position markers for the active leaf.
async function legacyBranch({file,id}, legacy, project) {
  return withHistoryFile(file,legacy,async handle=>{
    const {nodes,leaf,size}=await indexHandle(handle,id,{offline:true,project})
    if (size!==legacy.stat.size) throw Error('历史文件已变化，请刷新会话')
    return branch(nodes,leaf)
  })
}
async function indexHandle(handle, sid, {rewind, offline, project, tree}) {
  let offset = 0, header, since, leaf, fallback
  const nodes = new Map()
  const intents = {}
  function accept(bytes) {
    const start = offset
    offset += bytes.length + 1
    if (!bytes.length) return
    const entry = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''))
    if (entry.type === 'title') return
    if (!header) {
      if (entry.type !== 'session' || entry.id !== sid) throw Error('会话标识不匹配')
      header = entry
      return
    }
    // V1 journals are linear and have no entry IDs. Use numeric positions
    // only for offline reading. A rewind still requires real OMP entry IDs.
    const legacy=offline && (header.version??1)===1 && entry.id==null && !Object.hasOwn(entry,'parentId')
    if (legacy) entry.id=nodes.size
    else if (typeof entry.id!=='string' || !entry.id || nodes.has(entry.id)) throw Error('旧版或重复的条目编号')
    let node={}
    if (tree) node.record=treeRecord(entry)
    else if (rewind) node.record=rewindRecord(entry,rewind)
    else if (project) {
      const m=asMessage(entry)
      if (m) node.record=project(entry,m) || true
    } else node=projectEntry(entry,start,bytes.length,checksum(bytes),intents)
    node.parent=Object.hasOwn(entry,'parentId') ? entry.parentId : since
    nodes.set(entry.id,node)
    since = entry.id
    leaf = entry.activeLeafId === undefined ? since : entry.activeLeafId
    if (leaf === since) fallback = leaf
  }
  // A single attachment can span many chunks. Join a split line only once.
  const fragments=[]
  for await (const chunk of handle.createReadStream({highWaterMark:1024*1024})) {
    let pos=0, end
    while ((end=chunk.indexOf(10,pos))!==-1) {
      const part=chunk.subarray(pos,end)
      if(fragments.length){
        fragments.push(part)
        accept(Buffer.concat(fragments))
        fragments.length=0
      }else accept(part)
      pos=end+1
    }
    if(pos<chunk.length)fragments.push(chunk.subarray(pos))
  }
  if(fragments.length)accept(Buffer.concat(fragments))
  if(!header)throw Error('无法识别 OMP 会话文件')
  if(leaf!=null&&!nodes.has(leaf))leaf=fallback
  return {nodes,since,leaf,digest:handle.digest,size:offset-(fragments.length?1:0),intents}
}
if (parentPort && workerData?.indexHistory) {
  indexJournal(workerData).then(data=>parentPort.postMessage(data))
}
function scan(file,sid,options) {
  return new Promise((resolve,reject)=>{
    const worker = new Worker(__filename,{workerData:{indexHistory:true,file,sid,...options}})
    worker.once('message',resolve)
    worker.once('error',reject)
    worker.once('exit',code=>{if(code)reject(Error('无法建立历史索引'))})
  })
}
function branch(nodes,leaf,state) {
  const records=[]
  while (leaf != null) {
    const node=nodes.get(leaf)
    if (!node) throw Error('无法确认当前分支')
    if (state && node.model) state.model ??= node.model
    if (state && node.level) state.configuredThinkingLevel ??= node.level
    nodes.delete(leaf)
    if (node.record) records.push(node.record)
    leaf=node.parent
  }
  return records.reverse()
}
async function readRange(index,from,to,bodyRecords) {
  const records=bodyRecords || index.records.slice(from,to)
  return withHistoryFile(index.file,index.legacy,async handle=>{
    // A checkout or checkpoint can change the whole journal digest while
    // preserving old rows. A different SQL snapshot must at least have grown.
    if (index.digest && handle.digest && index.digest!==handle.digest && (await handle.stat()).size<=index.size)
      throw Error('历史快照已变化，请刷新会话')
    const messages=[]
    for(let i=0;i<records.length;) {
      const start=records[i].start
      let next=i+1
      while(next<records.length && records[next].start+records[next].length-start<4*1024*1024 &&
        (!bodyRecords || records[next].start-records[next-1].start-records[next-1].length<65536)) next++
      const last=records[next-1], data=Buffer.allocUnsafe(last.start+last.length-start)
      let pos=0
      while(pos<data.length){
        const {bytesRead}=await handle.read(data,pos,data.length-pos,start+pos)
        if(!bytesRead) throw Error('历史文件已变化，请刷新会话')
        pos+=bytesRead
      }
      for(;i<next;i++) {
        const record=records[i], at=record.start-start
        const bytes=data.subarray(at,at+record.length)
        if (checksum(bytes)!==record.hash) throw Error('历史消息已变化，请刷新会话')
        const entry=JSON.parse(bytes.toString('utf8'))
        const legacy=index.offline && typeof record.id==='number' && entry.id==null
        if(!legacy && entry.id!==record.id) throw Error('历史位置已变化，请刷新会话')
        const m=asMessage(entry)
        if(!m || key(m)!==record.key) throw Error('历史消息已变化，请刷新会话')
        if(bodyRecords){
          messages.push(publicText(entry,m))
          continue
        }
        // The display intent map also covers other branches and private events.
        if(index.textOnly!=='evidence' && index.intents && m.role==='assistant' && Array.isArray(m.content)){
          for(const b of m.content){
            if(b?.type==='toolCall' && !b.intent && b.id && index.intents[b.id]) b.intent=index.intents[b.id]
          }
        }
        if(index.textOnly){
          m.journalEntryId=record.id
          // A received order is attributed to its sender, never to the user.
          // Keep every other envelope check, including for hidden contacts.
          const evidence=index.textOnly==='evidence'
          const contact=evidence && entry.type==='custom_message' && entry.customType==='forge-contact' && entry.attribution==='agent'
          if(!visible(contact ? {...entry,attribution:undefined} : entry) ||
              (evidence && (entry.excludeFromContext || entry.phase==='analysis')))m.hidden=true
        }
        messages.push(m)
      }
    }
    return messages
  })
}
function pageStart(records,end) {
  let start=Math.max(0,end-pageSize)
  const min=Math.max(0,start-pageSize)
  while(start>min && !records[start].stub.turn) start--
  return start
}
async function journalStat(root,file,legacyAgent,allowMissing=false) {
  if (typeof file!=='string' || !path.isAbsolute(file)) return
  const rel=path.relative(root,file)
  if(path.isAbsolute(rel)||rel.startsWith('..'+path.sep)||rel.split(path.sep).length!==2||!file.endsWith('.jsonl'))return
  try {
    const stat=await fs.promises.lstat(file)
    if(stat.isFile() && (await fs.promises.lstat(path.dirname(file))).isDirectory())return stat
  } catch (error) {
    if (error.code!=='ENOENT') throw error
    if (!legacyAgent && process.env.FORGE_SQL_PRIMARY==='1') {
      const parent=await fs.promises.lstat(path.dirname(file)).catch(e=>{if(e.code!=='ENOENT')throw e})
      if(parent && !parent.isDirectory())return
      const mapped=sqlJournalStat(file)
      if(mapped || allowMissing) return mapped
      throw Error('找不到 SQL 历史快照')
    }
    if (allowMissing) return
    throw error
  }
}
// Never request the recursive OMP tree. Read persisted previews in the index
// worker, then ask OMP only for the active leaf and any not-yet-persisted tail.
async function journalTree(root,{sessionFile:file,sessionId:sid},getEntries) {
  const stat = await journalStat(root,file,undefined,true)
  const index = stat?.size && await scan(file,sid,{tree:true})
  const latest = await getEntries(index?.since)
  return sessionTree(index?.nodes ?? new Map(), latest)
}
// OMP disables paging during a live prompt. If the live snapshot itself is
// too large, use the persisted display path only after OMP confirms its leaf.
async function journalMessages(root,{sessionFile:file,sessionId:sid},getEntries) {
  if(!await journalStat(root,file))throw Error('无法确认会话日志位置，请刷新会话')
  const {nodes,since,digest,size,intents}=await scan(file,sid)
  if(!since)throw Error('会话尚未写入，请刷新后重试')
  const {entries,leafId}=await getEntries(since)
  if(!leafId || !Array.isArray(entries) || entries.length)throw Error('会话记录已变化，请刷新后重试')
  const records=branch(nodes,leafId)
  return readRange({file,records,digest,size,intents},0,records.length)
}
async function locateRewind(root,{sessionFile:file,sessionId:sid},target,files,getEntries) {
  const stat=await journalStat(root,file)
  if(!stat)throw Error('无法确认会话日志位置，请刷新会话')
  if (target.role==='assistant' && files) throw Error('回复回退不能恢复文件')
  const {nodes,since}=await scan(file,sid,{rewind:{target,files}})
  if(!since)throw Error('会话日志中找不到这条消息，请刷新会话')
  const duplicates=new Set()
  if(files){
    const seen=new Set()
    for(const {record} of nodes.values()){
      if(record?.turn==null)continue
      if(seen.has(record.turn))duplicates.add(record.turn)
      seen.add(record.turn)
    }
  }
  const after=await journalStat(root,file)
  if(!after || stat.size!==after.size || stat.mtimeMs!==after.mtimeMs || stat.ino!==after.ino)throw Error('会话日志已变化，请重新选择')
  // The newest persisted entry is only an incremental cursor, never the leaf.
  const {leafId,entries}=await getEntries(since)
  if(!leafId || !Array.isArray(entries) || entries.length)throw Error('会话记录已变化，请刷新后重试')
  const records=branch(nodes,leafId)
  const matches=records.filter(r=>r.match)
  if(matches.length!==1)throw Error('无法唯一定位当前分支中的这条消息，请刷新后再试')
  const entryId=matches[0].id
  if (target.role==='assistant' && records[records.indexOf(matches[0])+1]?.role==='assistant') throw Error('不能回退到中间回复，请选择完整回复')
  if(!files)return {entryId,leafId}
  // File history is keyed by user timestamp alone. A duplicate on a sibling
  // makes attribution unsafe even when the active prompt's text is unique.
  const turns=[]
  for(let i=records.length-1;i>=0;i--){
    const {id,visible,turn}=records[i]
    if(visible && turn!=null){
      if(duplicates.has(turn))throw Error('多个提问时间相同，无法确认文件所属分支')
      turns.push(turn)
    }
    if(id===entryId)break
  }
  return {entryId,leafId,turns}
}
// The page token owns the selected leaf. A SQL hit may belong to another
// branch, and a working file can already contain a newer, unindexed tail.
function bodyIds(records) {
  const ids=Object.create(null)
  for(let i=0;i<records.length;i++)if(records[i].body)ids[records[i].id]=i
  return ids
}
function createHistoryPages(root,{legacyAgent,searchBody,prepareHistory}={}) {
  const indices=new Map()
  async function historyIndex(file,sid,stat,options) {
    if(!legacyAgent && prepareHistory && stat.size>=1024*1024 && process.env.FORGE_SQL_PRIMARY==='1') {
      try {
        // A matching SQL snapshot needs no round trip to the storage writer.
        // A newer, uncommitted working file must be scanned directly.
        const readIndex=()=>withHistoryFile(file,null,handle=>handle.projection ? handle.projection(sid) : null)
        const cached=await readIndex()
        if(cached)return cached
        if(cached===undefined && await prepareHistory(sid)) {
          const index=await readIndex()
          if(index)return index
        }
      } catch(error) {
        // An older broker or a failed cache write must not hide a readable journal.
        console.warn('历史索引不可用，按日志读取',error.message)
      }
    }
    return scan(file,sid,options)
  }
  async function prepare(owner,snapshot,getEntries) {
    const file=snapshot.state?.sessionFile, context=snapshot.messages
    const marker=context.findLast(m=>m.role==='compactionSummary')
    if (!file || (!marker && context.length<=pageSize*2)) return false
    const stat=await journalStat(root,file)
    if(!stat || (!marker && stat.size<512*1024))return false
    const {nodes,since,digest,size,intents}=await historyIndex(file,snapshot.sid,stat)
    if(!since)return false
    // OMP owns the active leaf. A journal's final line may be on a sibling.
    const latest=await getEntries(since)
    if(!latest.leafId || latest.entries?.length)return false
    const records=branch(nodes,latest.leafId)
    // A few large tool results can exceed the transport limit even when the
    // entire compacted conversation fits in a single display page.
    if(!marker && records.length<=pageSize*2)return false
    let tail=[]
    if(marker){
      const match=records.findLast(r=>r.stub.role==='compactionSummary')
      if(!match || +new Date(match.stub.timestamp)!==+new Date(marker.timestamp))return false
      const persisted=new Set(records.map(r=>r.key))
      const after=context.slice(context.lastIndexOf(marker)+1)
      const last=after.findLastIndex(m=>m.timestamp!=null && persisted.has(key(m)))
      if(last<0 && after.some(m=>m.timestamp==null || m.timestamp<marker.timestamp))return false
      tail=after.slice(last+1)
    }else{
      if(context.length<records.length || records.some((r,i)=>key(context[i])!==r.key))return false
      tail=context.slice(records.length)
    }
    const index={file,owner,records,digest,size,intents,sid:snapshot.sid}, before=records.length<=pageSize*2 ? 0 : pageStart(records,records.length)
    snapshot.bodyIds=bodyIds(records)
    const recent=marker ? await readRange(index,before,records.length) : context.slice(before,records.length)
    if (intents) {
      for (const m of recent.concat(tail)) {
        if (m?.role === 'assistant' && Array.isArray(m.content)) {
          for (const b of m.content) if (b?.type === 'toolCall' && !b.intent && b.id && intents[b.id]) b.intent = intents[b.id]
        }
      }
    }
    // Compacted live snapshots replay the journal too. Resolve only the visible
    // page and any unsaved tail, never expand the daemon's full journal over IPC.
    const visible = await hydrateImages(tail.length ? recent.concat(tail) : recent)
    if(!before){
      snapshot.messages=visible
      return true
    }
    const token=randomUUID()
    snapshot.messages=records.slice(0,before).map(r=>r.stub).concat(visible)
    snapshot.historyPage={token,before}
    indices.set(token,index)
    return true
  }
  // Without a running worker use the same persisted leaf as transcript(). The
  // index verifies the journal header and ancestry before exposing a page.
  async function offline(owner,{file,sid},textOnly=false) {
    const stat=await journalStat(root,file,legacyAgent)
    if(!stat)throw Error('无法确认会话日志位置，请刷新会话')
    const legacy=legacyAgent && {agent:legacyAgent,stat}
    const {nodes,leaf,digest,size,intents}=await historyIndex(file,sid,stat,{offline:true,legacy})
    const state={sessionId:sid,sessionFile:file}
    const records=branch(nodes,leaf,state)
    const index={file,owner,records,digest,size,intents,sid,offline:true,textOnly,legacy}
    const before=records.length<=pageSize*2 ? 0 : pageStart(records,records.length)
    const recent=await readRange(index,before,records.length)
    if(!textOnly)await hydrateImages(recent,legacyAgent)
    const last=recent.findLast(m=>m.role==='assistant' && m.model && m.model!=='<synthetic>' && m.provider)
    if(last)state.model ??= {provider:last.provider,id:last.model}
    const ids=textOnly || legacy ? undefined : bodyIds(records)
    if(!before)return {state,messages:recent,bodyIds:ids}
    const token=randomUUID()
    indices.set(token,index)
    return {state,messages:records.slice(0,before).map(r=>r.stub).concat(recent),historyPage:{token,before},bodyIds:ids}
  }
  async function page(owner,{token,before}) {
    const index=indices.get(token)
    if(!index || index.owner!==owner || !Number.isSafeInteger(before) || before<=0 || before>index.records.length) throw Error('会话历史索引已失效，请重新加载窗口')
    const from=pageStart(index.records,before)
    const messages=await readRange(index,from,before)
    if(!index.textOnly)await hydrateImages(messages,index.legacy?.agent)
    return {from,messages}
  }
  async function find(owner,{token,text,before,since=0}) {
    const index=indices.get(token)
    if(!index || index.owner!==owner || !Number.isSafeInteger(before) || before<0 || before>index.records.length) throw Error('会话历史索引已失效，请重新加载窗口')
    if(typeof text!=='string' || !text.trim() || !Number.isFinite(since))throw Error('无效的搜索条件')
    const query=text.toLowerCase(), candidates=[]
    for(let i=0;i<before;i++){
      const record=index.records[i]
      if(!record.body)continue
      const at=record.stub.timestamp
      if(since && at && new Date(at).getTime()<since)continue
      candidates.push(i)
    }
    if(!candidates.length)return []
    const {records,sid}=index
    const last=records[candidates.at(-1)]
    const saved=searchBody && !legacyAgent && query.length<=512 && !query.includes('\0') && await searchBody({
      text,id:sid,fromByte:records[candidates[0]].start,toByte:last.start+last.length
    })
    if(indices.get(token)!==index)throw Error('会话历史索引已失效，请重新加载窗口')
    const covered=saved?.ready ? saved.indexedBytes : 0
    const hits=new Map(saved?.hits?.map(h=>[h.eid,h.count]))
    const missing=[]
    for(const i of candidates){
      const r=records[i]
      if(r.start+r.length>covered)missing.push(r)
    }
    // Read only text-bearing records outside the committed prefix, with the
    // same source, hash and branch checks as a page. Never hydrate attachments.
    if(missing.length){
      const bodies=await readRange(index,0,0,missing)
      for(let i=0;i<missing.length;i++)hits.set(missing[i].id,countHits(bodies[i].toLowerCase(),query))
    }
    const result=[]
    for(const i of candidates){
      const count=hits.get(records[i].id)
      if(count)result.push({index:i,count})
    }
    return result
  }
  function release(owner,token) {
    if(token){if(indices.get(token)?.owner===owner)indices.delete(token);return}
    for(const [key,index] of indices)if(index.owner===owner)indices.delete(key)
  }
  return {prepare,offline,page,find,release}
}
module.exports={createHistoryPages,locateRewind,journalMessages,journalTree,legacyBranch,projectEntry}
