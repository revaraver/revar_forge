'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {Worker,parentPort,workerData}=require('node:worker_threads')
const {stamp}=require('./conversation-bundle.cjs')

if(parentPort && workerData?.conversationIndex) {
  const {initialize}=require('./conversation-index.cjs')
  let db,queue=Promise.resolve(),failures=new Map()
  const primary=require('./conversation-primary.cjs')
  async function run({action,text,full,id,ids,blobs,expected,empty}) {
    if(action==='close') { db?.close();parentPort.close();return }
    if(action==='search')return db?.matches(text)||[]
    db??=await (workerData.primary?primary.openPrimary(workerData):initialize(workerData))
    if(action==='createEmpty' && workerData.primary)return db.createEmpty(workerData,empty)
    if(action==='checkout')return primary.checkout(db,workerData,id,failures.get(id))
    if(action==='removeArchived') {
      const source=db._sql.get`SELECT file,stamp FROM sources WHERE id=${id}`
      if(!workerData.primary||!source||source.file!==expected.file||source.stamp!==expected.stamp||fs.existsSync(source.file))throw Error('对话状态已变化，请刷新后重试')
      primary.relative(workerData.sessionDir,source.file)
      return db.remove(db.previewDelete([id]))
    }
    if(action==='retire') {
      for(const sid of ids)primary.retire(db,workerData,sid)
      if(blobs)primary.collectBlobs(db,workerData)
      return
    }
    const {sources,errors,failures:current}=await db.sync(workerData,full)
    failures=current
    return {sources,stats:db.stats(),error:errors.slice(0,3).join(' · '),pending:errors.length}
  }
  parentPort.on('message',request=>{
    queue=queue.then(()=>run(request)).then(value=>parentPort.postMessage({seq:request.seq,value}),
      error=>parentPort.postMessage({seq:request.seq,error:error.message}))
  })
}

