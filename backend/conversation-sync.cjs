'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {Worker,parentPort,workerData}=require('node:worker_threads')
const {stamp}=require('./conversation-bundle.cjs')

if(parentPort && workerData?.conversationIndex) {
  const {initialize}=require('./conversation-index.cjs')
  const {saveContext,readContext}=require('./compaction-context-store.cjs')
  let db,queue=Promise.resolve(),failures=new Map(),startup=true
  const primary=require('./conversation-primary.cjs')
  async function run({action,text,full,id,ids,blobs,stop,expected,empty,snapshot,query,fork}) {
    if(action==='close')return db?.close()
    if(action==='search')return db?.matches(text)||[]
    if(action==='searchBody')return db.searchBody(query)
    if(action==='searchIndex')return db.searchIndex(query)
    if(action==='searchContext')return db.searchContext(query)
    db??=await (workerData.primary?primary.openPrimary(workerData):initialize(workerData))
    if(action==='prepareHistory')return require('./history-projection.cjs').prepare(db,id)
    if(action==='optimize') {
      const result=await require('./optimize-storage.cjs').optimizeStorage(db,workerData)
      return {result,stats:db.stats()}
    }
    if(action==='saveContext')return saveContext(db,id,snapshot)
    if(action==='readContext')return readContext(db,id,query)
    if(action==='createEmpty' && workerData.primary)return db.createEmpty(workerData,empty)
    if(action==='createFork' && workerData.primary)return require('./fork-conversation.cjs').createFork(db,workerData,fork)
    if(action==='checkout')return primary.checkout(db,workerData,id,failures.get(id))
    if(action==='removeArchived') {
      const source=db._sql.get`SELECT file,stamp FROM sources WHERE id=${id}`
      if(!workerData.primary||!source||source.file!==expected.file||source.stamp!==expected.stamp||fs.existsSync(source.file))throw Error('对话状态已变化，请刷新后重试')
      primary.relative(workerData.sessionDir,source.file)
      return db.remove(db.previewDelete([id]))
    }
    if(action==='retire') {
      const errors=[],cancelled=()=>Atomics.load(stop,0)!==0
      for(const sid of ids) {
        if(cancelled())break
        try { primary.retire(db,workerData,sid,false,cancelled) }
        catch(e) { failures.set(sid,e.message);errors.push([sid,e.message]) }
      }
      if(blobs&&!failures.size&&!cancelled())primary.collectBlobs(db,workerData,cancelled)
      return errors
    }
    const snapshotResult=await db.sync(workerData,full)
    const {errors,failures:current}=snapshotResult
    failures=current
    // Only the first, full checkpoint precedes all checkout, pin and native
    // admissions. Never migrate a conversation underneath an active worker.
    if(startup && workerData.primary && !errors.length) {
      try {
        if(await require('./audio-maintenance.cjs').applyPending(db,workerData)) snapshotResult.sources=db.sources()
      } catch(error) {
        snapshotResult.sources=db.sources()
        console.warn('保留音频清理请求，下次启动重试',error.message)
      }
    }
    startup=false
    return {sources:snapshotResult.sources,stats:db.stats(),failures,error:errors.slice(0,3).join(' · '),pending:errors.length}
  }
  parentPort.on('message',request=>{
    queue=queue.then(async()=>{
      try {parentPort.postMessage({seq:request.seq,value:await run(request)})}
      catch(error) {parentPort.postMessage({seq:request.seq,error:error.message})}
      finally {if(request.action==='close')parentPort.close()}
    })
  })
}

