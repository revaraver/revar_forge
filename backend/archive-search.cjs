'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { Worker } = require('node:worker_threads')
const { hermesHome } = require('./archive-sources.cjs')
const { archiveRoot } = require('../plugins/conversation-memo/archive.cjs')

// A database's presence is the opt-in. A disabled source has no open handle,
// watcher or active job. Closing the app never requires waiting for a full build.
function archiveSource({source,dir,legacyAgent,broadcast}) {
  const home = hermesHome()
  const root = source==='agy' ? archiveRoot() : source==='hermes' ? home : legacyAgent && path.join(legacyAgent,'sessions')
  const pattern = source==='agy' ? /^(?:conversation_summaries\.db(?:-wal)?|conversations[\\/][^\\/]+\.db(?:-wal)?|annotations[\\/].+)$/i
    : source==='hermes' ? /^state\.db(?:-wal)?$/i : /\.jsonl$/i
  const file = path.join(dir,source+'.sqlite')
  let state = {source,phase:'idle',total:0,done:0,failed:0,messages:0,bytes:0,updated:0,enabled:fs.existsSync(file)}
  let worker, watcher, timer, dirty=false, closed=false, seq=0, job, finalState, lastChecked=0
  const pending = new Map()
  function publish(value) {
    state = {...state,...value}
    if (!closed) broadcast({type:'searchIndex',source,phase:state.phase})
  }
  function schedule() {
    dirty=true
    if (!timer && !job && !closed && state.phase!=='cancelled') timer=setTimeout(()=>{timer=null;start('sync')},2000).unref()
  }
  function watch() {
    if (watcher || !root || closed) return
    try {
      watcher=fs.watch(root,{recursive:source!=='hermes',persistent:false},(_,name)=>{
        if (!name || pattern.test(name)) schedule()
      })
      watcher.on('error',()=>{watcher?.close();watcher=null;dirty=true})
    } catch (e) {
      if (!['ENOENT','EACCES','EPERM','ENOSPC'].includes(e.code)) throw e
    }
  }
  function request(action,params={}) {
    if (closed) throw Error('来源已停用')
    if (!worker) {
      const current=worker=new Worker(require.resolve('./search-index-worker.cjs'),{workerData:{source,dir,legacyAgent,hermesHome:home}})
      const fail=error=>{
        if (worker!==current) return
        worker=null
        if (!job && !closed && state.enabled) publish({phase:'error',error:error.message})
        for (const task of pending.values()) task.reject(error)
        pending.clear()
      }
      current.on('error',fail)
      current.once('exit',()=>fail(Error('搜索索引工作线程已关闭')))
      current.on('message',message=>{
        if (current!==worker) return
        if (message.state) {
          if (message.state.phase==='running') publish(message.state)
          else finalState=message.state
          return
        }
        const task=pending.get(message.seq)
        pending.delete(message.seq)
        if (message.error) task?.reject(Error(message.error))
        else task?.resolve(message.value)
      })
    }
    const task=Promise.withResolvers()
    pending.set(++seq,task)
    worker.postMessage({seq,action,...params})
    return task.promise
  }
  function start(action) {
    if (job || closed) return job
    dirty=false
    clearTimeout(timer);timer=null
    if (action==='clear') { watcher?.close(); watcher=null }
    else watch()
    job=request(action).catch(e=>{finalState={phase:'error',error:e.message}}).finally(()=>{
      job=null
      lastChecked=Date.now()
      const result=finalState
      finalState=null
      publish(result)
      if (dirty && state.phase!=='cancelled' && state.enabled) schedule()
    })
    publish({phase:'running',done:0,failed:0,error:''})
    return job
  }
  if (state.enabled) start('sync')
  return {
    status:()=>state,
    operate(action) {
      if (action==='cancel') { worker?.postMessage({action:'cancel'}); return }
      if (job) throw Error('索引正在更新')
      start(action)
    },
    async search(text,titles,near=false) {
      if (!state.enabled && !titles || job) return {groups:[],incomplete:true}
      // Reconcile missed notifications on demand. Only changed conversations
      // are reread. A failed read must not resurrect cached hits.
      if (state.enabled && state.phase!=='cancelled' && (dirty || (!watcher && Date.now()-lastChecked>3000))) {
        start('sync')
        return {groups:[],incomplete:true}
      }
      if (closed || dirty) return {groups:[],incomplete:true}
      const data=await request('search',{text,titles,near})
      if (dirty || closed) return {groups:[],incomplete:true}
      return data
    },
    async context(item,text) {
      if (!state.enabled || job || dirty || state.phase==='error') throw Error('正文索引尚未就绪，请更新索引后重新搜索')
      const messages=await request('context',{item,text})
      if (closed || dirty || job) throw Error('历史已变化，请重新搜索')
      return messages
    },
    async close() {
      closed=true
      clearTimeout(timer); watcher?.close()
      if (!worker) return
      const stopped=new Promise(resolve=>worker.once('exit',resolve))
      worker.postMessage({action:'stop'})
      await stopped
    }
  }
}
module.exports={archiveSource}
