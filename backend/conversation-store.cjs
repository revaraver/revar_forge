'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {DatabaseSync} = require('node:sqlite')
const {randomUUID} = require('node:crypto')
const {zstdCompressSync:pack,zstdDecompressSync:unpack} = require('node:zlib')
const {hash,uuid} = require('./conversation-bundle.cjs')
const BLOCK = 256 * 1024
const schema = `
CREATE TABLE chats(id TEXT PRIMARY KEY, project TEXT, title TEXT NOT NULL, cwd TEXT NOT NULL,
  revision TEXT NOT NULL, updated INTEGER NOT NULL, raw_bytes INTEGER NOT NULL) STRICT;
CREATE INDEX by_project ON chats(project,updated DESC,id);
CREATE INDEX by_recent ON chats(updated DESC,id);
CREATE TABLE files(id INTEGER PRIMARY KEY, chat TEXT NOT NULL REFERENCES chats ON DELETE CASCADE,
  name TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL, sid TEXT, parent TEXT,
  UNIQUE(chat,name), UNIQUE(chat,sid)) STRICT;
CREATE TABLE blocks(hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, data BLOB NOT NULL) STRICT;
CREATE TABLE parts(file INTEGER REFERENCES files ON DELETE CASCADE, pos INTEGER, hash TEXT NOT NULL REFERENCES blocks,
  PRIMARY KEY(file,pos)) WITHOUT ROWID, STRICT;
CREATE INDEX by_hash ON parts(hash);
CREATE TABLE events(row INTEGER PRIMARY KEY, file INTEGER NOT NULL REFERENCES files ON DELETE CASCADE,
  eid TEXT NOT NULL, parent TEXT, role TEXT, active INTEGER NOT NULL, start INTEGER NOT NULL, len INTEGER NOT NULL,
  digest TEXT NOT NULL, body BLOB, UNIQUE(file,eid)) STRICT;
CREATE INDEX event_page ON events(file,active,row);
CREATE VIRTUAL TABLE search USING fts5(text,content='',contentless_delete=1,tokenize='trigram');
INSERT INTO search(search,rank) VALUES('secure-delete',1);
CREATE TRIGGER drop_text AFTER DELETE ON events WHEN old.body IS NOT NULL BEGIN
  DELETE FROM search WHERE rowid=old.row;
END;
CREATE TABLE checkouts(id TEXT PRIMARY KEY, ticket TEXT UNIQUE NOT NULL, project TEXT, revision TEXT) STRICT;
PRAGMA user_version=1;`
function bounded(n) {
  if (!Number.isSafeInteger(n) || n<1 || n>500) throw Error('页大小应为 1 至 500')
  return n
}
function projectKey(value) { return value===null ? null : uuid(value) }
const check = (ok,reason) => { if (!ok) throw Error(reason) }
// OMP turn-recovery rewrites a failed assistant entry after a later attempt.
function validRetryRecovery(value) {
  if(value?.kind!=='auto-retry'||!Number.isSafeInteger(value.attempt)||value.attempt<1||
     !['plain','wait','model','credential'].includes(value.recovery)||typeof value.note!=='string')return false
  const keys=['kind','status','attempt','recovery','note']
  if(value.status==='recovered') {
    keys.push('recoveredAt','supersededBy')
    if(typeof value.recoveredAt!=='string')return false
    const time=Date.parse(value.recoveredAt)
    if(!Number.isFinite(time)||new Date(time).toISOString()!==value.recoveredAt)return false
    const next=value.supersededBy
    if(next!==undefined && (!Number.isSafeInteger(next?.timestamp)||typeof next.provider!=='string'||
      typeof next.model!=='string'||(next.responseId!==undefined&&typeof next.responseId!=='string')||
      !Object.keys(next).every(k=>['timestamp','provider','model','responseId'].includes(k))))return false
  } else if(value.status!=='superseded')return false
  return Object.keys(value).every(k=>keys.includes(k))
}
// Compare against the actual old bytes, never two normalized records. A title
// rewrite may also add errorId=0, independently or in the same checkpoint.
function addsAssistantMetadata(raw,previousDigest) {
  const entry=JSON.parse(raw.toString('utf8')),message=entry.message
  if(entry.type!=='message'||message?.role!=='assistant'||!raw.equals(Buffer.from(JSON.stringify(entry))))return false
  const matches=prior=>hash(JSON.stringify({...entry,message:prior}))===previousDigest
  const {errorId,...withoutDefault}=message
  if(errorId===0 && matches(withoutDefault))return true
  const {retryRecovery,...withoutRetry}=message
  if(message.stopReason!=='error'||!validRetryRecovery(retryRecovery))return false
  if(matches(withoutRetry))return true
  delete withoutRetry.errorId
  return errorId===0 && matches(withoutRetry)
}
// Keep statements owned by DatabaseSync so close() also releases Windows WAL handles.
function statements(db) {
  const cache = new Map()
  const tag = method => (strings,...args) => {
    const sql=strings.join('?')
    if (!cache.has(sql)) cache.set(sql,db.prepare(sql))
    return cache.get(sql)[method](...args)
  }
  return {get:tag('get'),run:tag('run'),all:tag('all'),iterate:tag('iterate')}
}
function storageStats(sql) {
  const {page_size}=sql.get`PRAGMA page_size`
  return {...sql.get`SELECT count(*) chats, coalesce(sum(raw_bytes),0) rawBytes FROM chats`,
    ...sql.get`SELECT count(*) blocks,coalesce(sum(length(data)),0) compressedBytes FROM blocks`,
    ...sql.get`SELECT count(*) files,count(sid) journals FROM files`,
    ...sql.get`SELECT count(*) events FROM events`,
    databaseBytes:sql.get`PRAGMA page_count`.page_count*page_size,
    reusableBytes:sql.get`PRAGMA freelist_count`.freelist_count*page_size}
}
class ConversationStore {
  constructor(file) {
    if (fs.existsSync(file)) check(fs.lstatSync(file).isFile() && fs.statSync(file).nlink===1,'非法数据库文件')
    const db=this._db=new DatabaseSync(file,{timeout:3000})
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY')
      this._sql=statements(db)
      let needsSidMigration=false
      this._transaction(()=>{
        const v=this._sql.get`PRAGMA user_version`.user_version
        if (!v) db.exec(schema)
        else {
          check(v===1,'对话库版本不匹配')
          const filesSql=this._sql.get`SELECT sql FROM sqlite_master WHERE type='table' AND name='files'`?.sql||''
          if (/\bsid\s+TEXT\s+UNIQUE\b/i.test(filesSql)) needsSidMigration=true
        }
      })
      if (needsSidMigration) {
        // OMP copies subagent task sidecars (<stem>/<Agent>.jsonl) verbatim when forking
        // a conversation, preserving the subagent's journal UUID across parent and fork.
        // Scope sid uniqueness to (chat, sid) without cascading deletes on parts/events.
        db.exec('PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON')
        try {
          this._transaction(()=>{
            db.exec(`CREATE TABLE files_migrated(id INTEGER PRIMARY KEY, chat TEXT NOT NULL REFERENCES chats ON DELETE CASCADE,
              name TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL, sid TEXT, parent TEXT,
              UNIQUE(chat,name), UNIQUE(chat,sid)) STRICT;
              INSERT INTO files_migrated(id,chat,name,size,digest,sid,parent) SELECT id,chat,name,size,digest,sid,parent FROM files;
              DROP TABLE files;
              ALTER TABLE files_migrated RENAME TO files;`)
          })
        } finally {
          db.exec('PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON')
        }
        check(!this._sql.get`PRAGMA foreign_key_check`,'数据库外键迁移校验失败')
        this._sql=statements(db)
      }
    } catch(e) { db.close(); throw e }
  }
  close() { this._db.close() }
  _transaction(fn) {
    this._db.exec('BEGIN IMMEDIATE')
    try { const value=fn(); this._db.exec('COMMIT'); return value }
    catch(e) { if (this._db.isTransaction) this._db.exec('ROLLBACK'); throw e }
  }
  _idle(id) { check(!this._sql.get`SELECT id FROM checkouts WHERE id=${id}`,'会话使用中或有未恢复的工作副本') }
  journals(id) {
    return this._sql.all`SELECT sid,parent,name,size,digest FROM files WHERE chat=${uuid(id)} AND sid IS NOT NULL ORDER BY name`
  }
  get(id) { return this._sql.get`SELECT * FROM chats WHERE id=${uuid(id)}` }
  list({project,limit=50,cursor}={}) {
    const t=cursor?.updated??Number.MAX_SAFE_INTEGER, key=cursor?.id??''
    if (project===undefined) return this._sql.all`SELECT * FROM chats WHERE updated<${t} OR (updated=${t} AND id>${key}) ORDER BY updated DESC,id LIMIT ${bounded(limit)}`
    return this._sql.all`SELECT * FROM chats WHERE project IS ${projectKey(project)} AND (updated<${t} OR (updated=${t} AND id>${key})) ORDER BY updated DESC,id LIMIT ${bounded(limit)}`
  }
  move(id,project,revision) {
    id=uuid(id)
    return this._transaction(()=>{
      this._idle(id)
      check(this._sql.run`UPDATE chats SET project=${projectKey(project)},revision=${randomUUID()} WHERE id=${id} AND revision=${revision}`.changes,'归属已变化')
      return this.get(id)
    })
  }
  *_files(id) {
    const files=this._sql.all`SELECT * FROM files WHERE chat=${id}`
    check(files.some(f=>f.sid===id),'缺少主日志')
    for (const file of files) {
      const bytes=this._range(file.id,0,file.size)
      check(hash(bytes)===file.digest,'文件校验失败')
      yield {name:file.name,bytes}
    }
  }
  _range(file,start,len) {
    const end=start+len, first=Math.floor(start/BLOCK)*BLOCK
    const out=Buffer.alloc(len)
    let written=0
    for (const part of this._sql.iterate`SELECT p.pos,b.* FROM parts p JOIN blocks b ON p.hash=b.hash WHERE p.file=${file} AND p.pos>=${first} AND p.pos<${end} ORDER BY p.pos`) {
      const raw=unpack(part.data,{maxOutputLength:BLOCK})
      check(raw.length===part.bytes && hash(raw)===part.hash,'数据块校验失败')
      const a=Math.max(0,start-part.pos), b=Math.min(raw.length,end-part.pos)
      check(part.pos+a===start+written && a<b,'数据块范围错误')
      written+=raw.copy(out,written,a,b)
    }
    check(written===len,'数据块不完整')
    return out
  }
  _saveFile(chat,{name,bytes,journal}) {
    const sql=this._sql
    const sid=journal ? uuid(journal.id) : null
    const digest=hash(bytes)
    const old=sql.get`SELECT id,sid,digest FROM files WHERE chat=${chat} AND name=${name}`
    if (old?.digest===digest) return
    if (old) check(old.sid===sid,'会话身份已变化')
    if (!old && sid) {
      if (sid===chat ? sql.get`SELECT 1 FROM files WHERE sid=${sid} AND chat!=${chat}` : sql.get`SELECT 1 FROM chats WHERE id=${sid}`) {
        throw Error('UNIQUE constraint failed: files.sid')
      }
    }
    const file=old?.id ?? sql.run`INSERT INTO files(chat,name,size,digest,sid,parent) VALUES(${chat},${name},${bytes.length},${digest},${sid},${journal?.parentId??null})`.lastInsertRowid
    if (old) {
      sql.run`UPDATE files SET size=${bytes.length},digest=${digest},parent=${journal?.parentId??null} WHERE id=${file}`
      sql.run`DELETE FROM parts WHERE file=${file} AND pos>=${bytes.length}`
    }
    for (let pos=0;pos<bytes.length;pos+=BLOCK) {
      const raw=bytes.subarray(pos,pos+BLOCK), digest=hash(raw)
      if (old && sql.get`SELECT hash FROM parts WHERE file=${file} AND pos=${pos}`?.hash===digest) continue
      if (!sql.get`SELECT 1 FROM blocks WHERE hash=${digest}`) sql.run`INSERT INTO blocks VALUES(${digest},${raw.length},${pack(raw)})`
      sql.run`INSERT INTO parts VALUES(${file},${pos},${digest}) ON CONFLICT(file,pos) DO UPDATE SET hash=excluded.hash`
    }
    if (!journal) return
    // A valid JSONL prefix can still be a torn/truncated working copy. Preserve the
    // previous commit unless every old event is still present, in order, unchanged.
    const previous=old ? sql.all`SELECT row,eid,active,start,digest FROM events WHERE file=${file} ORDER BY row` : []
    check(previous.length<=journal.events.length,'历史事件缺失')
    for (const [i,ev] of journal.events.entries()) {
      const fingerprint=hash(bytes.subarray(ev.offset,ev.offset+ev.length))
      const prior=previous[i]
      if (prior) {
        if(prior.eid!==ev.id || prior.digest!==fingerprint) {
          const allowed=prior.eid===ev.id && ev.role==='assistant' &&
            addsAssistantMetadata(bytes.subarray(ev.offset,ev.offset+ev.length),prior.digest)
          if(!allowed)throw Error(`历史事件被替换 · ${path.basename(name)} · 第 ${i+1} 条`)
          sql.run`UPDATE events SET len=${ev.length},digest=${fingerprint} WHERE row=${prior.row}`
        }
        if (prior.active!==+ev.active || prior.start!==ev.offset) sql.run`UPDATE events SET active=${+ev.active},start=${ev.offset} WHERE row=${prior.row}`
        continue
      }
      const text=ev.text.replaceAll('\0',' ').toLowerCase()
      const body=text?pack(Buffer.from(ev.text)):null
      const n=sql.run`INSERT INTO events(file,eid,parent,role,active,start,len,digest,body) VALUES(${file},${ev.id},${ev.parentId},${ev.role},${+ev.active},${ev.offset},${ev.length},${fingerprint},${body})`.lastInsertRowid
      if (text) sql.run`INSERT INTO search(rowid,text) VALUES(${n},${text})`
    }
  }
  _collect() { this._sql.run`DELETE FROM blocks WHERE NOT EXISTS(SELECT 1 FROM parts WHERE parts.hash=blocks.hash)` }
  page(id,{sid=id,before=Number.MAX_SAFE_INTEGER,limit=50,allBranches=false}={}) {
    const rows=this._sql.all`SELECT e.row,e.eid,e.parent,e.role,e.active,e.body FROM events e JOIN files f ON f.id=e.file WHERE f.chat=${uuid(id)} AND f.sid=${uuid(sid)} AND e.row<${before} AND (e.active OR ${+allBranches}) AND e.body IS NOT NULL ORDER BY e.row DESC LIMIT ${bounded(limit)}`
    return rows.reverse().map(({body,...row})=>({...row,text:unpack(body).toString()}))
  }
  // Exact raw entries are for restoration/diagnostics, not for rendering or indexing.
  rawEvent(id,eid,sid=id) {
    const entry=this._sql.get`SELECT e.file,e.start,e.len FROM events e JOIN files f ON f.id=e.file WHERE f.chat=${uuid(id)} AND f.sid=${uuid(sid)} AND e.eid=${eid}`
    return entry && this._range(entry.file,entry.start,entry.len)
  }
  search(query,{project,id,includeTasks=false,allBranches=false,limit=50,before=Number.MAX_SAFE_INTEGER}={}) {
    const q=query.trim().toLowerCase()
    check(q.length>0 && q.length<=512 && !q.includes('\0'),'无效的搜索词')
    const fts=[...q].length>=3
    const params=[before]
    const where=['e.row<?','e.body IS NOT NULL']
    if (fts) { where.push('e.row IN (SELECT rowid FROM search WHERE search MATCH ?)'); params.push('"'+q.replaceAll('"','""')+'"') }
    if (project!==undefined) { where.push('c.project IS ?'); params.push(projectKey(project)) }
    if (id!==undefined) { where.push('c.id=?'); params.push(uuid(id)) }
    if (!includeTasks) where.push('f.sid=c.id')
    if (!allBranches) where.push('e.active=1')
    const stmt=this._db.prepare(`SELECT c.id,c.title,f.sid,e.row,e.eid,e.role,e.body FROM events e JOIN files f ON e.file=f.id JOIN chats c ON c.id=f.chat WHERE ${where.join(' AND ')} ORDER BY e.row DESC`)
    const results=[]
    bounded(limit)
    for (const {body,...entry} of stmt.iterate(...params)) {
      const text=unpack(body).toString(), pos=text.toLowerCase().indexOf(q)
      if (pos>=0) results.push({...entry,snippet:text.slice(Math.max(0,pos-64),pos+q.length+64)})
      if (results.length===limit) break
    }
    return results
  }
  cleanupCandidates({olderThan,project,minBytes=0,limit=100}={}) {
    check(Number.isSafeInteger(olderThan) && olderThan>0 && Number.isSafeInteger(minBytes) && minBytes>=0,'需要有效的日期和大小条件')
    return this._sql.all`SELECT * FROM chats c WHERE updated<${olderThan} AND raw_bytes>=${minBytes}
      AND (${+(project===undefined)} OR project IS ${projectKey(project??null)})
      AND NOT EXISTS(SELECT 1 FROM checkouts w WHERE w.id=c.id) ORDER BY updated,id LIMIT ${bounded(limit)}`
  }
  previewDelete(ids) {
    check(Array.isArray(ids) && ids.length && ids.length<=500,'需要明确指定待删除会话')
    const rows=[...new Set(ids.map(uuid))].sort().map(id=>{
      this._idle(id)
      const chat=this.get(id)
      check(chat,'会话不存在')
      const counts=this._sql.get`SELECT count(*) files,count(sid)-1 tasks FROM files WHERE chat=${id}`
      return {...chat,...counts}
    })
    const keys=JSON.stringify(rows.map(r=>r.id))
    const {uniqueBlockBytes}=this._sql.get`WITH owned AS (SELECT id FROM files WHERE chat IN (SELECT value FROM json_each(${keys})))
      SELECT coalesce(sum(length(data)),0) uniqueBlockBytes FROM blocks b
      WHERE EXISTS(SELECT 1 FROM parts p WHERE p.hash=b.hash AND p.file IN owned)
      AND NOT EXISTS(SELECT 1 FROM parts p WHERE p.hash=b.hash AND p.file NOT IN owned)`
    return {rows,token:hash(JSON.stringify(rows)),uniqueBlockBytes,rawBytes:rows.reduce((n,r)=>n+r.raw_bytes,0)}
  }
  remove({rows,token}) {
    return this._transaction(()=>{
      const plan=this.previewDelete(rows.map(row=>row.id))
      check(token===plan.token,'预览已失效')
      for (const {id} of plan.rows) this._sql.run`DELETE FROM chats WHERE id=${id}`
      this._collect()
      return plan.rows.length
    })
  }
  stats() { return storageStats(this._sql) }
  pending() { return this._sql.all`SELECT * FROM checkouts` }
  compact() {
    check(!this.pending().length,'存在未归档工作副本')
    this._db.exec("INSERT INTO search(search) VALUES('optimize'); VACUUM")
    check(!this._sql.get`PRAGMA wal_checkpoint(TRUNCATE)`.busy,'仍有读取者，请稍后整理日志')
    return this.stats()
  }
  verify() {
    check(this._sql.get`PRAGMA integrity_check`.integrity_check==='ok' && !this._sql.get`PRAGMA foreign_key_check`,'数据库校验失败')
    this._db.exec("INSERT INTO search(search) VALUES('integrity-check')")
    const sql=this._sql
    check(!sql.get`SELECT 1 FROM events WHERE body IS NOT NULL AND row NOT IN (SELECT rowid FROM search) LIMIT 1`,'搜索索引缺失')
    check(!sql.get`SELECT 1 FROM search WHERE rowid NOT IN (SELECT row FROM events WHERE body IS NOT NULL) LIMIT 1`,'搜索索引存在孤立记录')
    for (const {id,raw_bytes} of sql.all`SELECT id,raw_bytes FROM chats`) {
      let size=0
      for (const entry of this._files(id)) size+=entry.bytes.length
      check(size===raw_bytes,'归档大小不匹配')
    }
    return this.stats()
  }
}
module.exports={ConversationStore,readStorageStats:db=>storageStats(statements(db))}
