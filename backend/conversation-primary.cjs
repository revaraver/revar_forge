'use strict'
// SQL owns the durable copy. Only the isolated working tree may be reclaimed.
const fs=require('node:fs'),path=require('node:path')
const {createHash,randomUUID}=require('node:crypto')
const {Worker,workerData,parentPort}=require('node:worker_threads')
const {on}=require('node:events')
const {uuid,safeName,readClosed,hash,stamp}=require('./conversation-bundle.cjs')
function checkedRoot(dir) {
  // Recheck the directory at every publication, even for sibling files.
  // Native realpath resolves ancestors without a JS lstat loop on Windows.
  let stat=fs.lstatSync(dir,{throwIfNoEntry:false})
  if(!stat) {
    fs.mkdirSync(dir,{recursive:true})
    stat=fs.lstatSync(dir)
  }
  if(!stat.isDirectory()||path.relative(dir,fs.realpathSync.native(dir)))throw Error('临时目录不可使用链接')
}
function relative(root,file) {
  const rel=path.relative(root,file)
  if(path.isAbsolute(rel)||rel.split(path.sep).length!==2||!rel.endsWith('.jsonl'))throw Error('会话不在指定目录中')
  return safeName(rel.split(path.sep).join('/'))
}
function location({sessionDir},file,name) {
  const main=path.basename(file),stem=main.slice(0,-6)
  relative(sessionDir,file)
  safeName(name)
  if(/^blobs\/[a-f0-9]{64}$/.test(name))return path.join(path.dirname(sessionDir),name)
  if(name!=='files/'+main&&!name.startsWith('files/'+stem+'/'))throw Error('归档文件与主日志不匹配')
  return path.join(path.dirname(file),name.slice(6))
}
// Lease keys include the sessions directory. Check the old namespace before
// switching and the runtime namespace before reclaiming any working copies.
async function leases(ompPath,ids,legacy=false) {
  const held=new Set(),unknown=new Set()
  if(!ompPath)return {held,unknown}
  const exec=require('node:util').promisify(require('node:child_process').execFile)
  const env={...require('./engine.cjs').engineEnv(),FORGE_SQL_PRIMARY:legacy?'0':'1'}
  for(let i=0;i<ids.length;i+=300) {
    const {stdout}=await exec(ompPath,['session','lease','--json','--',...ids.slice(i,i+300)],{env,windowsHide:true,timeout:20000})
    const report=JSON.parse(stdout)
    for(const id of report.held)held.add(id)
    for(const id of report.unknown)unknown.add(id)
  }
  return {held,unknown}
}
function verifyOriginals(db,legacyDir,sources) {
  const files=[]
  for(const source of sources) {
    for(const row of db._sql.all`SELECT name,digest,size FROM files WHERE chat=${source.id}`) {
      const original=location({sessionDir:legacyDir},source.file,row.name)
      const bytes=readClosed(original)
      if(bytes.length!==row.size || hash(bytes)!==row.digest)throw Error('旧版文件与数据库不一致，已暂停切换 · '+row.name)
      files.push({path:path.relative(path.dirname(legacyDir),original),sha256:row.digest,size:row.size})
    }
  }
  return JSON.stringify({version:1,root:path.dirname(legacyDir),created:Date.now(),files})
}
async function openPrimary(options) {
  const {file,sessionDir,legacyDir,dataDir}=options
  if(path.relative(path.join(dataDir,'runtime','sessions'),sessionDir)||!path.relative(sessionDir,legacyDir))throw Error('临时工作区与旧版目录冲突')
  checkedRoot(sessionDir);checkedRoot(path.join(dataDir,'runtime','blobs'))
  const marker=path.join(dataDir,'conversation-primary.json')
  if(fs.existsSync(marker)&&!fs.existsSync(file))throw Error('主数据库缺失，已停止写入以免重新导入旧快照')
  const original={...options,primary:false,sessionDir:legacyDir}
  // Sidecar writers do not need SQLite, the history index or its dependencies.
  const db=await require('./conversation-index.cjs').initialize(original)
  try {
    const sql=db._sql
    db._db.exec('CREATE TABLE IF NOT EXISTS primary_store(version INTEGER PRIMARY KEY, switched INTEGER NOT NULL) STRICT')
    if(!sql.get`SELECT 1 FROM primary_store WHERE version=1`) {
      if(fs.existsSync(marker))throw Error('主数据库与迁移标记不符')
      const {sources,errors}=await db.sync(original,true)
      if(errors.length)throw Error(errors[0])
      const stats=db.verify()
      if(stats.chats!==sources.length)throw Error('主会话索引不完整')
      const {held,unknown}=await leases(options.ompPath,sources.map(s=>s.id),true)
      if(held.size||unknown.size)throw Error('旧版对话仍在使用或无法确认占用，请先退出旧版原生会话')
      const manifest=verifyOriginals(db,legacyDir,sources)
      const backup=path.join(dataDir,'conversation-originals.json')
      const temp=backup+'.'+randomUUID()
      try {
        fs.writeFileSync(temp,manifest,{flag:'wx',flush:true})
        fs.renameSync(temp,backup)
      } finally { fs.rmSync(temp,{force:true}) }
      db._transaction(()=>{
        for(const source of sources) {
          if(stamp(fs.lstatSync(source.file))!==source.stamp)throw Error('切换期间原件发生变化')
          const dest=path.join(sessionDir,relative(legacyDir,source.file))
          const record=JSON.parse(source.row_json)
          record.row.file=dest
          sql.run`UPDATE sources SET file=${dest},row_json=${JSON.stringify(record)} WHERE id=${source.id}`
        }
        sql.run`INSERT INTO primary_store VALUES(1,${Date.now()})`
      })
    }
    if(!fs.existsSync(marker))fs.writeFileSync(marker,JSON.stringify({version:1,file}),{flag:'wx',flush:true})
    return db
  } catch(e) { db.close();throw e }
}
// On large checkouts the shared libuv pool queues open, write, fsync, close,
// link and unlink separately. Keep one bounded file per dedicated writer.
// Only the database thread reads SQL. _range returns a fresh, owned buffer.
const chunk=4*1024*1024
if(parentPort && workerData?.conversationSidecars) {
  parentPort.on('message',({temp,dest,bytes,digest})=>{
    if(hash(bytes)!==digest)throw Error('恢复文件校验失败')
    const fd=fs.openSync(temp,'wx')
    try {
      try {fs.writeFileSync(fd,bytes);fs.fsyncSync(fd)} finally {fs.closeSync(fd)}
      checkedRoot(path.dirname(dest))
      fs.linkSync(temp,dest)
    } finally {fs.unlinkSync(temp)}
    parentPort.postMessage(null)
  })
}
// Keep the store's block checks and verify the entire file before publication.
// Bound the extra copy made by _range even for very long journals.
async function restoreFile(db,row,fd) {
  const digest=createHash('sha256')
  for(let pos=0;pos<row.size;pos+=chunk) {
    const bytes=db._range(row.id,pos,Math.min(chunk,row.size-pos))
    digest.update(bytes)
    await fd.writeFile(bytes)
  }
  if(digest.digest('hex')!==row.digest)throw Error('恢复文件校验失败')
  await fd.sync()
}
// SQL ranges have no source file to reflink. On NTFS, enable compression on
// one empty staging directory before any writer opens a file. Publishing the
// temporary inode preserves compression without touching existing files.
async function stagingDir(runtime,main,files) {
  checkedRoot(runtime)
  if(process.platform!=='win32'||!process.env.SystemRoot)return runtime
  // Avoid process startup for less than one NTFS compression unit of data.
  let size=main.size
  for(const row of files) {
    if(size>=65536)break
    size+=row.size
  }
  if(size<65536)return runtime
  const dir=fs.mkdtempSync(path.join(runtime,'checkout-'))
  const compact=path.join(process.env.SystemRoot,'System32','compact.exe')
  // No recursion, wildcards or shell. Unsupported volumes and disabled
  // compression still use the same exclusive writes and verification.
  await new Promise(resolve=>{
    require('node:child_process').execFile(compact,['/C','/Q','.'],{cwd:dir,windowsHide:true,timeout:5000},()=>resolve())
  })
  return dir
}
// Publish the main journal last. A retry may reuse already verified sidecars
// after a crash, but never replaces an uncommitted working file.
async function checkout(db,options,id,syncError) {
  const source=db._sql.get`SELECT * FROM sources WHERE id=${uuid(id)}`
  if(!source)return null
  const file=source.file
  relative(options.sessionDir,file)
  if(fs.existsSync(file)) {
    if(!fs.lstatSync(file).isFile()||path.relative(fs.realpathSync(file),file))throw Error('无法确认活动会话位置')
    if(stamp(fs.statSync(file))!==source.stamp) {
      const reason=syncError||'工作文件在同步期间发生变化'
      throw Error(`会话未同步 · ${reason}。已保留工作副本，请稍后重试，若持续失败请勿删除工作文件。`)
    }
    return file
  }
  const files=db._sql.all`SELECT * FROM files WHERE chat=${id} ORDER BY (sid IS ${id}),id`
  const main=files.pop()
  if(main?.sid!==id || location(options,file,main.name)!==file)throw Error('缺少主日志')
  const runtime=path.join(options.dataDir,'runtime')
  const staging=await stagingDir(runtime,main,files)
  async function restore(row,write) {
    const dest=location(options,file,row.name)
    if(dest===file && row!==main)throw Error('附属文件不能覆盖主日志')
    if(fs.existsSync(dest)) {
      if(hash(readClosed(dest))!==row.digest)throw Error('临时文件有未归档更改，拒绝覆盖')
      return
    }
    if(!Number.isSafeInteger(row.size)||row.size<0)throw Error('恢复文件大小无效')
    const temp=path.join(staging,randomUUID()+'.partial')
    if(write && row.size<=chunk) {
      const bytes=db._range(row.id,0,row.size)
      return write({temp,dest,bytes,digest:row.digest})
    }
    const fd=await fs.promises.open(temp,'wx')
    try {
      try {await restoreFile(db,row,fd)} finally {await fd.close()}
      if(row===main){const time=JSON.parse(source.stamp)[1]/1000;fs.utimesSync(temp,time,time)}
      checkedRoot(path.dirname(dest))
      await fs.promises.link(temp,dest)
    } finally {await fs.promises.unlink(temp)}
  }
  // Overlap independent flushes. Drain every in-flight write on error before
  // the serialized database worker can start a retry, sweep or close.
  let next=0,failure
  async function restoreSidecars() {
    let worker,replies
    async function write(job) {
      if(!worker) {
        worker=new Worker(__filename,{workerData:{conversationSidecars:true}})
        replies=on(worker,'message',{close:['exit']})
      }
      worker.postMessage(job,[job.bytes.buffer])
      if((await replies.next()).done)throw Error('附属文件恢复线程意外退出')
    }
    // Avoid worker startup on small checkouts and on retries with no missing files.
    try {
      while(!failure && next<files.length)await restore(files[next++],files.length>=128?write:null)
    } catch(error) {failure??=error}
    // Every dispatched job has acknowledged cleanup or failed before shutdown.
    if(worker)await worker.terminate()
  }
  try {
    if(staging!==runtime)checkedRoot(staging)
    await Promise.all(Array.from({length:Math.min(8,files.length)},restoreSidecars))
    if(failure)throw failure
    await restore(main)
    return file
  } finally {
    // A failed writer or unexpected file must survive. Never recursively
    // remove staging or mask the original verification/publication error.
    if(staging!==runtime) {
      try {fs.rmdirSync(staging)} catch(error) {
        if(error.code!=='ENOTEMPTY'&&error.code!=='ENOENT')throw error
      }
    }
  }
}
// Run only after the owning process exited and a final checkpoint succeeded.
// Never sweep an entire directory: unexpected files and unknown blobs survive.
function retire(db,options,id,removeBlobs=false) {
  const source=db._sql.get`SELECT * FROM sources WHERE id=${uuid(id)}`
  if(!source)return
  const file=source.file
  relative(options.sessionDir,file)
  const plan=[]
  for(const row of db._sql.all`SELECT f.*,s.stamp FROM files f JOIN file_state s ON s.file=f.id WHERE f.chat=${id}`) {
    const blob=row.name.startsWith('blobs/')
    if(blob&&!removeBlobs)continue
    const dest=location(options,file,row.name)
    const st=fs.lstatSync(dest,{throwIfNoEntry:false})
    if(!st)continue
    if(stamp(st)!==row.stamp&&!blob)throw Error('归档后工作文件已变化')
    if(hash(readClosed(dest))!==row.digest || hash(db._range(row.id,0,row.size))!==row.digest)throw Error('归档校验失败，已保留工作副本')
    plan.push({dest,stamp:stamp(st)})
  }
  // Remove the main journal first. If interrupted, checkout will restore it last.
  plan.sort((a,b)=>Number(b.dest===file)-Number(a.dest===file))
  const dirs=new Set()
  for(const item of plan) {
    if(stamp(fs.lstatSync(item.dest))!==item.stamp)throw Error('归档后工作文件已变化')
    fs.unlinkSync(item.dest)
    const dir=path.dirname(item.dest)
    if(dir.startsWith(file.slice(0,-6)+path.sep)||dir===file.slice(0,-6))dirs.add(dir)
  }
  for(let dir of [...dirs].sort((a,b)=>b.length-a.length))while(dir!==path.dirname(file)) {
    try{fs.rmdirSync(dir)}catch{break}
    dir=path.dirname(dir)
  }
}
function collectBlobs(db,options) {
  const dir=path.join(options.dataDir,'runtime','blobs')
  for(const name of fs.readdirSync(dir)) {
    const digest=name.match(/^([a-f0-9]{64})(?:\.[a-z0-9]+)?$/i)?.[1]
    if(!digest)continue
    const row=db._sql.get`SELECT id,size FROM files WHERE name=${'blobs/'+digest} AND digest=${digest} LIMIT 1`
    if(!row)continue
    const dest=path.join(dir,name)
    if(hash(readClosed(dest))===digest && hash(db._range(row.id,0,row.size))===digest)fs.unlinkSync(dest)
  }
}
module.exports={openPrimary,checkout,retire,collectBlobs,relative,location,leases}
