'use strict'
// A disposable, versioned projection of validated v3 events. Only the storage
// worker writes it. Deleting a chat cascades through files to these previews.
const {Worker,workerData,parentPort}=require('node:worker_threads')
const {availableParallelism}=require('node:os')
const {setImmediate:yieldToLoop}=require('node:timers/promises')
const {createHash}=require('node:crypto')
const {zstdCompressSync:pack,zstdDecompressSync:unpack}=require('node:zlib')
const version=1
const hash=data=>createHash('sha256').update(data).digest('hex')
const schema=`CREATE TABLE IF NOT EXISTS history_heads(
  file INTEGER PRIMARY KEY REFERENCES files ON DELETE CASCADE, version INTEGER NOT NULL,
  digest TEXT NOT NULL, pages INTEGER NOT NULL, leaf TEXT) STRICT;
CREATE TABLE IF NOT EXISTS history_pages(
  file INTEGER REFERENCES files ON DELETE CASCADE, page INTEGER, fingerprint TEXT NOT NULL,
  offset INTEGER NOT NULL, checksum TEXT NOT NULL, data BLOB NOT NULL,
  PRIMARY KEY(file,page)) WITHOUT ROWID, STRICT;`

// Content signatures ignore absolute positions: editing the title slot moves
// the entire journal without changing the projections of old turns.
function groups(store,file) {
  const pages=[]
  let group
  for(const event of store._sql.iterate`SELECT start,len,digest FROM events WHERE file=${file} ORDER BY row`) {
    if(!group || group.events.length>=512 || event.start+event.len-group.offset>8*1024*1024) {
      group={page:pages.length,offset:event.start,events:[]}
      pages.push(group)
    }
    event.start-=group.offset
    group.events.push(event)
    group.length=event.start+event.len
  }
  for(const page of pages)page.fingerprint=hash(JSON.stringify(page.events))
  return pages
}
function buildPage(read,file,{offset,length,events}) {
  const {projectEntry}=require('./history-pages.cjs')
  const bytes=read(file,offset,length), intents={}
  const nodes=events.map(({start,len,digest})=>{
    const raw=bytes.subarray(start,start+len)
    if(hash(raw)!==digest)throw Error('历史事件校验失败')
    const entry=JSON.parse(raw.toString('utf8'))
    return [entry.id,projectEntry(entry,start,len,Buffer.from(digest,'hex').toString('base64'),intents)]
  })
  const data=pack(Buffer.from(JSON.stringify({nodes,intents})))
  return {data,checksum:hash(data)}
}
if(parentPort && workerData?.projectHistory) {
  const {DatabaseSync}=require('node:sqlite')
  const db=new DatabaseSync(workerData.database,{readOnly:true})
  try {
    const read=require('./conversation-store.cjs').rangeReader(db)
    const result=workerData.pages.map(page=>buildPage(read,workerData.file,page))
    parentPort.postMessage(result)
  } finally {db.close()}
}
function buildBatch(database,file,pages) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{projectHistory:true,database,file,pages}})
    worker.once('message',resolve)
    worker.once('error',reject)
    worker.once('exit',()=>reject(Error('历史索引线程提前退出')))
  })
}
async function prepare(store,sid) {
  const sql=store._sql
  const file=sql.get`SELECT id,size,digest FROM files WHERE chat=${sid} AND sid=${sid}`
  if(!file)return false
  store._db.exec(schema)
  const previous=sql.get`SELECT version,digest FROM history_heads WHERE file=${file.id}`
  if(previous?.version===version && previous.digest===file.digest)return true
  const old=previous?.version===version ? sql.all`SELECT page,fingerprint,offset FROM history_pages WHERE file=${file.id} ORDER BY page` : []
  const pages=groups(store,file.id)
  const changed=pages.filter(p=>old[p.page]?.fingerprint!==p.fingerprint)
  const bytes=changed.reduce((n,p)=>n+p.length,0)
  const n=Math.min(24,availableParallelism(),changed.length,Math.ceil(bytes/(8*1024*1024)))
  if(n>1) {
    const batches=Array.from({length:n},()=>[])
    changed.sort((a,b)=>b.length-a.length).forEach((p,i)=>batches[i%n].push(p))
    const database=store._db.location()
    await Promise.all(batches.map(async batch=>{
      const results=await buildBatch(database,file.id,batch)
      batch.forEach((page,i)=>page.result=results[i])
    }))
  }else for(const p of changed)p.result=buildPage(store._range.bind(store),file.id,p)
  return store._transaction(()=>{
    if(sql.get`SELECT digest FROM files WHERE id=${file.id}`?.digest!==file.digest)return false
    const leaf=sql.get`SELECT eid FROM events WHERE file=${file.id} AND active=1 ORDER BY row DESC LIMIT 1`?.eid??null
    sql.run`DELETE FROM history_pages WHERE file=${file.id} AND page>=${pages.length}`
    for(const p of pages) {
      if(p.result)sql.run`INSERT OR REPLACE INTO history_pages VALUES(${file.id},${p.page},${p.fingerprint},${p.offset},${p.result.checksum},${p.result.data})`
      else if(old[p.page].offset!==p.offset)sql.run`UPDATE history_pages SET offset=${p.offset} WHERE file=${file.id} AND page=${p.page}`
    }
    sql.run`INSERT OR REPLACE INTO history_heads VALUES(${file.id},${version},${file.digest},${pages.length},${leaf})`
    return true
  })
}
async function load(db,{id,sid,digest,size},requested) {
  if(requested!==sid)throw Error('会话标识不匹配')
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_heads'").get())return
  const head=db.prepare('SELECT leaf,pages FROM history_heads WHERE file=? AND version=? AND digest=?').get(id,version,digest)
  if(!head)return
  const nodes=new Map(),intents={}
  let since,count=0,start=performance.now()
  for(const page of db.prepare('SELECT page,offset,checksum,data FROM history_pages WHERE file=? ORDER BY page').iterate(id)) {
    // The read transaction pins one revision across yields on the desktop.
    if(performance.now()-start>=8) {
      await yieldToLoop()
      start=performance.now()
    }
    if(page.page!==count++ || hash(page.data)!==page.checksum)return
    const group=JSON.parse(unpack(page.data).toString('utf8'))
    for(const [eid,node] of group.nodes) {
      if(node.record)node.record.start+=page.offset
      nodes.set(eid,node)
      since=eid
    }
    Object.assign(intents,group.intents)
  }
  if(count!==head.pages)return
  return {nodes,intents,since,leaf:head.leaf,digest,size}
}
module.exports={prepare,load}
