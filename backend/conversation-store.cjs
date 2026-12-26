'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {DatabaseSync} = require('node:sqlite')
const {randomUUID} = require('node:crypto')
const {isDeepStrictEqual} = require('node:util')
const {zstdCompressSync:pack,zstdDecompressSync:unpack} = require('node:zlib')
const {hash,uuid} = require('./conversation-bundle.cjs')
const {bodySnippet,countHits,publicText} = require('./conversation-journal.cjs')
const {isFinalAssistant} = require('./history-body.cjs')
const {nearGroups} = require('./near-candidates.cjs')
const {contextSchema} = require('./compaction-context-store.cjs')
const BLOCK = 256 * 1024
const searchSchema = `
CREATE VIRTUAL TABLE search USING fts5(text,content='',contentless_delete=1,tokenize='trigram');
INSERT INTO search(search,rank) VALUES('secure-delete',1);
CREATE TRIGGER IF NOT EXISTS drop_text AFTER DELETE ON events WHEN old.body IS NOT NULL BEGIN
  DELETE FROM search WHERE rowid=old.row;
END;`
const indexText = text => text.replaceAll('\0',' ').toLowerCase()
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
  digest TEXT NOT NULL, body BLOB, timestamp INTEGER, UNIQUE(file,eid)) STRICT;