module.exports=function start({dataDir,sessionDir,legacyDir,ompPath,broadcast=()=>{}}) {
  const primary=!!legacyDir, pins=new Set(), removing=new Set(), restoring=new Set()
  let nativeClients=0, cleanup=Promise.resolve()
  const file=path.join(dataDir,'conversations.sqlite')
  let state={mode:'initializing',file,pending:1},records=new Map(),seq=0,active,closing=false,timer,dirty=false,deep=false,watcher,dead
  const requests=new Map()
  const worker=new Worker(__filename,{workerData:{conversationIndex:true,dataDir,sessionDir,file,primary,legacyDir,ompPath}})
  function failed(error) {
    dead=error
    for(const promise of requests.values())promise.reject(error)
    requests.clear();records.clear()
    if(!closing) {state={mode:primary?'error':'jsonl',file,error:error.message,pending:1};broadcast({type:'conversationStorage'})}
  }
  worker.on('error',failed)
  worker.once('exit',()=>{if(!closing||requests.size)failed(Error('对话存储线程已退出'))})
  worker.on('message',({seq,value,error})=>{
    const req=requests.get(seq)
    requests.delete(seq)
    if(error)req?.reject(Error(error));else req?.resolve(value)
  })
  function request(action,params) {
    if(dead) return Promise.reject(dead)
    const req=Promise.withResolvers()
    requests.set(++seq,req)
    worker.postMessage({seq,action,...params})
    return req.promise
  }
  async function checkpoint(full=false) {
    // A forced checkpoint subsumes any sweep already scheduled by fs.watch.
    clearTimeout(timer);timer=null
    deep||=full
    dirty=true
    if(active)return active
    active=(async()=>{
      do {
        const full=deep
        dirty=deep=false
        try {
          const {stats,sources,error,pending}=await request('sync',{full})
          records=new Map(sources.map(s=>{
            const record=JSON.parse(s.row_json)
            if(record.row.id!==s.id||record.row.file!==s.file)throw Error('历史映射不一致')
            return [s.file,{...record,queries:new Map(),stamp:s.stamp}]
          }))
          state={mode:'sqlite',file,...stats,error,pending}
        } catch(e) { if(!primary)records.clear();state={mode:primary?'error':'jsonl',file,error:e.message,pending:1} }
      } while(dirty && !dead)
    })().finally(()=>{active=null;if(!closing)broadcast({type:'conversationStorage'})})
    return active
  }
  function schedule(full=true,delay=1800) {
    if(closing||dead)return
    deep||=full
    if(timer&&delay)return
    clearTimeout(timer)
    timer=setTimeout(()=>{timer=null;void checkpoint()},delay)
    timer.unref()
  }
  // One writer and a bounded queue even with many parallel task journals.
  // A periodic sweep also catches CLI writes and missed filesystem events.
  try {
    fs.mkdirSync(sessionDir,{recursive:true})
    watcher=fs.watch(sessionDir,{recursive:true,persistent:false},()=>schedule(true,12000))
    watcher.on('error',()=>watcher.close())
  } catch { /* periodic sweep remains available */ }
  const sweep=setInterval(()=>primary?void sweepIdle():schedule(true,0),60000).unref()
  const ready=checkpoint(true)
  function ensureReady() {
    if(primary&&state.mode!=='sqlite')throw Error(state.error||'正在准备对话数据库')
  }
  async function checkout(id) {
    await ready
    ensureReady()
    if(!primary)return
    if(removing.has(id))throw Error('正在删除此对话')
    const entry=[...records.values()].find(r=>r.row.id===id)
    if(entry&&fs.existsSync(entry.row.file)&&stamp(fs.statSync(entry.row.file))!==entry.stamp)await checkpoint(true)
    ensureReady()
    if(removing.has(id))throw Error('正在删除此对话')
    return request('checkout',{id})
  }
  async function reclaim() {
    if(!primary||nativeClients||dead)return
    await checkpoint(true)
    if(state.error||nativeClients)return
    let ids=[...records.values()].filter(r=>!pins.has(r.row.id)&&fs.existsSync(r.row.file)).map(r=>r.row.id)
    const {held,unknown}=await require('./conversation-primary.cjs').leases(ompPath,ids)
    if(nativeClients||dead)return
    ids=ids.filter(id=>!held.has(id)&&!unknown.has(id)&&!pins.has(id))
    await request('retire',{ids,blobs:!pins.size&&!held.size&&!unknown.size})
  }
  function sweepIdle() {
    if(!primary||closing)return cleanup
    cleanup=cleanup.then(reclaim).catch(error=>{state={...state,error:error.message,pending:1}})
    return cleanup
  }
  return {
    ready,checkpoint,schedule,primary,checkout,sweepIdle,
    async createEmpty(empty,{restore=false}={}) {
      await ready
      ensureReady()
      const {id}=empty
      if(!primary||closing||pins.has(id)||removing.has(id)||restoring.has(id))throw Error('无法登记空对话')
      if(restore)restoring.add(id)
      try {
        if(restore) {
          const existing=[...records.values()].find(r=>r.row.id===id)
          if(existing)return existing.row
          const {held,unknown}=await require('./conversation-primary.cjs').leases(ompPath,[id])
          ensureReady()
          if(held.size||unknown.size||nativeClients||state.error||closing||pins.has(id))throw Error('无法确认旧空对话未被占用或已同步')
        }
        const {record,stamp,project}=await request('createEmpty',{empty:{...empty,restore}})
        records.set(record.row.file,{...record,stamp,queries:new Map()})
        schedule(false,300)
        return {...record.row,projectId:project}
      } finally {if(restore)restoring.delete(id)}
    },
    async removeArchived({id,cwd,file,fresh}) {
      if(!primary||removing.has(id)||restoring.has(id))throw Error('无法删除此对话')
      removing.add(id)
      try {
        await ready
        await sweepIdle()
        ensureReady()
        const record=[...records.values()].find(r=>r.row.id===id)
        if(!record&&fresh&&!file&&!state.error)return false
        if(!record||path.relative(record.row.cwd,cwd)||(file&&path.relative(record.row.file,file)))throw Error('对话位置已变化，请刷新后重试')
        if(pins.has(id)||fs.existsSync(record.row.file))throw Error(state.error||'此对话仍被占用或未归档，请稍后重试')
        const {held,unknown}=await require('./conversation-primary.cjs').leases(ompPath,[id])
        if(held.size||unknown.size||pins.has(id))throw Error('无法确认会话空闲，请稍后重试')
        await request('removeArchived',{id,expected:{file:record.row.file,stamp:record.stamp}})
        records.delete(record.row.file)
        await checkpoint(true)
        return true
      } finally { removing.delete(id) }
    },
    pin(id){if(primary)pins.add(id)},
    unpin(id){pins.delete(id)},
    async nativeStart(ids) {
      nativeClients++
      try {
        await ready;ensureReady()
        const selected=ids??[...records.values()].map(r=>r.row.id)
        for(const id of selected)if(!pins.has(id))await checkout(id)
      } catch(e) {nativeClients--;throw e}
    },
    async nativeEnd(){nativeClients--;if(nativeClients)await checkpoint(true);else await sweepIdle()},
    catalog(){ensureReady();return [...records.values()]},
    status:()=>({...state,primary,nativeClients,pending:state.pending||Number(!!active)}),
    record(file,stat) {const r=records.get(file);return r?.stamp===stamp(stat)?r:undefined},
    current(record) {return records.get(record.row.file)===record},
    async matches(text) {
      if(active||closing||state.mode!=='sqlite'||text.length>512)return []
      return request('search',{text}).catch(()=>[])
    },
    observe(event) {
      if(primary && event.type==='nativeMode' && !event.mode && event.sid){pins.delete(event.sid);void sweepIdle()}
      if(event.type==='worker'&&(event.closed||!event.busy)||event.type==='rpc'&&event.frame?.type==='session_settled')schedule(true,0)
    },
    async close() {
      closing=true;watcher?.close();clearInterval(sweep);clearTimeout(timer)
      if(dead)return
      await cleanup
      if(primary)await reclaim().catch(e=>{state={...state,error:e.message}})
      else await checkpoint(true)
      if(state.error)console.warn('对话库待下次启动重试',state.error)
      await request('close').catch(()=>{})
    }
  }
}
