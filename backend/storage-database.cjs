'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {DatabaseSync}=require('node:sqlite')
const {readStorageStats}=require('./conversation-store.cjs')

function fileBytes(file) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false})
  if(!stat)return 0
  if(!stat.isFile()||stat.nlink!==1)throw Error(`数据库文件异常 ${path.basename(file)}`)
  return stat.size
}
// Never use the writer's constructor here. Even opening an older store that way can migrate it.
function snapshot(dir,name,read) {
  if(!fs.lstatSync(dir).isDirectory())throw Error('数据目录无效')
  const file=path.join(dir,name+'.sqlite')
  if(!fileBytes(file))throw Error('数据库不存在或为空')
  const walBytes=fileBytes(file+'-wal')
  fileBytes(file+'-shm')
  const db=new DatabaseSync(file,{readOnly:true,timeout:2000})
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; BEGIN')
    return read(db,walBytes)
  } finally { db.close() }
}
function scanDatabase(dir) {
  return snapshot(dir,'conversations',(db,walBytes)=>{
    const totals=readStorageStats(db)
    // File sizes are logical. Two forks may reference the same physical blocks.
    const largest=db.prepare(`SELECT c.id,c.title,c.raw_bytes rawBytes,count(f.id) files,
      coalesce(sum(f.size) FILTER (WHERE f.sid=c.id),0) mainBytes,
      coalesce(sum(f.size) FILTER (WHERE f.sid<>c.id),0) childBytes,
      coalesce(sum(f.size) FILTER (WHERE f.sid IS NULL AND f.name LIKE '%/local/%.log'),0) logBytes,
      coalesce(sum(f.size) FILTER (WHERE f.sid IS NULL AND (f.name LIKE 'blobs/%' OR f.name LIKE '%/blobs/%')
        AND f.name NOT LIKE '%/local/%.log'),0) blobBytes
      FROM chats c LEFT JOIN files f ON f.chat=c.id GROUP BY c.id ORDER BY rawBytes DESC,c.id`).all()
    // Count each block once per chat, including multiple slices of the same block.
    const usage=new Map()
    const blocks=db.prepare(`WITH refs AS (SELECT DISTINCT p.hash,f.chat FROM parts p JOIN files f ON f.id=p.file),
      owners AS (SELECT hash,count(*) n FROM refs GROUP BY hash)
      SELECT r.chat,sum(length(b.data)) packedBytes,
        coalesce(sum(length(b.data)) FILTER (WHERE o.n>1),0) sharedBytes
      FROM refs r JOIN owners o USING(hash) JOIN blocks b USING(hash) GROUP BY r.chat`)
    for(const row of blocks.iterate())usage.set(row.chat,row)
    const sums={mainBytes:0,childBytes:0,logBytes:0,blobBytes:0,otherBytes:0}
    const keys=Object.keys(sums)
    for(const row of largest){
      const stored=usage.get(row.id)
      row.packedBytes=stored?.packedBytes??0
      row.sharedBytes=stored?.sharedBytes??0
      row.otherBytes=row.rawBytes-row.mainBytes-row.childBytes-row.logBytes-row.blobBytes
      for(const key of keys)sums[key]+=row[key]
    }
    const changesBytes=fileBytes(path.join(dir,'changes.sqlite'))
    return {...totals,...sums,walBytes,changesBytes,largest}
  })
}
function checkDatabase(dir) {
  const issues=[]
  for(const [name,label] of [['conversations','对话库'],['changes','变更库']]){
    try {
      snapshot(dir,name,db=>{
        const result=db.prepare('PRAGMA quick_check(1)').get().quick_check
        if(result!=='ok')issues.push(`${label} · ${result}`)
        const foreign=db.prepare('PRAGMA foreign_key_check').get()
        if(foreign)issues.push(`${label} · ${foreign.table} 存在失效外键`)
        if(name==='conversations'){
          const row=db.prepare(`SELECT c.id FROM chats c LEFT JOIN files f ON f.chat=c.id GROUP BY c.id
            HAVING count(*) FILTER (WHERE f.sid=c.id)<>1 OR sum(f.size)<>c.raw_bytes LIMIT 1`).get()
          if(row)issues.push(`对话 ${row.id} 缺少主记录或归档大小不符`)
          if(db.prepare('SELECT 1 FROM blocks b WHERE NOT EXISTS (SELECT 1 FROM parts WHERE hash=b.hash) LIMIT 1').get())
            issues.push('对话库存在未引用的数据块')
          if(db.prepare('SELECT 1 FROM files f LEFT JOIN file_state s ON s.file=f.id WHERE s.file IS NULL LIMIT 1').get())
            issues.push('对话库缺少文件状态')
          if(db.prepare('SELECT 1 FROM chats c LEFT JOIN sources s ON s.id=c.id WHERE s.id IS NULL LIMIT 1').get())
            issues.push('对话库缺少归档来源')
        }else if(db.prepare(`SELECT 1 FROM revisions r WHERE
          (old IS NOT NULL AND NOT EXISTS (SELECT 1 FROM blobs WHERE digest=r.old)) OR
          (new IS NOT NULL AND NOT EXISTS (SELECT 1 FROM blobs WHERE digest=r.new)) LIMIT 1`).get()){
          issues.push('变更库缺少文件恢复数据')
        }
      })
    }catch(error){issues.push(`${label} · ${error.message}`)}
  }
  return {ok:issues.length===0,issues}
}
module.exports={scanDatabase,checkDatabase}
