'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { createHash } = require('node:crypto')
const { zstdCompressSync } = require('node:zlib')
const { openSqlHistoryFile, withHistoryFile } = require('./sql-history-reader.cjs')
const { createHistoryPages, locateRewind } = require('./history-pages.cjs')
const BLOCK = 256*1024
const hash = raw => createHash('sha256').update(raw).digest('hex')

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'forge-sql-history-'))
  const file = path.join(root,'project','session.jsonl')
  const previous = {FORGE_SQL_PRIMARY:process.env.FORGE_SQL_PRIMARY,FORGE_DATA:process.env.FORGE_DATA,FORGE_PRIVATE_ROOT:process.env.FORGE_PRIVATE_ROOT}
  let db
  t.after(async ()=>{
    for (const [key,value] of Object.entries(previous)) {
      if (value===undefined) delete process.env[key]
      else process.env[key]=value
    }
    db?.close()
    await fs.rm(root,{recursive:true,force:true})
  })
  delete process.env.FORGE_SQL_PRIMARY
  process.env.FORGE_DATA=process.env.FORGE_PRIVATE_ROOT=root
  await fs.mkdir(path.dirname(file))
  const lines = [{type:'session',id:'session',version:3,cwd:root}]
  for (let i=0;i<240;i++) lines.push({type:'message',id:`m${i}`,message:{
    role:'user',timestamp:i+1,content:`sql ${i} `+'文'.repeat(400)
  }})
  const raw = Buffer.from(lines.map(line=>JSON.stringify(line)).join('\n'))
  const native = Buffer.from(raw.toString().replaceAll('sql ','fs! '))
  await fs.writeFile(file,native)
  const stat = await fs.stat(file)
  db = new DatabaseSync(path.join(root,'conversations.sqlite'))
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE chats(id TEXT PRIMARY KEY);
    CREATE TABLE sources(id TEXT PRIMARY KEY REFERENCES chats ON DELETE CASCADE, file TEXT NOT NULL UNIQUE, stamp TEXT NOT NULL, row_json TEXT NOT NULL);
    CREATE TABLE files(id INTEGER PRIMARY KEY,chat TEXT,name TEXT,sid TEXT,size INTEGER,digest TEXT);
    CREATE TABLE parts(file INTEGER,pos INTEGER,hash TEXT,PRIMARY KEY(file,pos));
    CREATE TABLE blocks(hash TEXT PRIMARY KEY,bytes INTEGER,data BLOB);
    INSERT INTO chats VALUES('session');`)
  db.prepare("INSERT INTO sources VALUES('session',?,?,'{}')").run(file,JSON.stringify([stat.size,stat.mtimeMs,stat.ctimeMs]))
  db.prepare("INSERT INTO files VALUES(1,'session','files/session.jsonl','session',?,?)").run(raw.length,hash(raw))
  for (let pos=0;pos<raw.length;pos+=BLOCK) {
    const chunk=raw.subarray(pos,pos+BLOCK)
    db.prepare('INSERT INTO parts VALUES(1,?,?)').run(pos,hash(chunk))
    db.prepare('INSERT INTO blocks VALUES(?,?,?)').run(hash(chunk),chunk.length,zstdCompressSync(chunk))
  }
  return {root,file,raw,native,db}
}
async function collect(handle) {
  const chunks=[]
  for await (const chunk of handle.createReadStream()) chunks.push(chunk)
  return Buffer.concat(chunks)
}

test('跨块定位、短读、EOF 和流读取共用一个 WAL 快照',async t=>{
  const {file,raw,db}=await fixture(t)
  const handle=await openSqlHistoryFile(file)
  t.after(()=>handle.close())
  db.exec('DELETE FROM parts WHERE pos>0')
  const buffer=Buffer.alloc(42)
  assert.equal((await handle.read(buffer,2,40,BLOCK-17)).bytesRead,40)
  assert.deepEqual(buffer.subarray(2),raw.subarray(BLOCK-17,BLOCK+23))
  assert.equal((await handle.read(buffer,0,42,raw.length-5)).bytesRead,5)
  assert.equal((await handle.read(buffer,0,42,raw.length)).bytesRead,0)
  assert.deepEqual(await collect(handle),raw)
})

test('环境开关、路径、过期和缺库均回退，缺库时不建库',async t=>{
  const {file,root,native}=await fixture(t)
  for (const key of ['FORGE_PRIVATE_ROOT','FORGE_DATA']) {
    delete process.env[key]
    assert.equal(await openSqlHistoryFile(file),null)
    process.env[key]=root
  }
  assert.equal(await openSqlHistoryFile(path.basename(file)),null)
  process.env.FORGE_DATA=path.dirname(file)
  assert.deepEqual(await withHistoryFile(file,null,collect),native)
  await assert.rejects(fs.stat(path.join(path.dirname(file),'conversations.sqlite')),{code:'ENOENT'})
  process.env.FORGE_DATA=root
  await fs.utimes(file,new Date(0),new Date(0))
  assert.deepEqual(await withHistoryFile(file,null,collect),native)
})

test('后续块哈希错误时丢弃 SQL 前缀，重新读取原文件',async t=>{
  const {file,db,native,raw}=await fixture(t)
  db.prepare('UPDATE blocks SET data=? WHERE bytes<?').run(zstdCompressSync(Buffer.alloc(raw.length-BLOCK)),BLOCK)
  assert.deepEqual(await withHistoryFile(file,null,collect),native)
  const buffer=Buffer.alloc(32)
  await withHistoryFile(file,null,h=>h.read(buffer,0,32,BLOCK+500))
  assert.deepEqual(buffer,native.subarray(BLOCK+500,BLOCK+532))
})

test('中断流释放事务，读取期间原文件变化时重新读取',async t=>{
  const {file,db,native}=await fixture(t)
  const handle=await openSqlHistoryFile(file)
  const stream=handle.createReadStream({highWaterMark:1})
  const closed=new Promise(resolve=>stream.once('close',resolve))
  for await (const chunk of stream) { assert.ok(chunk.length); break }
  await closed
  let reads=0
  await assert.rejects(withHistoryFile(file,null,async h=>{
    reads++
    const controller=new AbortController()
    for await (const chunk of h.createReadStream({signal:controller.signal})) {
      assert.ok(chunk.length)
      controller.abort()
    }
  }),{code:'ABORT_ERR'})
  assert.equal(reads,1)
  assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,0)
  let attempts=0
  const result=await withHistoryFile(file,null,async h=>{
    if (++attempts===1) await fs.appendFile(file,'\n')
    return collect(h)
  })
  assert.equal(attempts,2)
  assert.deepEqual(result,Buffer.concat([native,Buffer.from('\n')]))
})

test('离线索引、翻页和 rewind 使用 SQL 日志',async t=>{
  const {root,file}=await fixture(t)
  const pages=createHistoryPages(root)
  const {messages,historyPage}=await pages.offline('owner',{file,sid:'session'})
  assert.match(messages.at(-1).content,/^sql 239 /)
  const page=await pages.page('owner',historyPage)
  assert.match(page.messages[0].content,/^sql /)
  const target={role:'user',timestamp:240,text:messages.at(-1).content}
  const result=await locateRewind(root,{sessionFile:file,sessionId:'session'},target,false,
    async since=>({leafId:since,entries:[]}))
  assert.equal(result.entryId,'m239')
})

const {sqlJournalStat,sqlBlob}=require('./sql-history-reader.cjs')
const promptTimes=require('./prompt-times.cjs')
async function archived(t) {
  const data=await fixture(t)
  const stat=await fs.stat(data.file)
  await fs.unlink(data.file)
  await fs.rmdir(path.dirname(data.file))
  process.env.FORGE_SQL_PRIMARY='1'
  return {...data,stat}
}

test('primary 工作目录不存在也能读取、翻页并获取最后提问时间，拒绝混合版本',async t=>{
  const {root,file,raw,stat,db}=await archived(t)
  const mapped=sqlJournalStat(file)
  assert.ok(mapped.isFile() && Number.isSafeInteger(mapped.ino))
  for (const key of ['size','mtimeMs','ctimeMs']) assert.equal(mapped[key],stat[key])
  assert.equal(sqlJournalStat(file+'x.jsonl'),undefined)
  assert.deepEqual(await withHistoryFile(file,null,collect),raw)
  const pages=createHistoryPages(root)
  const snapshot=await pages.offline('w',{file,sid:'session'})
  assert.match(snapshot.messages.at(-1).content,/^sql 239 /)
  const page=await pages.page('w',snapshot.historyPage)
  assert.match(page.messages[0].content,/^sql /)
  assert.deepEqual(await promptTimes([{id:'session',file,size:raw.length,updated:stat.mtimeMs}],['session']),{session:240})
  await assert.rejects(createHistoryPages(root,{legacyAgent:root}).offline('w',{file,sid:'session'}),{code:'ENOENT'})
  await assert.rejects(createHistoryPages(path.dirname(root)).offline('w',{file,sid:'session'}),/位置/)
  db.prepare('UPDATE files SET digest=? WHERE id=1').run(hash('changed'))
  await assert.rejects(pages.page('w',snapshot.historyPage),/快照已变化/)
  await assert.rejects(withHistoryFile(file,null,collect),/校验失败/)
  await assert.rejects(fs.stat(path.dirname(file)),{code:'ENOENT'})
})

test('旧版整块库升级后保持原数据，随机读取与还原均拒绝被移动的切片',async t=>{
  const {root,file,db,raw}=await archived(t)
  const {ConversationStore}=require('./conversation-store.cjs')
  const migrated=path.join(root,'migrated.sqlite')
  const original=new ConversationStore(migrated)
  try {
    original._db.exec(`ALTER TABLE parts DROP COLUMN piece; ALTER TABLE parts DROP COLUMN span; ALTER TABLE parts DROP COLUMN skip`)
    original._db.exec(`INSERT INTO chats VALUES('c',NULL,'','','',0,3);
      INSERT INTO files(id,chat,name,size,digest) VALUES(1,'c','old',3,'')`)
    const sample=raw.subarray(0,3)
    original._db.prepare('INSERT INTO blocks VALUES(?,?,?)').run(hash(sample),sample.length,zstdCompressSync(sample))
    original._db.prepare('INSERT INTO parts VALUES(1,0,?)').run(hash(sample))
  } finally {original.close()}
  const store=new ConversationStore(migrated)
  try {
    assert.deepEqual(store._range(1,0,3),raw.subarray(0,3))
    store._db.prepare('UPDATE parts SET skip=1,span=2,piece=?').run(hash(raw.subarray(0,2)))
    assert.throws(()=>store._range(1,0,1),/切片校验失败/)
  } finally {store.close()}
  db.exec('ALTER TABLE parts ADD COLUMN skip INTEGER; ALTER TABLE parts ADD COLUMN span INTEGER; ALTER TABLE parts ADD COLUMN piece TEXT')
  db.prepare('UPDATE parts SET skip=1,span=2,piece=? WHERE pos=0').run(hash(raw.subarray(0,2)))
  await assert.rejects(withHistoryFile(file,null,h=>h.read(Buffer.alloc(1),0,1,0)),/切片校验失败/)
  await assert.rejects(withHistoryFile(file,null,collect),/切片校验失败/)
})

test('primary 图片从 SQL 按名称读取并校验块和完整摘要',async t=>{
  const {db}=await archived(t)
  const image=Buffer.alloc(BLOCK+10,73), digest=hash(image)
  db.prepare("INSERT INTO files VALUES(2,'session',?,NULL,?,?)").run('blobs/'+digest,image.length,digest)
  for(let pos=0;pos<image.length;pos+=BLOCK){
    const raw=image.subarray(pos,pos+BLOCK)
    db.prepare('INSERT INTO parts VALUES(2,?,?)').run(pos,hash(raw))
    db.prepare('INSERT INTO blocks VALUES(?,?,?)').run(hash(raw),raw.length,zstdCompressSync(raw))
  }
  assert.deepEqual(await sqlBlob(digest),image)
  assert.equal(await sqlBlob('../'+digest),undefined)
  assert.equal(await sqlBlob(hash('absent')),undefined)
  const content=[{type:'image',data:'blob:sha256:'+digest}]
  await require('./history.cjs').hydrateImages([{content}])
  assert.equal(content[0].data,image.toString('base64'))
  db.prepare('UPDATE blocks SET data=? WHERE bytes=10').run(zstdCompressSync(Buffer.alloc(10)))
  await assert.rejects(sqlBlob(digest),/校验失败/)
  db.prepare('UPDATE files SET digest=? WHERE id=2').run(hash('bad'))
  await assert.rejects(sqlBlob(digest),/校验失败/)
})

test('primary 在临时文件出现时从头重读，缺少临时文件时保留 SQL 错误',async t=>{
  const {file,native,db}=await archived(t)
  let attempts=0
  const result=await withHistoryFile(file,null,async handle=>{
    if (++attempts===1) {
      await fs.mkdir(path.dirname(file))
      await fs.writeFile(file,Buffer.concat([native,Buffer.from('\n')]))
    }
    return collect(handle)
  })
  assert.equal(attempts,2)
  assert.deepEqual(result,await fs.readFile(file))
  assert.equal(await openSqlHistoryFile(file),null)
  await fs.unlink(file)
  db.exec('DELETE FROM parts WHERE pos>0')
  await assert.rejects(withHistoryFile(file,null,collect),/数据块/)
  await assert.rejects(promptTimes([{id:'session',file,size:native.length}],['session']),/数据块/)
  process.env.FORGE_DATA=path.dirname(file)
  await assert.rejects(withHistoryFile(file,null,collect),/SQL/)
  await assert.rejects(fs.stat(path.join(path.dirname(file),'conversations.sqlite')),{code:'ENOENT'})
})

test('旧分页可跨 SQL、工作副本和新增检查点，拒绝同 ID 同时间的历史正文改写',async t=>{
  const {root,file,raw,db}=await archived(t)
  const pages=createHistoryPages(root)
  const {historyPage}=await pages.offline('w',{file,sid:'session'})
  const next=Buffer.concat([raw,Buffer.from('\n'+JSON.stringify({type:'message',id:'new',message:{role:'user',timestamp:241,content:'next'}}))])
  await fs.mkdir(path.dirname(file));await fs.writeFile(file,next)
  assert.match((await pages.page('w',historyPage)).messages[0].content,/^sql /)
  const disk=await pages.offline('w',{file,sid:'session'})
  const stat=await fs.stat(file)
  db.prepare('UPDATE sources SET stamp=?').run(JSON.stringify([stat.size,stat.mtimeMs,stat.ctimeMs]))
  db.prepare('UPDATE files SET size=?,digest=? WHERE id=1').run(next.length,hash(next))
  const last=next.subarray(BLOCK)
  db.prepare('INSERT INTO blocks VALUES(?,?,?)').run(hash(last),last.length,zstdCompressSync(last))
  db.prepare('UPDATE parts SET hash=? WHERE file=1 AND pos=?').run(hash(last),BLOCK)
  await fs.unlink(file)
  for(const desc of [historyPage,disk.historyPage])assert.match((await pages.page('w',desc)).messages[0].content,/^sql /)
  await fs.writeFile(file,next.toString().replaceAll('sql ','bad ')+'\n')
  await assert.rejects(pages.page('w',historyPage),/历史.*变化/)
  await assert.rejects(pages.page('w',disk.historyPage),/历史.*变化/)
})