CREATE INDEX event_page ON events(file,active,row);
${searchSchema}
CREATE TABLE checkouts(id TEXT PRIMARY KEY, ticket TEXT UNIQUE NOT NULL, project TEXT, revision TEXT) STRICT;
PRAGMA user_version=1;`
function bounded(n) {
  if (!Number.isSafeInteger(n) || n<1 || n>500) throw Error('页大小应为 1 至 500')
  return n
}
function projectKey(value) { return value===null ? null : uuid(value) }
// FTS5 trigrams count Unicode code points, not UTF-16 units. Verify each
// candidate against the original text since the index also normalizes NUL.
function phrase(query) {
  return /^.../su.test(query) ? '"'+query.replaceAll('\0',' ').replaceAll('"','""')+'"' : null
}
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
const zeroUsage={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
  cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}
// OMP may fill defaults and record a retry together. Some fields may already
// exist, so try each nonempty subset against the exact previous event bytes.
function addsAssistantMetadata(raw,previousDigest) {
  const entry=JSON.parse(raw.toString('utf8')),message=entry.message
  if(entry.type!=='message'||message?.role!=='assistant'||!raw.equals(Buffer.from(JSON.stringify(entry))))return false
  const fields=[]
  if(message.errorId===0)fields.push('errorId')
  if(isDeepStrictEqual(message.usage,zeroUsage))fields.push('usage')
  if(message.stopReason==='error' && validRetryRecovery(message.retryRecovery))fields.push('retryRecovery')
  for(let mask=(1<<fields.length)-1;mask>0;mask--){
    const prior={...message}
    for(let i=0;i<fields.length;i++)if(mask & (1<<i))delete prior[fields[i]]
    if(hash(JSON.stringify({...entry,message:prior}))===previousDigest)return true
  }
  return false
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
function rangeReader(db) {
  return ConversationStore.prototype._range.bind({_sql:statements(db)})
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
          if(!this._sql.get`SELECT 1 FROM sqlite_master WHERE type='table' AND name='search'`)db.exec(searchSchema)
          // A nullable addition keeps old rows addressable by eid without
          // reading or decompressing the journal archive during startup.
          if(!this._sql.all`PRAGMA table_info(events)`.some(c=>c.name==='timestamp'))db.exec('ALTER TABLE events ADD COLUMN timestamp INTEGER')
          const filesSql=this._sql.get`SELECT sql FROM sqlite_master WHERE type='table' AND name='files'`?.sql||''
          if (/\bsid\s+TEXT\s+UNIQUE\b/i.test(filesSql)) needsSidMigration=true
        }
        // Nullable columns leave existing v1 blocks intact. A slice always points
        // directly to a physical block, never to a file or another conversation.
        if(!this._sql.all`PRAGMA table_info(parts)`.some(c=>c.name==='skip'))db.exec(`
          ALTER TABLE parts ADD COLUMN skip INTEGER;
          ALTER TABLE parts ADD COLUMN span INTEGER;
          ALTER TABLE parts ADD COLUMN piece TEXT;`)
        db.exec(contextSchema)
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
    const end=start+len
    const first=this._sql.get`SELECT max(pos) pos FROM parts WHERE file=${file} AND pos<=${start}`.pos??0
    const out=Buffer.alloc(len)
    let written=0
    let block,key
    for (const part of this._sql.iterate`SELECT p.pos,p.skip,p.span,p.piece,b.* FROM parts p JOIN blocks b ON p.hash=b.hash WHERE p.file=${file} AND p.pos>=${first} AND p.pos<${end} ORDER BY p.pos`) {
      if(key!==part.hash) {
        block=unpack(part.data,{maxOutputLength:BLOCK})
        check(block.length===part.bytes && hash(block)===part.hash,'数据块校验失败')
        key=part.hash
      }
      const raw=part.span===null?block:block.subarray(part.skip,part.skip+part.span)
      if(part.span!==null)check(Number.isInteger(part.skip) && part.skip>=0 && raw.length===part.span && hash(raw)===part.piece,'数据块切片校验失败')
      const a=Math.max(0,start-part.pos), b=Math.min(raw.length,end-part.pos)
      check(part.pos+a===start+written && a<b,'数据块范围错误')
      written+=raw.copy(out,written,a,b)
    }
    check(written===len,'数据块不完整')
    return out
  }
  _copyFile(chat,name,prior) {
    const sql=this._sql
    const file=sql.run`INSERT INTO files(chat,name,size,digest,sid,parent) VALUES(${chat},${name},${prior.size},${prior.digest},${prior.sid},${prior.parent})`.lastInsertRowid
    sql.run`INSERT INTO parts(file,pos,hash,skip,span,piece) SELECT ${file},pos,hash,skip,span,piece FROM parts WHERE file=${prior.id}`
    if(!prior.sid)return
    // Keep independent search rows without decoding and re-indexing the raw task log.
    sql.run`INSERT INTO events(file,eid,parent,role,active,start,len,digest,body,timestamp)
      SELECT ${file},eid,parent,role,active,start,len,digest,body,timestamp FROM events WHERE file=${prior.id} ORDER BY row`
    for(const {row,body} of sql.iterate`SELECT row,body FROM events WHERE file=${file} AND body IS NOT NULL`) {
      const text=indexText(unpack(body).toString())
      sql.run`INSERT INTO search(rowid,text) VALUES(${row},${text})`
    }
    this._indexChanged=true
  }
  _writeBlocks(file,bytes,pos) {
    const sql=this._sql
    for(let i=0;i<bytes.length;i+=BLOCK) {
      const raw=bytes.subarray(i,i+BLOCK), digest=hash(raw)
      if (!sql.get`SELECT 1 FROM blocks WHERE hash=${digest}`) sql.run`INSERT INTO blocks VALUES(${digest},${raw.length},${pack(raw)})`
      sql.run`INSERT INTO parts(file,pos,hash) VALUES(${file},${pos+i},${digest})`
    }
  }
  _saveParts(file,bytes,old,fork,shifts) {
    const sql=this._sql, base=fork?.main??old
    const parts=base?sql.all`SELECT p.pos,p.hash,p.skip,p.span,p.piece,coalesce(p.span,b.bytes) len
      FROM parts p JOIN blocks b USING(hash) WHERE file=${base.id} ORDER BY p.pos`:[]
    let pos=0, cleared=!old
    function clear() {
      if(cleared)return
      sql.run`DELETE FROM parts WHERE file=${file} AND pos>=${pos}`
      cleared=true
    }
    const literal=end=>{
      if(end<=pos)return
      clear()
      this._writeBlocks(file,bytes.subarray(pos,end),pos)
      pos=end
    }
    if(fork) {
      // Intersect the chosen event runs with the parent's block map. A live
      // journal may have been rewritten or extended since its last checkpoint.
      let i=0, tail=base?.size??0
      if(base && fork.live) {
        const first=sql.get`SELECT start FROM events WHERE file=${base.id} ORDER BY row LIMIT 1`
        if(first && first.start!==fork.first) {
          const shift=fork.first-first.start
          for(const p of parts)p.pos+=shift
          tail+=shift
        }
      }
      for(const run of fork.spans) {
        const end=run.from+run.length
        while(i<parts.length && parts[i].pos+parts[i].len<=run.from)i++
        for(let j=i;j<parts.length && parts[j].pos<end;j++) {
          const p=parts[j]
          if(fork.live) {
            p.valid??=p.pos>=0 && hash(fork.live.subarray(p.pos,p.pos+p.len))===(p.piece??p.hash)
            if(!p.valid)continue
          }
          const from=Math.max(p.pos,run.from), len=Math.min(end,p.pos+p.len)-from
          literal(run.pos+from-run.from)
          const whole=len===p.len, skip=whole?p.skip:(p.skip??0)+from-p.pos
          const piece=whole?p.piece:hash(bytes.subarray(pos,pos+len))
          sql.run`INSERT INTO parts(file,pos,hash,skip,span,piece) VALUES(${file},${pos},${p.hash},${skip},${whole?p.span:len},${piece})`
          pos+=len
        }
        // Align complete, not-yet-archived blocks with the next source checkpoint.
        if(end>tail) {
          const start=tail+Math.max(0,Math.ceil((run.from-tail)/BLOCK))*BLOCK
          if(start+BLOCK<=end) {
            literal(run.pos+start-run.from)
            literal(run.pos+start-run.from+Math.floor((end-start)/BLOCK)*BLOCK)
          }
        }
      }
    } else if(old) {
      // Preserve arbitrary boundaries after checkout, including when a title
      // slot or recovered assistant metadata shifts subsequent events.
      // Batch frequent small appends into the private tail as before. Never
      // replace a shared tail or a slice just to fill a block.
      const tail=parts.at(-1)
      if(tail && tail.span===null && tail.len<BLOCK && bytes.length>old.size && bytes.length-old.size<BLOCK &&
         !sql.get`SELECT 1 FROM parts WHERE hash=${tail.hash} AND file<>${file} LIMIT 1`)parts.pop()
      let shift=0, i=0
      for(const p of parts) {
        while(i<shifts.length && shifts[i].start<=p.pos)shift=shifts[i++].delta
        const dest=p.pos+shift
        if(dest<pos || dest+p.len>bytes.length || hash(bytes.subarray(dest,dest+p.len))!==(p.piece??p.hash))continue
        if(dest!==pos)literal(dest)
        if(dest!==p.pos)clear()
        if(cleared)sql.run`INSERT INTO parts(file,pos,hash,skip,span,piece) VALUES(${file},${pos},${p.hash},${p.skip},${p.span},${p.piece})`
        pos+=p.len
      }
      if(pos<old.size)clear()
    }
    literal(bytes.length)
  }
  _insertEvent(file,ev,start,fingerprint) {
    const sql=this._sql, text=indexText(ev.text)
    const body=text?pack(Buffer.from(ev.text)):null
    const n=sql.run`INSERT INTO events(file,eid,parent,role,active,start,len,digest,body,timestamp) VALUES(${file},${ev.id},${ev.parentId},${ev.role},${+ev.active},${start},${ev.length},${fingerprint},${body},${ev.timestamp??null})`.lastInsertRowid
    if (text) sql.run`INSERT INTO search(rowid,text) VALUES(${n},${text})`
  }
  _appendFile(chat,{old,events,ancestor},bytes,digest) {
    const sql=this._sql, file=old.id
    check(sql.run`UPDATE files SET size=${old.size+bytes.length},digest=${digest}
      WHERE id=${file} AND chat=${chat} AND size=${old.size} AND digest=${old.digest}`.changes,'会话归档已变化')
    if(events.length) {
      // Parent rows precede their children. Keep the shared active path and
      // switch only the two divergent runs, even for late usage or a null leaf.
      const activate=[]
      let common=0
      while(ancestor!==null) {
        const node=sql.get`SELECT row,parent,active FROM events WHERE file=${file} AND eid=${ancestor}`
        check(node && (!activate.length || node.row<activate.at(-1)),'历史事件链无效')
        if(node.active) { common=node.row; break }
        activate.push(node.row)
        ancestor=node.parent
      }
      sql.run`UPDATE events SET active=0 WHERE file=${file} AND active=1 AND row>${common}`
      for(const row of activate)sql.run`UPDATE events SET active=1 WHERE row=${row}`
      for(const ev of events)this._insertEvent(file,ev,old.size+ev.offset,hash(bytes.subarray(ev.offset,ev.offset+ev.length)))
      this._indexChanged=true
    }
    // Keep shared blocks and fork slices immutable. Merge small writes only
    // into an unshared partial block, never scanning the full part map.
    const tail=bytes.length<BLOCK && sql.get`SELECT pos,hash,span FROM parts WHERE file=${file} ORDER BY pos DESC LIMIT 1`
    if(tail && tail.span===null && old.size-tail.pos<BLOCK &&
       !sql.get`SELECT 1 FROM parts WHERE hash=${tail.hash} AND file<>${file} LIMIT 1`) {
      const merged=Buffer.concat([this._range(file,tail.pos,old.size-tail.pos),bytes])
      sql.run`DELETE FROM parts WHERE file=${file} AND pos=${tail.pos}`
      this._writeBlocks(file,merged,tail.pos)
      sql.run`DELETE FROM blocks WHERE hash=${tail.hash} AND NOT EXISTS(SELECT 1 FROM parts WHERE hash=${tail.hash})`
    } else this._writeBlocks(file,bytes,old.size)
  }
  _saveFile(chat,{name,bytes,journal,fork,append,digest=hash(bytes)}) {
    if(append)return this._appendFile(chat,append,bytes,digest)
    const sql=this._sql
    const sid=journal ? uuid(journal.id) : null
    const old=sql.get`SELECT id,sid,digest,size FROM files WHERE chat=${chat} AND name=${name}`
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
    }
    const shifts=[]
    if (!journal) return this._saveParts(file,bytes,old,fork,shifts)
    // A valid JSONL prefix can still be a torn/truncated working copy. Preserve the
    // previous commit unless every old event is still present, in order, unchanged.
    const previous=old ? sql.all`SELECT row,eid,active,start,digest FROM events WHERE file=${file} ORDER BY row` : []
    check(previous.length<=journal.events.length,'历史事件缺失')
    if(!old||previous.length!==journal.events.length)this._indexChanged=true
    for (const [i,ev] of journal.events.entries()) {
      const fingerprint=hash(bytes.subarray(ev.offset,ev.offset+ev.length))
      const prior=previous[i]
      if (prior) {
        const delta=ev.offset-prior.start
        if(delta!==(shifts.at(-1)?.delta??0))shifts.push({start:prior.start,delta})
        if(prior.eid!==ev.id || prior.digest!==fingerprint) {
          const allowed=prior.eid===ev.id && ev.role==='assistant' &&
            addsAssistantMetadata(bytes.subarray(ev.offset,ev.offset+ev.length),prior.digest)
          if(!allowed)throw Error(`历史事件被替换 · ${path.basename(name)} · 第 ${i+1} 条`)
          sql.run`UPDATE events SET len=${ev.length},digest=${fingerprint} WHERE row=${prior.row}`
        }
        if (prior.active!==+ev.active || prior.start!==ev.offset) sql.run`UPDATE events SET active=${+ev.active},start=${ev.offset} WHERE row=${prior.row}`
        continue
      }
      this._insertEvent(file,ev,ev.offset,fingerprint)
    }
    this._saveParts(file,bytes,old,fork,shifts)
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
  searchContext({id,eid,text}) {
    const sql=this._sql, sid=uuid(id)
    const file=sql.get`SELECT id FROM files WHERE chat=${sid} AND sid=${sid}`?.id
    if(file===undefined)return []
    const read=eid=>{
      const entry=JSON.parse(this.rawEvent(sid,eid)), message=entry.message
      if(message.role==='assistant' && !isFinalAssistant(message))return
      const text=publicText(entry)
      if(text.trim())return {role:message.role,text}
    }
    const collect=(rows,limit)=>{
      const messages=[]
      for(const {eid} of rows) {
        const message=read(eid)
        if(message)messages.push(message)
        if(messages.length===limit)break
      }
      return messages
    }
    // Bound raw reads even when a long tool loop has no final assistant message.
    const before=(row,limit)=>collect(sql.iterate`SELECT eid FROM events WHERE file=${file} AND active=1 AND row<${row}
      AND body IS NOT NULL AND role IN ('user','assistant') ORDER BY row DESC LIMIT 32`,limit).reverse()
    if(eid===undefined)return before(Number.MAX_SAFE_INTEGER,5)
    if(!eid||!text?.trim())return []
    const hit=sql.get`SELECT row FROM events WHERE file=${file} AND eid=${eid} AND active=1
      AND body IS NOT NULL AND role IN ('user','assistant')`
    if(!hit)return []
    const message=read(eid)
    if(!message||!message.text.toLowerCase().includes(text.toLowerCase()))return []
    const after=collect(sql.iterate`SELECT eid FROM events WHERE file=${file} AND active=1 AND row>${hit.row}
      AND body IS NOT NULL AND role IN ('user','assistant') ORDER BY row LIMIT 32`,2)
    return [...before(hit.row,2),message,...after]
  }
  // Indexed bodies already contain only public text. The completion metadata
  // lives in the journal, so read it only for matching assistant messages.
  _finalBody(id,eid,role,value) {
    if(!value.trim())return false
    return role==='user' || (role==='assistant' && isFinalAssistant(JSON.parse(this.rawEvent(id,eid)).message))
  }
  searchBody({text,id,fromByte=0,toByte=Number.MAX_SAFE_INTEGER,finalOnly=false,near=false}) {
    if(near && id===undefined) {
      const accept=({id,eid,role},value)=>!finalOnly || this._finalBody(id,eid,role,value)
      return {groups:nearGroups(this._db,text,{forge:true,accept})}
    }
    const sql=this._sql, q=text.toLowerCase(), match=phrase(q)
    if(id!==undefined) {
      // A live OMP leaf may differ from the last persisted leaf. The history
      // page owner intersects these eids with its own selected branch.
      const sid=uuid(id), file=sql.get`SELECT id,size FROM files WHERE chat=${sid} AND sid=${sid}`
      const hits=[], indexedBytes=file?.size??0
      if(!file)return {hits,indexedBytes,lastEid:null}
      const {first,last}=sql.get`SELECT min(row) first,max(row) last FROM events WHERE file=${file.id}`
      if(last===null)return {hits,indexedBytes,lastEid:null}
      const lastEid=sql.get`SELECT eid FROM events WHERE row=${last}`.eid
      if(!q||fromByte>=indexedBytes||toByte<=fromByte)return {hits,indexedBytes,lastEid}
      const rows=match
        ? sql.iterate`SELECT e.eid,e.role,e.body FROM search CROSS JOIN events e ON e.row=search.rowid
            WHERE search MATCH ${match} AND search.rowid BETWEEN ${first} AND ${last} AND e.file=${file.id}
              AND e.start>=${fromByte} AND e.start<${toByte}`
        : sql.iterate`SELECT eid,role,body FROM events WHERE file=${file.id} AND body IS NOT NULL
            AND start>=${fromByte} AND start<${toByte}`
      for(const {eid,role,body} of rows) {
        const lower=unpack(body).toString().toLowerCase()
        if(finalOnly && (!lower.includes(q) || !this._finalBody(sid,eid,role,lower)))continue
        const count=countHits(lower,q)
        if(count)hits.push({eid,count})
      }
      return {hits,indexedBytes,lastEid}
    }
    if(!q)return {groups:[]}
    // For one or two characters, drive the event_page index from main files
    // only. Neither path needs tool results or task bodies.
    const rows=match
      ? sql.iterate`SELECT f.chat id,e.role,e.eid,e.timestamp,e.body FROM search
          CROSS JOIN events e ON e.row=search.rowid CROSS JOIN files f ON f.id=e.file
          WHERE search MATCH ${match} AND e.active=1 AND f.sid=f.chat ORDER BY search.rowid DESC`
      : sql.iterate`SELECT f.chat id,e.role,e.eid,e.timestamp,e.body FROM files f
          CROSS JOIN events e ON e.file=f.id WHERE f.sid=f.chat AND e.active=1 AND e.body IS NOT NULL
          ORDER BY f.id DESC,e.row DESC`
    const byChat=new Map()
    for(const {id,role,eid,timestamp,body} of rows) {
      const value=unpack(body).toString(), pos=value.toLowerCase().indexOf(q)
      if(pos<0 || (finalOnly && !this._finalBody(id,eid,role,value)))continue
      const group=byChat.get(id)
      if(group)group.count++
      else byChat.set(id,{id,count:1,snippet:bodySnippet(value,pos,q.length),role,eid,timestamp})
    }
    return {groups:[...byChat.values()]}
  }
  search(query,{project,id,includeTasks=false,allBranches=false,limit=50,before=Number.MAX_SAFE_INTEGER}={}) {
    const q=query.trim().toLowerCase()
    check(q.length>0 && q.length<=512 && !q.includes('\0'),'无效的搜索词')
    const fts=phrase(q)
    const params=[before]
    const where=['e.row<?','e.body IS NOT NULL']
    if (fts) { where.push('e.row IN (SELECT rowid FROM search WHERE search MATCH ?)'); params.push(fts) }
    if (project!==undefined) { where.push('c.project IS ?'); params.push(projectKey(project)) }
    if (id!==undefined) { where.push('c.id=?'); params.push(uuid(id)) }
    if (!includeTasks) where.push('f.sid=c.id')
    if (!allBranches) where.push('e.active=1')
    const stmt=this._db.prepare(`SELECT c.id,c.title,f.sid,e.row,e.eid,e.role,e.body FROM events e JOIN files f ON e.file=f.id JOIN chats c ON c.id=f.chat WHERE ${where.join(' AND ')} ORDER BY e.row DESC`)
    const results=[]
    bounded(limit)
    for (const {body,...entry} of stmt.iterate(...params)) {
      const text=unpack(body).toString(), pos=text.toLowerCase().indexOf(q)
      if (pos>=0) results.push({...entry,snippet:bodySnippet(text,pos,q.length)})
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
      if(this._coverage?.missing.length)this._coverage=null
      this._indexChanged=true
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
  _verifySearch() {
    this._db.exec("INSERT INTO search(search) VALUES('integrity-check')")
    const sql=this._sql
    check(!sql.get`SELECT 1 FROM events WHERE body IS NOT NULL AND row NOT IN (SELECT rowid FROM search) LIMIT 1`,'搜索索引缺失')
    check(!sql.get`SELECT 1 FROM search WHERE rowid NOT IN (SELECT row FROM events WHERE body IS NOT NULL) LIMIT 1`,'搜索索引存在孤立记录')
  }
  searchIndex(action) {
    const sql=this._sql
    // Normal appends and cascaded deletes maintain FTS in the same transaction.
    // Recheck old rows only at first use or after another connection committed.
    const version=sql.get`PRAGMA data_version`.data_version
    if(action!=='status') {
      check(action==='build'||action==='rebuild','未知的正文索引操作')
      this._transaction(()=>{
        if(action==='rebuild')sql.run`INSERT INTO search(search) VALUES('delete-all')`
        const rows=action==='rebuild'
          ? sql.iterate`SELECT row,body FROM events WHERE body IS NOT NULL`
          : sql.iterate`SELECT row,body FROM events WHERE body IS NOT NULL AND row NOT IN (SELECT id FROM search_docsize)`
        for(const {row,body} of rows) {
          const text=indexText(unpack(body).toString())
          sql.run`INSERT INTO search(rowid,text) VALUES(${row},${text})`
        }
        this._verifySearch()
      })
      this._coverage={version,missing:[],orphan:false,updated:Date.now()}
    }
    if(this._coverage?.version!==version) {
      // FTS5's docsize table has one integer primary key per indexed row,
      // including messages shorter than a trigram. Never unpack bodies here.
      const missing=sql.all`SELECT DISTINCT f.chat FROM events e JOIN files f ON f.id=e.file
        WHERE e.body IS NOT NULL AND e.row NOT IN (SELECT id FROM search_docsize)`.map(r=>r.chat)
      const orphan=!!sql.get`SELECT 1 FROM search_docsize s LEFT JOIN events e ON e.row=s.id WHERE e.body IS NULL LIMIT 1`
      const updated=sql.get`SELECT updated FROM chats ORDER BY updated DESC LIMIT 1`?.updated??0
      this._coverage={version,missing,orphan,updated}
    }
    const coverage=this._coverage
    if(this._indexChanged||coverage.messages===undefined) {
      if(coverage.messages!==undefined)coverage.updated=Date.now()
      coverage.total=sql.get`SELECT count(*) total FROM chats`.total
      coverage.messages=sql.get`SELECT count(*) messages FROM search_docsize`.messages
      this._indexChanged=false
    }
    // Amortize segment reads across polling during active conversations.
    const now=Date.now()
    if(coverage.size===undefined||(coverage.sizedMessages!==coverage.messages&&now-coverage.sizedAt>=60000)) {
      coverage.size=sql.get`SELECT coalesce(sum(length(block)),0) size FROM search_data`.size
      coverage.sizedMessages=coverage.messages
      coverage.sizedAt=now
    }
    const {total,messages,missing,orphan,size,updated}=coverage
    return {total,messages,bytes:size+16*messages,updated,missing,orphan}
  }
  verify() {
    check(this._sql.get`PRAGMA integrity_check`.integrity_check==='ok' && !this._sql.get`PRAGMA foreign_key_check`,'数据库校验失败')
    this._verifySearch()
    const sql=this._sql
    for (const {id,raw_bytes} of sql.all`SELECT id,raw_bytes FROM chats`) {
      let size=0
      for (const entry of this._files(id)) size+=entry.bytes.length
      check(size===raw_bytes,'归档大小不匹配')
    }
    return this.stats()
  }
}
module.exports={ConversationStore,rangeReader,readStorageStats:db=>storageStats(statements(db))}
