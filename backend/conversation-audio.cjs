'use strict'
const fs=require('node:fs')
const {createHash,randomUUID}=require('node:crypto')
const {hash,imageRefs,stamp,uuid,withClosed}=require('./conversation-bundle.cjs')
const {inspectJournal}=require('./conversation-journal.cjs')
const {location}=require('./conversation-primary.cjs')

const omitted=JSON.stringify({type:'text',text:'历史音频已移除。如需实听，请重新读取原文件或对应片段。'})

// Compare against the verified archive, without allocating a second journal.
// Only the main file is withdrawn. Normal checkout can recover either side of
// the SQL commit if the writer exits between unlink and COMMIT.
function withdraw(source,initial,bytes) {
  const file=source.file
  if(!initial) {
    if(fs.lstatSync(file,{throwIfNoEntry:false}))throw Error('修复期间出现新的工作副本')
    return
  }
  withClosed(file,size=>{
    if(size!==bytes.length)throw Error('工作副本与归档不一致')
    const scratch=Buffer.allocUnsafe(Math.min(size,1024*1024)),fd=fs.openSync(file,'r')
    try {
      for(let pos=0;pos<size;) {
        const n=fs.readSync(fd,scratch,0,Math.min(scratch.length,size-pos))
        if(!n||!scratch.subarray(0,n).equals(bytes.subarray(pos,pos+n)))throw Error('工作副本与归档不一致')
        pos+=n
      }
    } finally {fs.closeSync(fd)}
  })
  const final=fs.lstatSync(file)
  if(!final.isFile()||final.dev!==initial.dev||final.ino!==initial.ino||stamp(final)!==source.stamp)
    throw Error('修复期间工作副本已变化')
  fs.unlinkSync(file)
}

// Only the active tool results are eligible. Leave every other byte, including
// unindexed metadata, line endings and the title slot, in its original span.
function rewrite(db,main,original,allowed) {
  const sql=db._sql,removed=new Set(),pieces=[],edits=[]
  let changed=0,offset=0
  for(const event of sql.iterate`SELECT row,eid,start,len,digest FROM events WHERE file=${main.id}
    AND active=1 AND role='toolResult' ORDER BY row`) {
    const raw=original.subarray(event.start,event.start+event.len)
    if(!raw.includes('blob:sha256:'))continue
    let line=raw.toString('utf8')
    const {type,id,message}=JSON.parse(line)
    if(type!=='message'||message?.role!=='toolResult'||message.toolName!=='forge_video_read'||!Array.isArray(message.content))continue
    const before=changed
    for(const [index,block] of message.content.entries()) {
      if(block?.type!=='audio'||block.mimeType!=='audio/wav'||typeof block.data!=='string')continue
      const digest=allowed.get(block.data)
      if(!digest)continue
      // SQLite preserves the original JSON number literals in details, even
      // for timestamps and IDs outside JavaScript's safe integer range.
      line=sql.get`SELECT json_replace(${line},${'$.message.content['+index+']'},json(${omitted})) AS line`.line
      removed.add(digest)
      changed++
    }
    if(changed===before)continue
    if(id!==event.eid||event.start<offset||hash(raw)!==event.digest)throw Error('音频事件与归档不一致')
    const replacement=Buffer.from(line)
    pieces.push(original.subarray(offset,event.start),replacement)
    edits.push({row:event.row,eid:id,len:replacement.length,digest:hash(replacement)})
    offset=event.start+event.len
  }
  if(!changed)return {changed}
  pieces.push(original.subarray(offset))
  return {changed,removed,edits,bytes:Buffer.concat(pieces)}
}

