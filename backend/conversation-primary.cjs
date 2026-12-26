'use strict'
// SQL owns the durable copy. Only the isolated working tree may be reclaimed.
const fs=require('node:fs'),path=require('node:path')
const {createHash,randomUUID}=require('node:crypto')
const {Worker,workerData,parentPort}=require('node:worker_threads')
const {on}=require('node:events')
const {uuid,safeName,readClosed,withClosed,hash,stamp}=require('./conversation-bundle.cjs')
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
async function leases(ompPath,ids,legacy=false,signal) {
  const held=new Set(),unknown=new Set()
  if(!ompPath)return {held,unknown}
  const exec=require('node:util').promisify(require('node:child_process').execFile)
  const env={...require('./engine.cjs').engineEnv(),FORGE_SQL_PRIMARY:legacy?'0':'1'}
  for(let i=0;i<ids.length;i+=300) {
    signal?.throwIfAborted()
    const {stdout}=await exec(ompPath,['session','lease','--json','--',...ids.slice(i,i+300)],{env,windowsHide:true,timeout:20000,signal})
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
  // Checkout workers need neither the history index nor its dependencies.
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
const chunk=4*1024*1024
// Bound outstanding ranges even for very long journals. Only the ordered
// consumer updates the whole-file SHA and writes the journal in order.
async function restoreFile(read,row,write,readers) {
  const digest=createHash('sha256')
  // One transferable buffer per reader. Refill its slot before hashing and
  // flushing the previous chunk. A later range may fail before its turn.
  function request(worker,pos) {
    return worker({id:row.id,pos,len:Math.min(chunk,row.size-pos)}).then(bytes=>({bytes}),error=>({error}))
  }
  const pending=readers?.map((worker,i)=>request(worker,i*chunk))
  for(let pos=0;pos<row.size;pos+=chunk) {
    let bytes
    if(pending?.length) {
      const slot=(pos/chunk)%pending.length,next=pos+pending.length*chunk
      const result=await pending[slot]
      if(result.error)throw result.error
      pending[slot]=next<row.size?request(readers[slot],next):null
      bytes=result.bytes
    } else bytes=read(row.id,pos,Math.min(chunk,row.size-pos))
    digest.update(bytes)
    await write(bytes)
  }
  if(digest.digest('hex')!==row.digest)throw Error('恢复文件校验失败')
}
// link/unlink can both change ctime. Capture the final stamp immediately,
// checking it still belongs to the verified file, never by a later directory scan.
function published(dest,prepared,size) {
  const stat=fs.lstatSync(dest)
  if(!stat.isFile()||stat.dev!==prepared.dev||stat.ino!==prepared.ino||stat.size!==size||stat.mtimeMs!==prepared.mtimeMs)
    throw Error('恢复期间工作文件已变化')
  return stat
}
// Dedicated writers avoid serializing open, write, fsync, close and publication
// through libuv. The owner is the only SQL writer. Each reader uses the store's
// existing range and slice validation without opening a writable store.
if(parentPort && workerData?.conversationSidecars) {
  let connection,reader
  parentPort.on('message',async job=>{
    if(!job) {connection?.close();parentPort.close();return}
    const {temp,dest,bytes,row}=job
    if(!bytes&&!reader) {
      const {DatabaseSync}=require('node:sqlite')
      const {rangeReader}=require('./conversation-store.cjs')
      connection=new DatabaseSync(workerData.file,{readOnly:true,timeout:3000})
      connection.exec('BEGIN')
      reader=rangeReader(connection)
    }
    if(!row) {
      const data=reader(job.id,job.pos,job.len)
      parentPort.postMessage(data,[data.buffer])
      return
    }
    const fd=fs.openSync(temp,'wx')
    let prepared,keep=false
    try {
      try {
        if(bytes) {
          if(hash(bytes)!==row.digest)throw Error('恢复文件校验失败')
          fs.writeFileSync(fd,bytes)
        } else await restoreFile(reader,row,data=>fs.writeFileSync(fd,data))
        fs.fsyncSync(fd)
      } finally {fs.closeSync(fd)}
      prepared=fs.lstatSync(temp)
      if(dest) {
        checkedRoot(path.dirname(dest))
        fs.linkSync(temp,dest)
      } else {
        // Private tree: the parent publishes its directory in one operation.
        if(!prepared.isFile()||prepared.size!==row.size)throw Error('恢复期间工作文件已变化')
        keep=true
      }
    } finally {if(!keep)fs.unlinkSync(temp)}
    parentPort.postMessage(dest?stamp(published(dest,prepared,row.size)):{stamp:stamp(prepared),ino:prepared.ino,dev:prepared.dev})
  })
}
// SQL ranges have no source file to reflink. On NTFS, enable compression on
// one empty staging directory before any writer opens a file. Publishing the
// temporary inode preserves compression without touching existing files.
async function stagingDir(runtime,size) {
  checkedRoot(runtime)
  // Avoid process startup for less than one NTFS compression unit of data.
  if(process.platform!=='win32'||!process.env.SystemRoot||size<65536)return runtime
  const dir=fs.mkdtempSync(path.join(runtime,'checkout-'))
  const compact=path.join(process.env.SystemRoot,'System32','compact.exe')
  // No recursion, wildcards or shell. Unsupported volumes and disabled
  // compression still use the same exclusive writes and verification.
  await new Promise(resolve=>{
    require('node:child_process').execFile(compact,['/C','/Q','.'],{cwd:dir,windowsHide:true,timeout:5000},()=>resolve())
  })
  return dir
}
// On Windows a directory rename fails if the target already exists. Build a
// missing session tree privately, inheriting NTFS compression. Shared blobs
// and interrupted checkouts still need exclusive publication per file.
function privateTree(staging,side) {
  const root=fs.mkdtempSync(path.join(staging,'side-'))
  const dirs=new Set([root]),entries=new Map()
  function ensure(dir) {
    if(dirs.has(dir))return
    ensure(path.dirname(dir))
    fs.mkdirSync(dir)
    dirs.add(dir)
  }
  function unchanged(temp,row) {
    const st=fs.lstatSync(temp,{throwIfNoEntry:false})
    return st?.isFile()&&st.dev===row.dev&&st.ino===row.ino&&stamp(st)===row.stamp
  }
  let published=false
  return {
    add(dest,row) {
      const temp=path.join(root,dest.slice(side.length+1))
      ensure(path.dirname(temp))
      entries.set(temp,row)
      return temp
    },
    publish() {
      let count=0
      for(const dir of dirs) {
        checkedRoot(dir)
        count+=fs.readdirSync(dir).length
      }
      if(count!==entries.size+dirs.size-1)throw Error('恢复期间附属目录已变化')
      for(const [temp,row] of entries)if(!unchanged(temp,row))throw Error('恢复期间工作文件已变化')
      checkedRoot(path.dirname(side))
      if(fs.lstatSync(side,{throwIfNoEntry:false}))throw Error('临时目录已存在，拒绝覆盖')
      fs.renameSync(root,side)
      published=true
    },
    discard() {
      if(published)return
      // A failed checkout owns only its verified files, never unexpected entries.
      for(const [temp,row] of entries)if(unchanged(temp,row))fs.unlinkSync(temp)
      for(const dir of [...dirs].reverse()) {
        try {fs.rmdirSync(dir)} catch(error) {
          if(error.code!=='ENOTEMPTY'&&error.code!=='ENOENT')throw error
        }
      }
    }
  }
}
// Publish the main journal last. A retry may reuse already verified sidecars
// after a crash, but never replaces an uncommitted working file.
async function checkout(db,options,id,syncError) {
  id=uuid(id)
  const source=db._sql.get`SELECT * FROM sources WHERE id=${id}`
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
  const files=db._sql.all`SELECT * FROM files WHERE chat=${id} ORDER BY (sid IS ${id}),size DESC,id`
  let total=0
  for(const row of files) {
    if(!Number.isSafeInteger(row.size)||row.size<0)throw Error('恢复文件大小无效')
    total+=row.size
  }
  const main=files.pop()
  if(main?.sid!==id || location(options,file,main.name)!==file)throw Error('缺少主日志')
  const runtime=path.join(options.dataDir,'runtime')
  const read=db._range.bind(db),record=JSON.parse(source.row_json)
  // NTFS compresses a large journal serially at flush time. Keep the durable
  // SQL blocks compressed and use an ordinary working file on the bulk path.
  const largeJournal=main.size>=4*chunk
  const staging=await stagingDir(runtime,largeJournal?total-main.size:total)
  const workers=[]
  function lane() {
    let worker,replies
    return async job=>{
      if(!worker) {
        worker=new Worker(__filename,{workerData:{conversationSidecars:true,file:options.file}})
        replies=on(worker,'message',{close:['exit']})
        workers.push(async()=>{
          worker.postMessage(null)
          while(!(await replies.next()).done){} // Drain any outstanding range on failure.
        })
      }
      worker.postMessage(job,job.bytes?[job.bytes.buffer]:[])
      const reply=await replies.next()
      if(reply.done)throw Error('文件恢复线程意外退出')
      return reply.value[0]
    }
  }
  // A single budget covers independent main ranges and sidecar writers. Keep
  // small checkouts in-process and start workers lazily on interrupted retries.
  const limit=Math.min(24,require('node:os').availableParallelism())
  const bulk=limit>1&&(files.length>=128||total>=4*chunk)
  const count=bulk&&main.size>chunk?Math.min(Math.ceil(main.size/chunk),limit-Math.min(files.length,Math.floor(limit/2))):0
  const readers=Array.from({length:count},lane)
  const writers=Math.min(files.length,bulk?limit-count:4)
  const side=file.slice(0,-6)
  let next=0,failure,tree
  async function restoreSidecars(write) {
    try {
      while(!failure&&next<files.length) {
        const row=files[next++],dest=location(options,file,row.name)
        if(dest===file)throw Error('附属文件不能覆盖主日志')
        const staged=tree&&dest.startsWith(side+path.sep)
        const existing=!staged&&fs.lstatSync(dest,{throwIfNoEntry:false})
        if(existing) {
          if(existing.size!==row.size||hash(readClosed(dest))!==row.digest)throw Error('临时文件有未归档更改，拒绝覆盖')
          row.stamp=stamp(existing)
          continue
        }
        const temp=staged?tree.add(dest,row):path.join(staging,randomUUID()+'.partial')
        if(write) {
          // Tiny ranges fit in a single SQLite page. Avoid opening a separate
          // database per worker for a tree of mostly empty text attachments.
          const bytes=row.size<=4096?read(row.id,0,row.size):undefined
          if(staged)Object.assign(row,await write({temp,bytes,row}))
          else row.stamp=await write({temp,dest,bytes,row})
        } else {
          const fd=await fs.promises.open(temp,'wx')
          let prepared
          try {
            try {await restoreFile(read,row,data=>fd.writeFile(data));await fd.sync()} finally {await fd.close()}
            prepared=fs.lstatSync(temp)
            checkedRoot(path.dirname(dest))
            await fs.promises.link(temp,dest)
          } finally {fs.unlinkSync(temp)}
          row.stamp=stamp(published(dest,prepared,row.size))
        }
      }
    } catch(error) {failure??=error}
  }
  const temp=path.join(largeJournal?runtime:staging,randomUUID()+'.partial')
  let created=false,prepared
  async function prepareMain() {
    try {
      const fd=await fs.promises.open(temp,'wx')
      created=true
      try {await restoreFile(read,main,data=>fd.writeFile(data),readers);await fd.sync()} finally {await fd.close()}
      const time=JSON.parse(source.stamp)[1]/1000
      fs.utimesSync(temp,time,time)
      prepared=fs.lstatSync(temp)
    } catch(error) {failure??=error}
  }
  try {
    if(staging!==runtime)checkedRoot(staging)
    if(bulk&&process.platform==='win32'&&files.some(row=>row.name.startsWith('files/'))&&!fs.lstatSync(side,{throwIfNoEntry:false}))
      tree=privateTree(staging,side)
    // Reuse the journal readers and their SQL snapshots for the rest of the
    // tree once all ordered ranges have drained. Never exceed the same budget.
    const journal=prepareMain().then(()=>Promise.all(readers.map(restoreSidecars)))
    await Promise.all([journal,...Array.from({length:writers},()=>restoreSidecars(bulk?lane():null))])
    const closed=await Promise.allSettled(workers.map(close=>close()))
    if(failure)throw failure
    for(const result of closed)if(result.status==='rejected')throw result.reason
    tree?.publish()
    checkedRoot(path.dirname(file))
    if(stamp(fs.lstatSync(temp))!==stamp(prepared))throw Error('恢复期间工作文件已变化')
    await fs.promises.link(temp,file)
    fs.unlinkSync(temp);created=false
    const stat=published(file,prepared,main.size)
    main.stamp=stamp(stat)
    record.changed=stat.ctimeMs
    record.row.updated=stat.mtimeMs
    // Never adopt a late stat from a sidecar modified while the main was being
    // prepared. Preserve references and only advance stamps after publication.
    files.push(main)
    db._transaction(()=>{
      for(const row of files)db._sql.run`UPDATE file_state SET stamp=${row.stamp} WHERE file=${row.id}`
      db._sql.run`UPDATE sources SET stamp=${main.stamp},row_json=${JSON.stringify(record)} WHERE id=${id}`
    })
    return file
  } finally {
    if(created)fs.unlinkSync(temp)
    tree?.discard()
    // A failed writer or unexpected file must survive. Never recursively
    // remove staging or mask the original verification/publication error.
    if(staging!==runtime) {
      try {fs.rmdirSync(staging)} catch(error) {
        if(error.code!=='ENOTEMPTY'&&error.code!=='ENOENT')throw error
      }
    }
  }
}
// A shutdown can interrupt a sweep even halfway through a large journal.
// Compare the working bytes with verified blocks, then check the whole digest.
function verifiedCopy(db,dest,row,cancelled) {
  if(row.size<=chunk)return hash(readClosed(dest))===row.digest && hash(db._range(row.id,0,row.size))===row.digest
  return withClosed(dest,size=>{
    if(size!==row.size)return false
    const digest=createHash('sha256'),buffer=Buffer.allocUnsafe(chunk)
    const fd=fs.openSync(dest,'r')
    try {
      for(let pos=0;pos<size;pos+=chunk) {
        if(cancelled?.())return
        const length=Math.min(size-pos,chunk)
        let n=0
        while(n<length) {
          const read=fs.readSync(fd,buffer,n,length-n)
          if(!read)return false
          n+=read
        }
        const part=buffer.subarray(0,length)
        if(!part.equals(db._range(row.id,pos,length)))return false
        digest.update(part)
      }
      return digest.digest('hex')===row.digest
    } finally {fs.closeSync(fd)}
  })
}
// Run only after the owning process exited and a final checkpoint succeeded.
// Never sweep an entire directory: unexpected files and unknown blobs survive.
function retire(db,options,id,removeBlobs=false,cancelled) {
  const source=db._sql.get`SELECT * FROM sources WHERE id=${uuid(id)}`
  if(!source)return
  const file=source.file
  relative(options.sessionDir,file)
  const plan=[]
  for(const row of db._sql.all`SELECT f.*,s.stamp FROM files f JOIN file_state s ON s.file=f.id WHERE f.chat=${id}`) {
    if(cancelled?.())return
    const blob=row.name.startsWith('blobs/')
    if(blob&&!removeBlobs)continue
    const dest=location(options,file,row.name)
    const st=fs.lstatSync(dest,{throwIfNoEntry:false})
    if(!st)continue
    if(stamp(st)!==row.stamp&&!blob)throw Error('归档后工作文件已变化')
    const matches=verifiedCopy(db,dest,row,cancelled)
    if(matches===undefined)return
    if(!matches)throw Error('归档校验失败，已保留工作副本')
    plan.push({dest,stamp:stamp(st)})
  }
  // Remove the main journal first. If interrupted, checkout will restore it last.
  plan.sort((a,b)=>Number(b.dest===file)-Number(a.dest===file))
  const dirs=new Set()
  for(const item of plan) {
    // Once the main file is gone, checkout can finish any partial reclamation.
    if(cancelled?.())return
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
function collectBlobs(db,options,cancelled) {
  const dir=path.join(options.dataDir,'runtime','blobs')
  for(const name of fs.readdirSync(dir)) {
    if(cancelled?.())return
    const digest=name.match(/^([a-f0-9]{64})(?:\.[a-z0-9]+)?$/i)?.[1]
    if(!digest)continue
    const row=db._sql.get`SELECT id,size,digest FROM files WHERE name=${'blobs/'+digest} AND digest=${digest} LIMIT 1`
    if(!row)continue
    const dest=path.join(dir,name)
    if(verifiedCopy(db,dest,row,cancelled) && !cancelled?.())fs.unlinkSync(dest)
  }
}
module.exports={openPrimary,checkout,retire,collectBlobs,relative,location,leases}
