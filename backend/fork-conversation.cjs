'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {randomUUID}=require('node:crypto')
const {Worker,parentPort,workerData}=require('node:worker_threads')
const {captureJournal,hash,imageRefs,safeName}=require('./conversation-bundle.cjs')
const {inspectJournal}=require('./conversation-journal.cjs')
const {readMessageTime,messageTimes}=require('./message-clock.mjs')
const {relative}=require('./conversation-primary.cjs')
const {forkJournal}=require('./fork-journal.cjs')

// Read a fixed prefix. An active FOMP may append while we read, but must not
// replace the file or change the selected path underneath this operation.
function snapshot(file,leafId) {
  const before=fs.lstatSync(file)
  if(!before.isFile()||path.relative(file,fs.realpathSync.native(file)))throw Error('会话日志位置无效')
  const fd=fs.openSync(file,'r')
  try {
    const bytes=Buffer.allocUnsafe(before.size)
    for(let pos=0;pos<bytes.length;) {
      const n=fs.readSync(fd,bytes,pos,bytes.length-pos,pos)
      if(!n)throw Error('会话历史已变化，请刷新后重试')
      pos+=n
    }
    const after=fs.fstatSync(fd)
    if(after.ino!==before.ino||after.size<before.size||after.size===before.size&&after.mtimeMs!==before.mtimeMs)throw Error('会话历史已变化，请刷新后重试')
    if(bytes.at(-1)!==10) {
      const end=bytes.lastIndexOf(10)+1
      try { JSON.parse(bytes.toString('utf8',end)) }
      catch {
        // The worker cursor proves which complete records are required. A
        // partial later append cannot affect the path ending at that cursor.
        if(leafId && end>0)return bytes.subarray(0,end)
        throw Error('会话日志正在写入，请稍后再创建分支')
      }
    }
    return bytes
  } finally {fs.closeSync(fd)}
}
function archivedBytes(db,row) {
  const bytes=db._range(row.id,0,row.size)
  if(hash(bytes)!==row.digest)throw Error('分支来源校验失败')
  return bytes
}
function prepare(sessionDir,params,db) {
  const {file,id,sid,cwd}=params
  relative(sessionDir,file)
  const old='files/'+path.basename(file), stem=old.slice(0,-6)
  const saved=new Map()
  if(db)for(const row of db._sql.all`SELECT f.*,s.stamp,s.refs FROM files f JOIN file_state s ON s.file=f.id WHERE f.chat=${sid}`) {
    saved.set(row.name,{...row,refs:JSON.parse(row.refs)})
  }
  const active=fs.existsSync(file), main=saved.get(old)
  if(!active&&(!main||main.sid!==sid))throw Error('原对话位置已变化，请刷新后重试')
  const created=Date.now(),timestamp=new Date(created).toISOString()
  const source=active?snapshot(file,params.leafId):archivedBytes(db,main)
  const fork=db?{main,spans:[],live:active?source:null}:null
  const bytes=forkJournal(source,{...params,timestamp},fork)
  const name=timestamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl'
  const dest=path.join(path.dirname(file),name)
  const stamp=JSON.stringify([bytes.length,created,created])
  const journal=inspectJournal(bytes)
  if(journal.id!==id||journal.cwd!==cwd)throw Error('分支身份不符')
  // Fork sidecars follow the pinned OMP layout. Never share mutable files,
  // worker handles, change/restore permissions, or the source journal itself.
  saved.delete(old)
  let entries
  if(active) {
    entries=captureJournal(file,id,path.resolve(sessionDir,'../blobs'),saved,{bytes,journal,readLedger:snapshot})
  } else {
    const refs=imageRefs(bytes)
    entries=[{bytes,journal,refs}]
    const blobs=new Set(refs)
    for(const prior of saved.values())if(prior.name.startsWith(stem+'/')) {
      entries.push({name:prior.name,prior,stamp:prior.stamp})
      for(const ref of prior.refs)blobs.add(ref)
    }
    for(const digest of blobs) {
      const prior=saved.get('blobs/'+digest)
      if(!prior||prior.digest!==digest)throw Error('分支引用的图片缺失')
      entries.push({name:prior.name,prior,stamp:prior.stamp})
    }
  }
  Object.assign(entries[0],{name:'files/'+name,stamp})
  if(fork)entries[0].fork=fork
  for(let i=1;i<entries.length;i++) {
    const item=entries[i]
    if(item.name.startsWith(stem+'/'))item.name=safeName('files/'+name.slice(0,-6)+item.name.slice(stem.length))
    else if(!item.name.startsWith('blobs/'))throw Error('分支附件位置无效')
  }
  // A fork at a prompt excludes that prompt. Use the copied branch itself.
  const clock={lastPrompt:0,lastReply:0}
  for(let i=journal.events.length-1;i>=0;i--) {
    const event=journal.events[i]
    const prompt=event.role==='user' && !clock.lastPrompt
    const reply=event.role==='assistant' && event.text && !clock.lastReply
    if(!event.active || (!prompt && !reply))continue
    readMessageTime(clock,JSON.parse(bytes.subarray(event.offset,event.offset+event.length)))
    if(clock.lastPrompt && clock.lastReply)break
  }
  const row={id,cwd,file:dest,source:'omp',title:journal.title,parent:sid,created,updated:created,size:bytes.length,...messageTimes(clock)}
  return {record:{row,clock,turn:row.messageAt,size:bytes.length,changed:created},entries,stamp}
}