function repairAudio(db,options,{id,digests}) {
  id=uuid(id)
  if(!Array.isArray(digests))throw Error('音频摘要无效')
  const allowed=new Map()
  for(const digest of digests) {
    if(typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest))throw Error('音频摘要无效')
    allowed.set('blob:sha256:'+digest,digest)
  }
  if(!allowed.size)return {changed:0}
  const sql=db._sql
  return db._transaction(()=>{
    db._idle(id)
    const source=sql.get`SELECT * FROM sources WHERE id=${id}`
    const main=sql.get`SELECT f.*,s.stamp FROM files f JOIN file_state s ON s.file=f.id WHERE f.chat=${id} AND f.sid=${id}`
    if(!source||!main||location(options,source.file,main.name)!==source.file||main.stamp!==source.stamp)throw Error('主日志来源不一致')
    const record=JSON.parse(source.row_json)
    if(uuid(record.row.id)!==id||record.row.file!==source.file)throw Error('历史映射不一致')
    const initial=fs.lstatSync(source.file,{throwIfNoEntry:false})
    if(initial&&(!initial.isFile()||stamp(initial)!==source.stamp))throw Error('归档后工作副本已变化')
    const original=db._range(main.id,0,main.size)
    if(hash(original)!==main.digest)throw Error('主日志归档校验失败')
    const {changed,removed,edits,bytes}=rewrite(db,main,original,allowed)
    if(!changed)return {changed}
    const journal=inspectJournal(bytes)
    if(uuid(journal.id)!==id||journal.kind!=='session')throw Error('主日志身份不符')
    const pending=new Set(edits.map(edit=>edit.eid))
    for(const event of journal.events)if(event.active&&event.role==='toolResult')pending.delete(event.id)
    if(pending.size)throw Error('音频事件不在当前分支')
    const obsolete=new Set()
    function rememberBlocks(file) {
      for(const part of sql.iterate`SELECT hash FROM parts WHERE file=${file}`)obsolete.add(part.hash)
    }
    rememberBlocks(main.id)
    // Authorize only the exact new fingerprints in this transaction. The
    // normal save path still checks every eid and digest and realigns parts.
    for(const edit of edits) {
      sql.run`UPDATE events SET len=${edit.len},digest=${edit.digest} WHERE row=${edit.row}`
    }
    db._saveFile(id,{name:main.name,bytes,journal})
    const refs=imageRefs(bytes),[size,mtimeMs,ctimeMs]=JSON.parse(source.stamp)
    if(size!==main.size)throw Error('主日志大小与来源不一致')
    const current=stamp({size:bytes.length,mtimeMs,ctimeMs})
    record.row.size=record.size=bytes.length
    if(record.clock?.edge) {
      record.clock.size=bytes.length
      record.clock.edge=createHash('sha256').update(bytes.subarray(0,4096)).update(bytes.subarray(-4096)).digest('base64')
    }
    sql.run`UPDATE file_state SET stamp=${current},refs=${JSON.stringify(refs)} WHERE file=${main.id}`
    sql.run`UPDATE sources SET stamp=${current},row_json=${JSON.stringify(record)} WHERE id=${id}`
    // Inactive branches, images, details and child journals can still own
    // the same digest. A different chat has its own file and part ownership.
    for(const ref of refs)removed.delete(ref)
    for(const task of sql.iterate`SELECT s.refs FROM files f LEFT JOIN file_state s ON s.file=f.id
      WHERE f.chat=${id} AND f.sid IS NOT NULL AND f.id<>${main.id}`) {
      for(const ref of JSON.parse(task.refs))removed.delete(ref)
    }
    for(const digest of removed) {
      const blob=sql.get`SELECT id FROM files WHERE chat=${id} AND name=${'blobs/'+digest} AND sid IS NULL AND digest=${digest}`
      if(!blob)continue
      rememberBlocks(blob.id)
      sql.run`DELETE FROM files WHERE id=${blob.id}`
    }
    for(const key of obsolete)sql.run`DELETE FROM blocks WHERE hash=${key} AND NOT EXISTS(SELECT 1 FROM parts WHERE hash=${key})`
    sql.run`UPDATE chats SET revision=${randomUUID()},raw_bytes=(SELECT sum(size) FROM files WHERE chat=${id}) WHERE id=${id}`
    withdraw(source,initial,original)
    return {changed}
  })
}

module.exports={repairAudio}
