'use strict'
const fs=require('node:fs')
const {promisify}=require('node:util')
const {constants,zstdCompress,zstdDecompressSync:unpack}=require('node:zlib')
const {hash}=require('./conversation-bundle.cjs')
const pack=promisify(zstdCompress)
const options={params:{[constants.ZSTD_c_compressionLevel]:9}}

async function repack(row) {
  const raw=unpack(row.data,{maxOutputLength:row.bytes})
  if(raw.length!==row.bytes||hash(raw)!==row.hash)throw Error('数据块校验失败，已停止优化')
  const data=await pack(raw,options)
  if(data.length>=row.data.length)return
  if(!unpack(data,{maxOutputLength:row.bytes}).equals(raw))throw Error('重压数据校验失败')
  return {hash:row.hash,data}
}

async function optimizeStorage(store,{file}) {
  const db=store._db,sql=store._sql
  const size=()=>fs.statSync(file).size+(fs.statSync(file+'-wal',{throwIfNoEntry:false})?.size??0)
  const beforeBytes=size()
  if(store.pending().length)throw Error('存在未归档工作副本')
  const {bavail,bsize}=fs.statfsSync(file)
  if(bavail*bsize<2*store.stats().databaseBytes)throw Error('数据盘可用空间不足，请预留数据库大小两倍的临时空间')
  if(sql.get`PRAGMA quick_check`?.quick_check!=='ok'||sql.get`PRAGMA foreign_key_check`)throw Error('对话数据库完整性检查未通过')
  // A fork slice may have since been stored as a whole block elsewhere.
  // Only redirect to an independently verified block with the same digest.
  let sharedBytes=0,repackedBlocks=0
  store._transaction(()=>{
    for(const b of sql.iterate`SELECT hash,bytes,data FROM blocks WHERE hash IN (SELECT piece FROM parts WHERE piece IS NOT NULL)`){
      const raw=unpack(b.data,{maxOutputLength:b.bytes})
      if(raw.length!==b.bytes||hash(raw)!==b.hash)throw Error('共享数据块校验失败')
    }
    sql.run`UPDATE parts SET hash=piece,skip=NULL,span=NULL,piece=NULL WHERE piece IS NOT NULL AND EXISTS(SELECT 1 FROM blocks WHERE hash=parts.piece AND bytes=parts.span)`
    sharedBytes=sql.get`SELECT coalesce(sum(length(data)),0) n FROM blocks b WHERE NOT EXISTS(SELECT 1 FROM parts p WHERE p.hash=b.hash)`.n
    store._collect()
  })
  // Bound native compression memory and WAL growth. Each batch is independently reversible to identical bytes.
  const batchSize=Math.min(24,require('node:os').availableParallelism())
  const read=db.prepare('SELECT rowid,hash,bytes,data FROM blocks WHERE rowid>? AND bytes>=4096 ORDER BY rowid LIMIT ?')
  let last=0
  for(;;){
    const rows=read.all(last,batchSize)
    if(!rows.length)break
    last=rows.at(-1).rowid
    const changes=(await Promise.all(rows.map(repack))).filter(Boolean)
    if(changes.length)store._transaction(()=>{
      for(const b of changes)sql.run`UPDATE blocks SET data=${b.data} WHERE hash=${b.hash}`
      repackedBlocks+=changes.length
    })
  }
  store.searchIndex('build')
  store.compact()
  store._coverage=undefined
  const afterBytes=size()
  return {beforeBytes,afterBytes,reclaimedBytes:Math.max(0,beforeBytes-afterBytes),repackedBlocks,sharedBytes}
}
module.exports={optimizeStorage}
