'use strict'
const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { Readable } = require('node:stream')
const { promisify } = require('node:util')
const { zstdDecompress } = require('node:zlib')
const unpack = zstdDecompress && promisify(zstdDecompress)
const BLOCK = 256 * 1024
const stamp = stat => JSON.stringify([stat.size,stat.mtimeMs,stat.ctimeMs])
const primary = () => process.env.FORGE_SQL_PRIMARY==='1'
const hashing = data => createHash('sha256').update(data).digest('hex')
async function workingFile(file) {
  try { return await fs.lstat(file) }
  catch (error) { if (error.code!=='ENOENT') throw error }
}
function openDb() {
  const { DatabaseSync } = require('node:sqlite')
  return new DatabaseSync(path.join(process.env.FORGE_DATA,'conversations.sqlite'),{readOnly:true})
}
function source(db,file) {
  return db.prepare(`SELECT f.id,f.size,f.digest,s.stamp FROM sources s
    JOIN files f ON f.chat=s.id AND f.sid=s.id WHERE s.file=? COLLATE BINARY`).get(file)
}
function blockReader(db,{id,size}) {
  if (!unpack) throw Error('当前运行时不支持 zstd 解压')
  if (!Number.isSafeInteger(size) || size<0) throw Error('历史文件长度无效')
  const lookup=db.prepare(`SELECT b.hash,b.bytes,b.data FROM parts p JOIN blocks b ON b.hash=p.hash
    WHERE p.file=? AND p.pos=?`)
  let cached
  return async pos=>{
    if (cached?.pos===pos) return cached.raw
    const part=lookup.get(id,pos)
    if (!part || part.bytes!==Math.min(BLOCK,size-pos)) throw Error('历史数据块长度无效')
    const raw=await unpack(part.data,{maxOutputLength:BLOCK})
    if (raw.length!==part.bytes || hashing(raw)!==part.hash) throw Error('历史数据块校验失败')
    cached={pos,raw}
    return raw
  }
}
async function* chunks({size,digest},block) {
  const hash=createHash('sha256')
  for (let pos=0;pos<size;pos+=BLOCK) {
    const raw=await block(pos)
    hash.update(raw)
    yield raw
  }
  if (hash.digest('hex')!==digest) throw Error('历史文件校验失败')
}
function statLike({size,stamp,digest}) {
  const saved=JSON.parse(stamp)
  if (!Array.isArray(saved) || saved.length!==3 || saved[0]!==size || !saved.every(Number.isFinite))
    throw Error('SQL 历史文件时间戳无效')
  return {size,mtimeMs:saved[1],ctimeMs:saved[2],ino:parseInt(digest.slice(0,13),16),isFile:()=>true}
}
function sqlJournalStat(file) {
  if (!primary() || !process.env.FORGE_DATA || typeof file!=='string' || !path.isAbsolute(file) || !file.endsWith('.jsonl')) return
  const db=openDb()
  try {
    const mapping=source(db,file)
    if (mapping) return statLike(mapping)
  } finally { db.close() }
}
async function openSqlHistoryFile(file) {
  const { FORGE_PRIVATE_ROOT, FORGE_DATA }=process.env
  if ((!FORGE_PRIVATE_ROOT && !primary()) || !FORGE_DATA || !path.isAbsolute(file)) return null
  let db
  function close() { db?.close(); db=null }
  try {
    db=openDb()
    // Pin mapping and all block reads to one WAL snapshot.
    db.exec('BEGIN')
    const mapping=source(db,file)
    if (!mapping) { close(); return null }
    const {size,digest}=mapping
    const stat=statLike(mapping)
    async function checkFresh() {
      const temp=await workingFile(file)
      if (!temp && primary()) return
      if (!temp?.isFile() || stamp(temp)!==mapping.stamp) throw Error('历史源文件已变化')
    }
    await checkFresh()
    const block=blockReader(db,mapping)
    return {
      close, checkFresh, digest, stat:async()=>stat,
      createReadStream({highWaterMark=BLOCK,signal}={}) {
        const stream=Readable.from(chunks(mapping,block),{objectMode:false,highWaterMark,signal})
        stream.once('close',close)
        return stream
      },
      async read(buffer,offset,length,position) {
        if (!db) throw Error('历史文件已关闭')
        let bytesRead=0
        while (bytesRead<length && position<size) {
          const start=position-position%BLOCK
          const raw=await block(start)
          const count=Math.min(length-bytesRead,raw.length-(position-start))
          raw.copy(buffer,offset+bytesRead,position-start,position-start+count)
          bytesRead+=count
          position+=count
        }
        return {buffer,bytesRead}
      }
    }
  } catch (error) {
    close()
    if (primary() && !await workingFile(file)) throw Error('SQL 历史快照读取失败 · '+error.message,{cause:error})
    return null
  }
}
async function sqlBlob(digest) {
  if (!primary() || !process.env.FORGE_DATA || typeof digest!=='string' || !/^[a-f0-9]{64}$/.test(digest)) return
  let db
  try {
    db=openDb()
    db.exec('BEGIN')
    const row=db.prepare(`SELECT id,size,digest FROM files WHERE name=? COLLATE BINARY`).get('blobs/'+digest)
    if (!row) return undefined
    if (row.digest!==digest) throw Error('历史图片校验失败')
    const parts=[]
    for await (const raw of chunks(row,blockReader(db,row))) parts.push(raw)
    return Buffer.concat(parts,row.size)
  } finally { db?.close() }
}
// Retry the entire operation, including its parser state, on a failed snapshot.
async function withHistoryFile(file,legacy,consume) {
  const sql=!legacy && await openSqlHistoryFile(file)
  if (sql) {
    try {
      const result=await consume(sql)
      await sql.checkFresh()
      return result
    } catch (error) {
      if (error.code==='ABORT_ERR' || !await workingFile(file)) throw error
    } finally { sql.close() }
  } else if (!legacy && primary() && !await workingFile(file)) throw Error('找不到 SQL 历史快照')
  const { openHistoryFile }=require('./history.cjs')
  const handle=await openHistoryFile(file,legacy?.agent,legacy?.stat)
  try { return await consume(handle) } finally { await handle.close() }
}
module.exports={openSqlHistoryFile,withHistoryFile,sqlJournalStat,sqlBlob}