// Execute inside the single SQLite writer. Reuse immutable parts of existing
// attachments without expanding the original conversation into a worktree.
function createFork(db,{sessionDir},params) {
  const {id,sid,projectId:project}=params,sql=db._sql
  const {record,entries,stamp}=prepare(sessionDir,params,db)
  const {row}=record
  return db._transaction(()=>{
    db._idle(id)
    sql.run`INSERT INTO chats VALUES(${id},${project},${row.title},${row.cwd},${randomUUID()},${row.created},0)`
    for(const entry of entries) {
      const {name,prior}=entry
      if(prior)db._copyFile(id,name,prior)
      else db._saveFile(id,entry)
      sql.run`INSERT INTO file_state SELECT id,${entry.stamp},${JSON.stringify(prior?.refs??entry.refs)} FROM files WHERE chat=${id} AND name=${name}`
    }
    sql.run`UPDATE chats SET raw_bytes=(SELECT sum(size) FROM files WHERE chat=${id}) WHERE id=${id}`
    sql.run`INSERT INTO sources VALUES(${id},${row.file},${stamp},${JSON.stringify(record)})`
    const contexts=sql.all`SELECT c.row FROM compaction_contexts c JOIN events e ON e.eid=c.entry JOIN files f ON f.id=e.file WHERE c.sid=${sid} AND f.chat=${id} AND f.sid=${id}`
    for(const context of contexts) {
      const copy=sql.run`INSERT INTO compaction_contexts(sid,entry,kept,body) SELECT ${id},entry,kept,body FROM compaction_contexts WHERE row=${context.row}`.lastInsertRowid
      sql.run`INSERT INTO context_parts SELECT ${copy},field,pos,hash FROM context_parts WHERE context=${context.row}`
    }
    return {record,stamp}
  })
}

// The development host can also run with native JSONL storage and no daemon SQL worker.
if(parentPort&&workerData?.nativeFork) {
  const {record,entries}=prepare(workerData.sessionDir,workerData.nativeFork)
  const {file}=record.row, side=file.slice(0,-6),temp=side+'.tmp'
  fs.mkdirSync(side)
  try {
    for(let i=1;i<entries.length;i++) {
      const entry=entries[i]
      if(entry.name.startsWith('blobs/'))continue
      const dest=path.join(path.dirname(file),entry.name.slice(6))
      fs.mkdirSync(path.dirname(dest),{recursive:true})
      fs.writeFileSync(dest,entry.bytes,{flag:'wx',flush:true})
    }
    fs.writeFileSync(temp,entries[0].bytes,{flag:'wx',flush:true})
    fs.linkSync(temp,file)
  } catch(error) {fs.rmSync(side,{recursive:true,force:true});throw error}
  finally {fs.rmSync(temp,{force:true})}
  parentPort.postMessage(record.row)
}
function nativeFork(sessionDir,params) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{sessionDir,nativeFork:params}})
    worker.once('message',resolve)
    worker.once('error',reject)
    worker.once('exit',code=>{if(code)reject(Error('分支创建进程退出'))})
  })
}
module.exports={createFork,nativeFork}
