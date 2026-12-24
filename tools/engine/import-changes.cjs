'use strict'
const {DatabaseSync}=require('node:sqlite')
const path=require('node:path')
const fs=require('node:fs')

// Read a consistent WAL snapshot, never copy a live database or its lock files.
// Keep revision IDs so references to earlier changes still work after the move.
function importChanges(source,target,ids) {
  if(!ids.length || ![source,target].every(f=>path.isAbsolute(f)&&fs.lstatSync(f).isFile()) ||
    !path.relative(fs.realpathSync(source),fs.realpathSync(target))) throw Error('请选择不同的现有变更库和明确的会话')
  const src=new DatabaseSync(source,{readOnly:true})
  let dst
  try {
    dst=new DatabaseSync(target)
    src.exec('BEGIN')
    dst.exec('BEGIN IMMEDIATE')
    const counts={}
    const filter='sid IN ('+ids.map(()=>'?').join(',')+')'
    for(const table of ['scopes','blobs','revisions','artifacts']) {
      if(dst.prepare('SELECT 1 FROM '+table+' LIMIT 1').get()) throw Error('目标变更库已有数据，取消导入')
      const columns=db=>db.prepare(`PRAGMA table_info(${table})`).all().map(c=>c.name)
      const names=columns(src)
      if(!names.length||names.join()!==columns(dst).join())throw Error('变更库结构不匹配')
      const put=dst.prepare(`INSERT INTO ${table} VALUES (${names.map(()=>'?').join(',')})`)
      const where=table==='blobs'?`digest IN (SELECT old FROM revisions WHERE ${filter} UNION SELECT new FROM revisions WHERE ${filter})`:
        table==='scopes'?`(${filter}) OR (sid='' AND project IN (SELECT project FROM revisions WHERE ${filter} UNION SELECT project FROM artifacts WHERE ${filter}))`:filter
      const args=table==='blobs'?[...ids,...ids]:table==='scopes'?[...ids,...ids,...ids]:ids
      counts[table]=0
      for(const row of src.prepare(`SELECT * FROM ${table} WHERE ${where}`).iterate(...args)) {
        put.run(...names.map(k=>row[k]))
        counts[table]++
      }
    }
    for(const col of ['old','new'])if(dst.prepare(`SELECT 1 FROM revisions WHERE ${col} IS NOT NULL AND ${col} NOT IN (SELECT digest FROM blobs) LIMIT 1`).get())throw Error('缺少变更快照')
    dst.exec('COMMIT')
    return counts
  } finally {
    dst?.close()
    src.close()
  }
}
module.exports={importChanges}