module.exports=function start({dataDir,sessionDir,legacyDir,ompPath,broadcast=()=>{}}) {
  const primary=!!legacyDir, pins=new Set(), removing=new Set(), restoring=new Set()
  const started=Date.now(),recent=new Map(),idleMs=5*60000
  let nativeClients=0, cleanup, failures=new Map(), globalError='', optimizing=false
  let draining=false,probe,retiring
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
    if(closing)return active
    // A forced checkpoint subsumes any sweep already scheduled by fs.watch.
    clearTimeout(timer);timer=null
    deep||=full
    dirty=true
    if(active)return active
    active=(async()=>{
      do {
        // A shallow scan can skip a failed sidecar when its main journal is unchanged.
        const full=deep||(primary&&!!state.error)
        dirty=deep=false
        try {
          const {stats,sources,error,pending,failures:current}=await request('sync',{full})
          records=new Map(sources.map(s=>{
            const record=JSON.parse(s.row_json)
            if(record.row.id!==s.id||record.row.file!==s.file)throw Error('历史映射不一致')
            return [s.file,{...record,queries:new Map(),stamp:s.stamp}]
          }))
          failures=current
          // Only failures tied to an existing source can safely be isolated.
          globalError=pending===failures.size?'':'存在无法确认归属的未同步会话，请稍后重试'
          state={mode:'sqlite',file,...stats,error,pending}
        } catch(e) { if(!primary)records.clear();state={mode:primary?'error':'jsonl',file,error:e.message,pending:1} }
      } while(dirty && !dead)
    })().finally(()=>{active=null;if(!closing)broadcast({type:'conversationStorage'})})
    return active
  }
  function schedule(full=true,delay=1800) {
    if(draining||dead)return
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
  const sweep=setInterval(()=>primary?void sweepIdle(true):schedule(true,0),60000).unref()
  const ready=checkpoint(true)
  function ensureReady() {
    if(closing)throw Error('对话存储正在关闭')
    if(primary&&state.mode!=='sqlite')throw Error(state.error||'正在准备对话数据库')
  }
  async function checkout(id) {
    await ready
    ensureReady()
    if(!primary)return
    if(removing.has(id))throw Error('正在删除此对话')
    const entry=[...records.values()].find(r=>r.row.id===id)
    if(failures.has(id)||(entry&&fs.existsSync(entry.row.file)&&stamp(fs.statSync(entry.row.file))!==entry.stamp))await checkpoint(true)
    ensureReady()
    if(removing.has(id))throw Error('正在删除此对话')
    if(failures.has(id))throw Error(`会话未同步 · ${failures.get(id)}。已保留工作副本，请修复后重试。`)
    recent.set(id,Date.now())
    return request('checkout',{id})
  }
  function unpin(id) {
    if(pins.delete(id))recent.set(id,Date.now())
  }
  function setDraining(value) {
    if(draining===value)return
    draining=value
    if(!value)return schedule(true,0)
    // OMP may still be flushing. Fold its close events into the final sync.
    clearTimeout(timer);timer=null
    probe?.abort()
    if(retiring)Atomics.store(retiring,0,1)
  }
  async function reclaim(periodic) {
    if(draining||nativeClients||dead)return
    await checkpoint(true)
    if(draining||state.mode!=='sqlite'||globalError||nativeClients)return
    const cutoff=Date.now()-idleMs
    // Keep inherited copies through startup and allow a quick reopen after release.
    if(periodic&&started>cutoff)return
    for(const [id,time] of recent)if(time<=cutoff)recent.delete(id)
    const synced=records,ids=[]
    let blobs=!failures.size&&!pins.size
    for(const {row} of synced.values()) {
      if(failures.has(row.id)||pins.has(row.id))continue
      if(periodic&&recent.has(row.id)){blobs=false;continue}
      const stat=fs.lstatSync(row.file,{throwIfNoEntry:false})
      if(!stat)continue
      if(periodic&&stat.mtimeMs>cutoff){blobs=false;continue}
      ids.push(row.id)
    }
    if(!ids.length&&!blobs)return
    probe=new AbortController()
    const {held,unknown}=await require('./conversation-primary.cjs').leases(ompPath,ids,false,probe.signal)
    if(probe.signal.aborted||draining||nativeClients||dead||active||synced!==records)return
    const idle=ids.filter(id=>!held.has(id)&&!unknown.has(id)&&!pins.has(id)&&!(periodic&&recent.has(id)))
    const collect=blobs&&!pins.size&&idle.length===ids.length&&!held.size&&!unknown.size
    if(!idle.length&&!collect)return
    // Synchronous hash checks in the writer cannot receive a cancellation message.
    retiring=new Int32Array(new SharedArrayBuffer(4))
    const errors=await request('retire',{ids:idle,blobs:collect,stop:retiring})
    if(errors.length) {
      for(const [id,message] of errors)failures.set(id,message)
      state={...state,error:state.error||errors[0][1],pending:failures.size}
    }
  }
  function sweepIdle(periodic=false) {
    if(!primary||draining)return Promise.resolve()
    if(periodic&&cleanup)return cleanup
    const pending=(cleanup||Promise.resolve()).then(()=>reclaim(periodic)).catch(error=>{
      if(probe?.signal.aborted)return
      globalError=error.message
      state={...state,error:globalError,pending:failures.size+1}
    }).finally(()=>{
      probe=retiring=null
      if(cleanup===pending)cleanup=null
    })
    return cleanup=pending
  }
  async function finish() {
    setDraining(true);watcher?.close();clearInterval(sweep)
    if(dead)return
    // The writer serializes the last sync behind any in-flight file operation.
    // A lease probe has no writes and must not delay shutdown.
    await checkpoint(true)
    if(state.error)console.warn('对话库待下次启动重试',state.error)
    await request('close').catch(error=>console.warn('关闭对话库失败',error.message))
  }
  function ensureRemovable(id) {
    ensureReady()
    if(failures.has(id))throw Error(failures.get(id))
    if(globalError)throw Error(globalError)
    if(closing||active||nativeClients||pins.has(id))throw Error('此对话仍被占用或未归档，请稍后重试')
  }
  return {
    ready,checkpoint,schedule,primary,checkout,sweepIdle,setDraining,
    async prepareHistory(id) {
      await ready;ensureReady()
      return request('prepareHistory',{id})
    },
    async optimize(isBusy=()=>false) {
      if(optimizing)throw Error('正在优化对话数据库，请稍候')
      function ensureIdle() {
        if(closing||nativeClients||removing.size||restoring.size||isBusy())throw Error('请等待任务结束并退出原生会话后再优化对话数据库')
      }
      optimizing=true
      try {
        ensureIdle()
        await cleanup
        await checkpoint(true)
        ensureIdle()
        if(state.mode!=='sqlite'||state.pending||state.error||globalError||active)throw Error('对话数据库未同步完成，无法优化。'+(state.error||globalError||'请稍后重试'))
        const {result,stats}=await request('optimize')
        state={...state,...stats}
        if(!closing)broadcast({type:'conversationStorage'})
        return result
      } finally {optimizing=false}
    },
    async saveContext(sid,snapshot) {
      if(closing||removing.has(sid))return false
      // A new journal can send its first request before the scheduled checkpoint.
      if(!records.values().some(r=>r.row.id===sid)) {
        await checkpoint()
        if(closing||removing.has(sid))return false
      }
      return request('saveContext',{id:sid,snapshot})
    },
    async readContext(sid,query) {
      if(closing||removing.has(sid))return null
      return request('readContext',{id:sid,query})
    },
    async createFork(fork) {
      await ready
      ensureReady()
      if(!primary||closing||removing.has(fork.sid))throw Error('原对话正在关闭或删除')
      const {record,stamp}=await request('createFork',{fork})
      records.set(record.row.file,{...record,stamp,queries:new Map()})
      schedule(false,300)
      return record.row
    },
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
        if(active)await active
        ensureRemovable(id)
        const record=[...records.values()].find(r=>r.row.id===id)
        if(!record&&fresh&&!file)return false
        if(!record||path.relative(record.row.cwd,cwd)||(file&&path.relative(record.row.file,file)))throw Error('对话位置已变化，请刷新后重试')
        if(fs.existsSync(record.row.file))throw Error('此对话仍被占用或未归档，请稍后重试')
        const {held,unknown}=await require('./conversation-primary.cjs').leases(ompPath,[id])
        if(active)await active
        ensureRemovable(id)
        if(held.size||unknown.size)throw Error('无法确认会话空闲，请稍后重试')
        await request('removeArchived',{id,expected:{file:record.row.file,stamp:record.stamp}})
        records.delete(record.row.file)
        await checkpoint(true)
        return true
      } finally { removing.delete(id) }
    },
    pin(id){if(primary)pins.add(id)},
    unpin,
    async nativeStart(ids) {
      nativeClients++
      try {
        await ready;ensureReady()
        const selected=ids??[...records.values()].map(r=>r.row.id)
        for(const id of selected)if(!pins.has(id))await checkout(id)
      } catch(e) {nativeClients--;throw e}
    },
    async nativeEnd(){nativeClients--;await checkpoint(true)},
    catalog(){ensureReady();return [...records.values()]},
    status:()=>({...state,primary,nativeClients,pending:state.pending||Number(!!active)}),
    record(file,stat) {const r=records.get(file);return r?.stamp===stamp(stat)?r:undefined},
    current(record) {return records.get(record.row.file)===record},
    async searchIndex({action='status'}={}) {
      if(!['status','build','rebuild'].includes(action))throw Error('未知的正文索引操作')
      await ready
      if(!closing&&action==='build')await checkpoint(true)
      const base={source:'omp',enabled:true}
      try {
        if(closing||state.mode!=='sqlite')throw Error(state.error||'对话数据库不可用')
        const {total,missing,orphan,...stats}=await request('searchIndex',{query:action})
        let incomplete=failures.size
        for(const id of missing)if(!failures.has(id))incomplete++
        const done=Math.max(0,total-incomplete)
        const error=state.error||globalError||(orphan?'正文索引存在孤立记录，请重建':'')
        return {...base,...stats,total,done,failed:state.pending,phase:error||done<total?'partial':'ready',...(error&&{error})}
      } catch(e) {
        return {...base,phase:'error',total:state.chats??records.size,done:0,failed:state.pending||1,
          messages:0,bytes:0,updated:Date.now(),error:e.message}
      }
    },
    async searchContext({id,eid,text}) {
      await ready
      if(closing||state.mode!=='sqlite'||failures.has(id))return []
      return request('searchContext',{query:{id,eid,text}})
    },
    async searchBody({text,id,fromByte,toByte,finalOnly,near}) {
      if(closing||state.mode!=='sqlite'||failures.has(id))return id===undefined
        ? {ready:false,groups:[]} : {ready:false,hits:[],indexedBytes:0,lastEid:null}
      return {ready:true,...await request('searchBody',{query:{text,id,fromByte,toByte,finalOnly,near}})}
    },
    async matches(text) {
      if(active||closing||state.mode!=='sqlite'||text.length>512)return []
      return request('search',{text}).catch(()=>[])
    },
    observe(event) {
      if(primary && event.type==='nativeMode' && !event.mode && event.sid){unpin(event.sid);schedule(true,0)}
      if(event.type==='worker'&&(event.closed||!event.busy)||event.type==='rpc'&&event.frame?.type==='session_settled')schedule(true,0)
    },
    close(){return closing ||= finish()}
  }
}
