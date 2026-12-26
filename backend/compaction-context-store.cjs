'use strict'
const {zstdCompressSync:pack,zstdDecompressSync:unpack}=require('node:zlib')
const {hash,uuid}=require('./conversation-bundle.cjs')

// A request can arrive before its compaction is indexed. Only the chat owns it.
// These blocks are independent of the journal's parts and checkpoint collector.
const contextSchema=`
CREATE TABLE IF NOT EXISTS compaction_contexts(
  row INTEGER PRIMARY KEY, sid TEXT NOT NULL REFERENCES chats ON DELETE CASCADE,
  entry TEXT NOT NULL, kept TEXT, body BLOB NOT NULL, UNIQUE(sid,entry)) STRICT;
CREATE INDEX IF NOT EXISTS compaction_boundary ON compaction_contexts(sid,kept) WHERE kept IS NOT NULL;
CREATE TABLE IF NOT EXISTS context_blocks(
  hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, data BLOB NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS context_parts(
  context INTEGER REFERENCES compaction_contexts ON DELETE CASCADE, field TEXT, pos INTEGER,
  hash TEXT NOT NULL REFERENCES context_blocks, PRIMARY KEY(context,field,pos)) WITHOUT ROWID, STRICT;
CREATE INDEX IF NOT EXISTS context_by_hash ON context_parts(hash);
CREATE TRIGGER IF NOT EXISTS drop_context_block AFTER DELETE ON context_parts BEGIN
  DELETE FROM context_blocks WHERE hash=old.hash AND NOT EXISTS(SELECT 1 FROM context_parts WHERE hash=old.hash);
END;`

const validId=id=>typeof id==='string' && id.trim()!=='' && !id.includes('\0')
function saveContext(db,sid,snapshot) {
  sid=uuid(sid)
  const {entryId,firstKeptEntryId}=snapshot
  if(!validId(entryId)||!db.get(sid))return false
  const sql=db._sql
  return db._transaction(()=>{
    const prior=sql.get`SELECT row,body FROM compaction_contexts WHERE sid=${sid} AND entry=${entryId}`
    if(prior) {
      // Only a first provider request can supersede a local preview.
      if(snapshot.preview || !JSON.parse(unpack(prior.body).toString()).preview)return false
      sql.run`DELETE FROM compaction_contexts WHERE row=${prior.row}`
    }
    const payload={...snapshot.payload},parts=[]
    // Keep small messages together in the compressed body. Isolate stable sections
    // and large messages so changed timestamps or newly retained turns don't copy them.
    function separate(field,pos,value) {
      const json=JSON.stringify(value)
      if(pos>=0 && json.length<512)return value
      const digest=hash(json)
      if(!sql.get`SELECT 1 FROM context_blocks WHERE hash=${digest}`) {
        const bytes=Buffer.from(json)
        sql.run`INSERT INTO context_blocks VALUES(${digest},${bytes.length},${pack(bytes)})`
      }
      parts.push({field,pos,digest})
      return null
    }
    for(const key of ['instructions','system','systemInstruction','tools','functions','input','messages','contents']) {
      const value=payload[key]
      if(value==null)continue
      if(Array.isArray(value) && (key==='messages'||key==='input'||key==='contents'||key==='system')) {
        payload[key]=value.map((item,i)=>separate(key,i,item))
      } else payload[key]=separate(key,-1,value)
    }
    const kept=validId(firstKeptEntryId)?firstKeptEntryId:null
    const body=pack(Buffer.from(JSON.stringify({...snapshot,payload})))
    const {lastInsertRowid}=sql.run`INSERT INTO compaction_contexts(sid,entry,kept,body) VALUES(${sid},${entryId},${kept},${body})`
    for(const {field,pos,digest} of parts) {
      sql.run`INSERT INTO context_parts VALUES(${lastInsertRowid},${field},${pos},${digest})`
    }
    return true
  })
}

function readContext(db,sid,{entryId,firstKeptEntryId}={}) {
  sid=uuid(sid)
  const sql=db._sql
  let row
  if(entryId!=null && entryId!=='') {
    if(!validId(entryId))return null
    row=sql.get`SELECT row FROM compaction_contexts WHERE sid=${sid} AND entry=${entryId}`?.row
  } else if(validId(firstKeptEntryId)) {
    const found=sql.all`SELECT row FROM compaction_contexts WHERE sid=${sid} AND kept=${firstKeptEntryId} LIMIT 2`
    if(found.length===1)row=found[0].row
  }
  if(row==null)return null
  const {body}=sql.get`SELECT body FROM compaction_contexts WHERE row=${row}`
  const snapshot=JSON.parse(unpack(body).toString())
  for(const part of sql.iterate`SELECT p.field,p.pos,b.* FROM context_parts p JOIN context_blocks b ON p.hash=b.hash WHERE p.context=${row}`) {
    const raw=unpack(part.data,{maxOutputLength:part.bytes})
    if(raw.length!==part.bytes||hash(raw)!==part.hash)throw Error('上下文数据块校验失败')
    const value=JSON.parse(raw.toString())
    if(part.pos<0)snapshot.payload[part.field]=value
    else snapshot.payload[part.field][part.pos]=value
  }
  return snapshot
}
module.exports={contextSchema,saveContext,readContext}
