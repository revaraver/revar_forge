'use strict'
// Only the daemon's storage worker writes the database. The native engine keeps
// its own lease and journal. A SQL snapshot is published only for a stable file.
const fs=require('node:fs')
const path=require('node:path')
const {randomUUID}=require('node:crypto')
const {ConversationStore}=require('./conversation-store.cjs')
const {captureCheckpoint,stamp,uuid}=require('./conversation-bundle.cjs')
const {sample}=require('./history.cjs')
const {readMessageTime,messageTimes}=require('./message-clock.mjs')
const extra=`CREATE TABLE IF NOT EXISTS sources(
  id TEXT PRIMARY KEY REFERENCES chats ON DELETE CASCADE, file TEXT NOT NULL UNIQUE,
  stamp TEXT NOT NULL, row_json TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS file_state(
  file INTEGER PRIMARY KEY REFERENCES files ON DELETE CASCADE, stamp TEXT NOT NULL, refs TEXT NOT NULL) STRICT;`
function readDir(dir) {
  try { return fs.readdirSync(dir,{withFileTypes:true}) }
  catch(e) { if(e.code!=='ENOENT')throw e; return [] }
}
function journals(root) {
  const files=[]
  for(const d of readDir(root)) {
    if(!d.isDirectory())continue
    const dir=path.join(root,d.name)
    for(const item of readDir(dir))if(item.isFile()&&item.name.endsWith('.jsonl')) files.push(path.join(dir,item.name))
  }
  return files
}
function memberships(dataDir) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir,'scopes.json'),'utf8')).members||{} }
  catch(e) { if(e.code!=='ENOENT')throw e; return {} }
}
class NativeIndex extends ConversationStore {
  constructor(file) {
    super(file)
    try { this._db.exec(extra) } catch(e) { this.close();throw e }
  }
  sources() {
    return this._sql.all`SELECT s.*,c.project FROM sources s JOIN chats c USING(id)`
  }
  // Older snapshots have no message times. The active-event index already
  // resolves rewinds. Read just the candidate envelopes for visibility, image
  // prompts and stop reasons, without restoring journals or task sidecars.
  backfillClocks(sources,errors,failures) {
    const sql=this._sql
    const missing=sql.all`SELECT s.id,s.file AS path,f.id AS file FROM sources s JOIN files f ON f.chat=s.id AND f.sid=s.id
      WHERE json_extract(s.row_json,'$.row.messageAt') IS NULL OR json_extract(s.row_json,'$.row.lastPrompt') IS NULL`
    if(missing.length)this._transaction(()=>{
      for(const {id,path:journal,file} of missing) {
        const source=sources.get(journal),record=JSON.parse(source.row_json),clock={lastPrompt:0,lastReply:0}
        try {
          for(const event of sql.iterate`SELECT role,start,len FROM events WHERE file=${file} AND active=1
            AND (role='user' OR (role='assistant' AND body IS NOT NULL)) ORDER BY row DESC`) {
            if(event.role==='user'?clock.lastPrompt:clock.lastReply)continue
            readMessageTime(clock,JSON.parse(this._range(file,event.start,event.len)))
            if(clock.lastPrompt && clock.lastReply)break
          }
        } catch(error) {
          errors.push(`${path.basename(source.file)} · ${error.message}`)
          failures.set(id,error.message)
          continue
        }
        Object.assign(record.row,messageTimes(clock))
        record.clock=clock
        source.row_json=JSON.stringify(record)
        sql.run`UPDATE sources SET row_json=${source.row_json} WHERE id=${id}`
      }
    })
    this.clocksReady=!failures.size
  }
  // A v3 header is a complete zero-message OMP journal. Publish it through
  // the same block store as a checkpoint, without checking out a working file.
  async createEmpty({sessionDir,dataDir}, {id,cwd,title,created,restore}) {
    id=uuid(id)
    if(!path.isAbsolute(cwd)||!fs.statSync(cwd).isDirectory())throw Error('项目工作目录不可用')
    if(!Number.isSafeInteger(created)||created<=0)throw Error('对话创建时间无效')
    const timestamp=new Date(created).toISOString()
    const bucket=await require('./continue-history.cjs').sessionBucket(cwd)
    const main=timestamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl'
    const file=path.join(sessionDir,bucket,main)
    require('./conversation-primary.cjs').relative(sessionDir,file)
    const header={type:'session',version:3,id,cwd,timestamp}
    if(title)Object.assign(header,{title,titleSource:'user'})
    const bytes=Buffer.from(JSON.stringify(header)+'\n')
    const journal=require('./conversation-journal.cjs').inspectJournal(bytes)
    const size=bytes.length, current=JSON.stringify([size,created,created])
    const row={id,cwd,file,source:'omp',title:title||'新对话',created,updated:created,size,lastPrompt:0,messageAt:0}
    const record={row,turn:0,size,changed:created}
    const sql=this._sql
    return this._transaction(()=>{
      this._idle(id)
      if(this.get(id)||fs.existsSync(file))throw Error('对话已存在，请刷新后继续')
      if(restore && (fs.existsSync(path.join(dataDir,'conversation-deletions',id+'.json')) ||
          journals(sessionDir).some(f=>path.basename(f).toLowerCase().endsWith(id+'.jsonl'))))throw Error('旧对话仍有工作文件或待处理的删除记录，请刷新后继续')
      const project=memberships(dataDir)['sid:'+id]??null
      sql.run`INSERT INTO chats VALUES(${id},${project},${row.title},${cwd},${randomUUID()},${created},${size})`
      this._saveFile(id,{name:'files/'+main,bytes,journal})
      sql.run`INSERT INTO file_state SELECT id,${current},'[]' FROM files WHERE chat=${id} AND sid=${id}`
      sql.run`INSERT INTO sources VALUES(${id},${file},${current},${JSON.stringify(record)})`
      return {record,stamp:current,project}
    })
  }
  async commitFile(file,stat,members,blobDir,source) {
    const sql=this._sql, current=stamp(stat)
    const prior=source && JSON.parse(source.row_json)
    const record=source?.stamp===current ? prior : await sample(file,stat,undefined,prior)
    if(!record)throw Error('无法识别主日志')
    const {row}=record,id=uuid(row.id),project=members['sid:'+id]??null
    if(source && source.id!==id)throw Error('同一路径的会话 UUID 已改变')
    if(!source) {
      const other=sql.get`SELECT file FROM sources WHERE id=${id}`
      if(other && fs.existsSync(other.file))throw Error('发现重复 UUID，已保留两份原件')
    }
    const saved=sql.all`SELECT f.id,f.name,f.sid,f.size,f.digest,s.stamp,s.refs FROM files f LEFT JOIN file_state s ON s.file=f.id WHERE f.chat=${id}`
    const previous=new Map()
    for(const r of saved) {
      if(r.sid)r.hasEvent=eid=>!!sql.get`SELECT 1 FROM events WHERE file=${r.id} AND eid=${eid}`
      r.refs=JSON.parse(r.refs||'[]')
      previous.set(r.name,r)
    }
    const entries=await captureCheckpoint(file,id,blobDir,previous,stat)
    if(entries[0].journal && entries[0].journal.kind!=='session')throw Error('主日志类型错误')
    const latest=fs.lstatSync(file)
    if(!latest.isFile() || current!==stamp(latest))throw Error('抓取期间会话已更新')
    const changed=entries.filter(e=>e.stamp!==e.prior?.stamp)
    if(!changed.length && source?.stamp===current && project===source.project)return id
    const json=JSON.stringify({...record,queries:undefined})
    this._transaction(()=>{
      this._idle(id)
      sql.run`INSERT INTO chats VALUES(${id},${project},${row.title},${row.cwd},${randomUUID()},${Math.floor(row.updated)},0)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,cwd=excluded.cwd,project=excluded.project,revision=excluded.revision,updated=excluded.updated`
      for(const entry of changed) {
        if(entry.prior) {
          sql.run`UPDATE file_state SET stamp=${entry.stamp} WHERE file=${entry.prior.id}`
          continue
        }
        this._saveFile(id,entry)
        sql.run`INSERT OR REPLACE INTO file_state SELECT id,${entry.stamp},${JSON.stringify(entry.refs)} FROM files WHERE chat=${id} AND name=${entry.name}`
      }
      // OMP may retire a sidecar. Its last saved bytes remain recoverable until
      // explicit deletion, including during a partial move or an interrupted write.
      // Stamp-only refreshes cannot change the byte count or orphan blocks.
      if(changed.some(e=>!e.prior)) {
        sql.run`UPDATE chats SET raw_bytes=(SELECT sum(size) FROM files WHERE chat=${id}) WHERE id=${id}`
        // Appends retire at most one private tail block, collected in place.
        if(changed.some(e=>!e.prior && !e.append && previous.has(e.name)))this._collect()
      }
      sql.run`INSERT INTO sources VALUES(${id},${file},${current},${json}) ON CONFLICT(id) DO UPDATE SET file=excluded.file,stamp=excluded.stamp,row_json=excluded.row_json`
    })
    return id
  }
  reconcileDeletes(dataDir,sessionDir) {
    const queue=path.join(dataDir,'conversation-deletions')
    for(const item of readDir(queue)) {
      if(!item.isFile()||!/^[-a-f0-9]{36}\.json$/.test(item.name))continue
      const marker=path.join(queue,item.name),{id,file}=JSON.parse(fs.readFileSync(marker,'utf8'))
      const rel=path.relative(sessionDir,file)
      if(path.isAbsolute(rel)||rel.startsWith('..')||rel.split(path.sep).length!==2||uuid(id)+'.json'!==item.name)throw Error('无效的会话删除记录')
      if(fs.lstatSync(file,{throwIfNoEntry:false}))continue
      const source=this._sql.get`SELECT file FROM sources WHERE id=${id}`
      if(source && source.file===file) this.remove(this.previewDelete([id]))
      fs.unlinkSync(marker)
    }
  }
  async sync({dataDir,sessionDir,primary},full) {
    const members=memberships(dataDir),errors=[],failures=new Map()
    this.reconcileDeletes(dataDir,sessionDir)
    const byFile=new Map(this.sources().map(r=>[r.file,r]))
    if(!this.clocksReady)this.backfillClocks(byFile,errors,failures)
    const live=new Set(journals(sessionDir))
    for(const file of live) {
      try {
        const stat=fs.lstatSync(file),source=byFile.get(file)
        if(!stat.isFile())throw Error('主日志不是普通文件')
        if(!full && source && source.stamp===stamp(stat) && (members['sid:'+source.id]??null)===source.project)continue
        await this.commitFile(file,stat,members,path.resolve(sessionDir,'../blobs'),source)
      } catch(e) {
        errors.push(`${path.basename(file)} · ${e.message}`)
        const source=byFile.get(file)
        if(source)failures.set(source.id,e.message)
      }
    }
    if(primary)this._transaction(()=>{
      for(const {id,project} of byFile.values()) {
        const next=members['sid:'+id]??null
        if(project!==next)this._sql.run`UPDATE chats SET project=${next},revision=${randomUUID()} WHERE id=${id}`
      }
    })
    const sources=this.sources()
    if(!primary)for(const {file} of sources)if(!live.has(file))errors.push(`${path.basename(file)} · 原生日志缺失，数据库副本已保留`)
    return {sources,errors,failures}
  }
  matches(text) {
    return this.searchBody({text:text.trim()}).groups.map(group=>group.id)
  }
}
async function initialize(options) {
  const {file,sessionDir}=options
  if(fs.existsSync(file))return new NativeIndex(file)
  const stage=file+'.import-'+randomUUID()
  let temp
  try {
    temp=new NativeIndex(stage)
    const {sources,errors}=await temp.sync(options,true)
    if(errors.length)throw Error(errors[0])
    const stats=temp.verify()
    if(stats.chats!==sources.length || journals(sessionDir).length!==sources.length ||
      sources.some(r=>stamp(fs.lstatSync(r.file))!==r.stamp))throw Error('首次导入时会话正在变化，将重新核对')
    if(temp._sql.get`PRAGMA wal_checkpoint(TRUNCATE)`.busy)throw Error('迁移数据库仍被占用')
    temp.close();temp=null
    // Publish without replacing a database created by another startup.
    fs.linkSync(stage,file)
  } finally {
    temp?.close()
    for(const suffix of ['','-wal','-shm'])fs.rmSync(stage+suffix,{force:true,maxRetries:3})
  }
  return new NativeIndex(file)
}
module.exports={NativeIndex,initialize}
