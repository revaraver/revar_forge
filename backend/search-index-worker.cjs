'use strict'
// One writer per external source. Only derived data lives in this directory.
const fs = require('node:fs')
const path = require('node:path')
const { parentPort: port, workerData: options } = require('node:worker_threads')
const { setImmediate: yieldTurn } = require('node:timers/promises')
const { createReaders } = require('./search-readers.cjs')
const { SearchIndexStore } = require('./search-index-store.cjs')
const { source, dir } = options
const file = path.join(dir,source+'.sqlite')
let db, cancelled = false, stopping = false, queue = Promise.resolve()
let interrupted
let state = {source,phase:'idle',total:0,done:0,failed:0,messages:0,bytes:0,updated:0,enabled:false}
const publish = patch => {
  state = {...state,...patch}
  port.postMessage({state})
}
function checkFiles() {
  const folder = fs.lstatSync(dir,{throwIfNoEntry:false})
  if (!folder) return []
  if (!folder.isDirectory()) throw Error('搜索索引目录不能是链接或文件')
  return ['', '-wal', '-shm', '-journal'].map(suffix=>file+suffix).filter(name=>{
    const stat = fs.lstatSync(name,{throwIfNoEntry:false})
    if (!stat) return false
    if (!stat.isFile() || stat.nlink!==1) throw Error('搜索索引只能使用独立的普通文件')
    return true
  })
}
function open() {
  if (db) return db
  fs.mkdirSync(dir,{recursive:true})
  checkFiles()
  db = new SearchIndexStore(file)
  return db
}
function clear() {
  // An unexpected file at this path must pass the store's application ID check
  // before cleanup, even if listing the original installation failed at startup.
  if (!db && checkFiles().includes(file)) open()
  db?.close()
  db = null
  interrupted = undefined
  for (const name of checkFiles().reverse()) fs.unlinkSync(name)
  publish({phase:'idle',total:0,done:0,failed:0,messages:0,bytes:0,updated:0,enabled:false,error:'',segments:undefined})
}
async function build(action) {
  const readers = createReaders(options)
  let done = 0, failed = 0, error = '', partial = 0, lastReport = 0
  try {
    const rows = await readers.list(source)
    if (cancelled) { interrupted=new Set(); return publish({phase:'cancelled'}) }
    const store = open()
    const previous = new Map(store.catalog().map(row=>[row.id,row]))
    interrupted = new Set()
    const current = new Set(rows.map(row=>row.id))
    const removed = [...previous.keys()].filter(id=>!current.has(id))
    if (removed.length) store.remove(removed)
    const segments = source==='hermes' ? {total:readers.eligibleSegments,indexed:0,partial:0} : undefined
    publish({enabled:true,phase:'running',done,failed,total:rows.length,error,segments})
    for (const row of rows) {
      if (cancelled) break
      const old = previous.get(row.id)
      let incomplete=old?.partial
      if (action==='rebuild' || !old || old.stamp!==row.stamp || old.title!==row.title || old.updated!==row.updated || (old.partial && action==='build')) {
        try {
          const value = await readers.read(source,row.id)
          if (cancelled) break
          store.replace(row,value)
          incomplete=value.partial
          interrupted.add(row.id)
        } catch (e) {
          // Never show an older version of a removed, hidden or rewritten message.
          if (old) store.remove([row.id])
          failed++
          error ||= e.message
        }
        await yieldTurn()
      } else interrupted.add(row.id)
      if (interrupted.has(row.id)) {
        if (incomplete) partial++
        if (segments) {
          segments.indexed+=row.segments
          if (incomplete) segments.partial+=row.segments
        }
      }
      done++
      if (Date.now()-lastReport>=200) {
        lastReport=Date.now()
        publish({done,failed})
      }
    }
    if (!cancelled) interrupted=undefined
    if (partial) error = [error,`${partial} 个对话缺少部分可读正文`].filter(Boolean).join(' · ')
    const missing=segments && segments.indexed<segments.total
    publish({...store.stats(),phase:cancelled?'cancelled':failed || partial || missing?'partial':'ready',done,failed,error,segments})
  } finally { await readers.close?.() }
}
async function run({action,text,item,titles,near}) {
  if (action==='stop') { db?.close(); port.close(); return }
  if (action==='clear') return clear()
  if (action==='build' || action==='rebuild' || action==='sync') {
    try { await build(action) }
    catch (e) { publish({phase:'error',error:e.message,enabled:!!db || fs.existsSync(file)}) }
    return
  }
  if (action==='search') {
    const indexed = !!db && ['ready','partial','cancelled'].includes(state.phase)
    let rows
    if (titles) {
      if (indexed && !state.failed && !interrupted) rows = db.catalog()
      else if (source==='hermes' && state.phase!=='error') {
        // Listing titles alone must not fingerprint every unindexed message.
        rows = await require('./hermes-history.cjs').createHermesHistory(options.hermesHome).list()
      }
      else {
        const readers = createReaders(options)
        try { rows = await readers.list(source) } finally { await readers.close?.() }
      }
    }
    let groups = indexed ? db.search(text,near) : []
    if (interrupted) groups=groups.filter(hit=>interrupted.has(hit.id))
    return {groups,rows,incomplete:state.phase!=='ready'}
  }
  if (action==='context') {
    const readers = createReaders(options)
    try {
      const current = await readers.check(source,item.id)
      const old = db?.catalog().find(row=>row.id===item.id)
      if (!current || !old || current.stamp!==old.stamp || current.stamp!==item.stamp || current.title!==item.title) throw Error('历史已变化，请重新搜索')
      return db.context(item.id,item.index??null,text)
    } finally { await readers.close?.() }
  }
  throw Error('不支持的索引操作')
}
port.on('message',request=>{
  if (request.action==='cancel') { cancelled = true; return }
  if (request.action==='stop') { stopping = cancelled = true }
  if (['sync','build','rebuild'].includes(request.action) && !stopping) cancelled=false
  queue = queue.then(()=>run(request)).then(value=>{
    if (!stopping) port.postMessage({seq:request.seq,value})
  },error=>port.postMessage({seq:request.seq,error:error.message}))
})
