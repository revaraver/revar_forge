'use strict'
// Closed OMP v3 journals only. Never follow links or enumerate the agent profile.
const fs = require('node:fs')
const path = require('node:path')
const {createHash} = require('node:crypto')
const {inspectJournal} = require('./conversation-journal.cjs')
const hash = data => createHash('sha256').update(data).digest('hex')
function uuid(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) throw Error('无效的 UUID')
  return value.toLowerCase()
}
function safeName(name) {
  if (!name || name.split('/').some(part => !part || /[. ]$|[\x00-\x1f\\:*?"<>|]/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) throw Error('无效的归档路径')
  return name
}
function withClosed(file, read) {
  const stat = fs.lstatSync(file, {bigint:true})
  if (!stat.isFile() || path.relative(file,fs.realpathSync(file))) throw Error('会话文件含符号链接或不是普通文件')
  const data = read(Number(stat.size))
  const current = fs.lstatSync(file, {bigint:true})
  if (['ino','size','ctimeNs','mtimeNs'].some(k=>stat[k]!==current[k])) throw Error('会话写入尚未结束')
  return data
}
function readClosed(file) {
  return withClosed(file,size=>{
    const bytes=fs.readFileSync(file)
    if(bytes.length!==size)throw Error('会话写入尚未结束')
    return bytes
  })
}
// Read the old bytes once, keeping only a bounded scratch buffer. Branch the
// hash state at the archived length to obtain both exact file digests.
function readAppend(file,old,expectedSize) {
  return withClosed(file,size=>{
    if(size!==expectedSize)throw Error('会话写入尚未结束')
    const fd=fs.openSync(file,'r')
    try {
      const digest=createHash('sha256'), scratch=Buffer.allocUnsafe(Math.min(old.size,1024*1024))
      let lines=0, last
      for(let pos=0;pos<old.size;) {
        const n=fs.readSync(fd,scratch,0,Math.min(scratch.length,old.size-pos))
        if(!n)throw Error('会话写入尚未结束')
        const chunk=scratch.subarray(0,n)
        digest.update(chunk)
        if(size>old.size)for(let i=chunk.indexOf(10);i>=0;i=chunk.indexOf(10,i+1))lines++
        last=chunk[n-1]
        pos+=n
      }
      if(size===old.size)return {digest:digest.digest('hex')}
      if(last!==10 || digest.copy().digest('hex')!==old.digest)return null
      const bytes=Buffer.allocUnsafe(size-old.size)
      for(let pos=0;pos<bytes.length;) {
        const n=fs.readSync(fd,bytes,pos,bytes.length-pos)
        if(!n)throw Error('会话写入尚未结束')
        pos+=n
      }
      return {bytes,lines,digest:digest.update(bytes).digest('hex')}
    } finally { fs.closeSync(fd) }
  })
}
function capture(dir, id, blobDir) {
  const roots = fs.readdirSync(dir,{withFileTypes:true})
  const files = roots.filter(r=>r.isFile() && r.name.endsWith('.jsonl'))
  if (files.length!==1) throw Error('临时工作区应恰有一份主日志')
  const main = files[0].name, stem = main.slice(0,-6)
  if (roots.some(r=>r.name!==main && !(r.isDirectory() && r.name===stem))) throw Error('发现未归属的会话文件')
  return captureJournal(path.join(dir,main),id,blobDir)
}
const stamp = stat => JSON.stringify([stat.size,stat.mtimeMs,stat.ctimeMs])
function imageRefs(bytes) {
  if(!bytes.includes('blob:sha256:'))return []
  return Array.from(bytes.toString('utf8').matchAll(/"data"\s*:\s*"(?:data:[^;,]+;base64,)?blob:sha256:([0-9a-f]{64})"/g),m=>m[1])
}
// Only direct <agent>.jsonl siblings are task journals. Other subdirectories
// contain ordinary attachments, possibly also named *.jsonl. Validate each
// component once before extending the already checked parent paths.
function* artifacts(dir,parent,tasks) {
  const items=fs.readdirSync(dir,{withFileTypes:true})
  const agents=new Set()
  if(tasks)for(const f of items) {
    if(f.isFile() && f.name!=='changes.jsonl' && f.name.endsWith('.jsonl'))agents.add(f.name.slice(0,-6))
  }
  for(const f of items) {
    const part=safeName(f.name), name=parent+'/'+part, full=dir+path.sep+part
    if(f.isDirectory()) {
      // The iterator may have yielded since readdir. Recheck before descending.
      if(!fs.lstatSync(full).isDirectory())throw Error('附属目录无效')
      yield* artifacts(full,name,agents.has(part))
    } else {
      if(!f.isFile())throw Error('会话文件含符号链接或不是普通文件')
      yield {name,full,ledger:tasks && part!=='changes.jsonl' && part.endsWith('.jsonl')}
    }
  }
}
function prepareCapture(file,id,blobDir,previous,fork,mainStat) {
  const dir=path.dirname(file),main=path.basename(file),stem=main.slice(0,-6)
  const entries = [], refs = new Set(), seen = new Set()
  function remember(sid) {
    const key=uuid(sid)
    if (seen.has(key)) throw Error('重复的会话 UUID')
    seen.add(key)
  }
  function reuse(name,stat,digest) {
    const old=previous.get(name)
    if (!old?.stamp || !stat.isFile()) return false
    const current=stamp(stat)
    // A restored copy has a new ctime. Reuse the tree and blob references
    // only if the stable file matches the archived SHA-256 in full.
    if (old.stamp!==current && (!digest || old.size!==stat.size || old.digest!==digest)) return false
    if (old.sid) remember(old.sid)
    for (const ref of old.refs) refs.add(ref)
    // A checkpoint only needs the main entry and changes. A fork needs all files.
    if(!mainStat || !entries.length || old.stamp!==current)entries.push({name,prior:old,stamp:current})
    return true
  }
  function visit({name,full,ledger},stat) {
    const key='files/'+name,old=previous.get(key)
    if (reuse(key,stat)) return
    if (ledger && !fork && old?.sid && old.stamp && old.hasEvent && stat.size>=old.size) {
      const delta=readAppend(full,old,stat.size)
      if (delta && !delta.bytes && reuse(key,stat,delta.digest)) return
      if (delta?.bytes) {
        const parsed=inspectJournal(delta.bytes,{prefix:{lines:delta.lines,hasEvent:old.hasEvent}})
        if (parsed) {
          remember(old.sid)
          const images=old.refs.concat(imageRefs(delta.bytes))
          for(const digest of images)refs.add(digest)
          entries.push({name:key,bytes:delta.bytes,digest:delta.digest,append:{...parsed,old},stamp:stamp(stat),refs:images})
          return
        }
      }
    }
    const bytes = fork && ledger ? fork.readLedger(full) : readClosed(full)
    const digest=old?.size===bytes.length?hash(bytes):undefined
    if (digest && reuse(key,stat,digest)) return
    const journal = ledger ? inspectJournal(bytes) : null
    if (journal) {
      const advisor=/^__advisor(?:\..+)?\.jsonl$/.test(path.basename(name))
      if (entries.length && journal.kind!=='task' && !advisor) throw Error('非任务会话不能作为子代理归档')
      remember(journal.id)
    }
    const images=journal?imageRefs(bytes):[]
    for (const digest of images) refs.add(digest)
    entries.push({name:key,bytes,digest,journal,stamp:stamp(stat),refs:images})
  }
  if(fork) {
    remember(fork.journal.id)
    const images=imageRefs(fork.bytes)
    for(const digest of images)refs.add(digest)
    entries.push({bytes:fork.bytes,journal:fork.journal,refs:images})
  } else visit({name:safeName(main),full:file,ledger:true},mainStat??fs.lstatSync(file))
  if (uuid(entries[0]?.journal?.id??entries[0]?.prior?.sid??entries[0]?.append?.old.sid)!==uuid(id)) throw Error('主日志 UUID 不符')
  const root=path.join(dir,safeName(stem)),side=fs.lstatSync(root,{throwIfNoEntry:false})
  if (side && !side.isDirectory()) throw Error('附属目录无效')
  function* blobs() {
    if(refs.size && !blobDir)throw Error('缺少会话图片目录')
    for(const digest of refs)yield {full:path.join(blobDir,digest),digest}
  }
  function visitBlob({full,digest},stat) {
    const name='blobs/'+digest
    if (reuse(name,stat)) return
    const bytes = readClosed(full)
    if (hash(bytes)!==digest) throw Error('图片摘要不匹配')
    if (!reuse(name,stat,digest))entries.push({name,bytes,stamp:stamp(stat),refs:[]})
  }
  return {entries,files:side?artifacts(root,stem,true):[],visit,blobs:blobs(),visitBlob}
}
function captureJournal(file,id,blobDir,previous=new Map(),fork) {
  const {entries,files,visit,blobs,visitBlob}=prepareCapture(file,id,blobDir,previous,fork)
  for(const item of files)visit(item,fs.lstatSync(item.full))
  for(const item of blobs)visitBlob(item,fs.lstatSync(item.full))
  return entries
}
// Overlap directory enumeration with at most 24 metadata reads. Consume in
// directory order on the single writer, before resolving child image references.
async function scan(items,visit) {
  const pending=[]
  function consume({item,stat,error}) {
    if(error)throw error
    visit(item,stat)
  }
  try {
    for(const item of items) {
      pending.push(fs.promises.lstat(item.full).then(stat=>({item,stat}),error=>({error})))
      if(pending.length===24)consume(await pending.shift())
    }
    while(pending.length)consume(await pending.shift())
  } finally {
    if(pending.length)await Promise.all(pending)
  }
}
async function captureCheckpoint(file,id,blobDir,previous,stat) {
  const {entries,files,visit,blobs,visitBlob}=prepareCapture(file,id,blobDir,previous,null,stat)
  await scan(files,visit)
  await scan(blobs,visitBlob)
  return entries
}
function rebaseHeader(bytes,cwd) {
  let from=bytes.subarray(0,3).equals(Buffer.from('\ufeff')) ? 3 : 0
  for (let i=0;i<2;i++) {
    const lf=bytes.indexOf(10,from)
    const end=lf<0?bytes.length:lf
    const header=JSON.parse(bytes.toString('utf8',from,end))
    if (header.type==='session') {
      const tail=bytes[end-1]===13?end-1:end
      return Buffer.concat([bytes.subarray(0,from),Buffer.from(JSON.stringify({...header,cwd})),bytes.subarray(tail)])
    }
    from=end+1
  }
  throw Error('找不到工作目录信息')
}
function materialize(entries, stage, overrideCwd) {
  for (const {name,bytes} of entries) {
    if (!/^(files\/|blobs\/[a-f0-9]{64}$)/.test(safeName(name))) throw Error('未知的归档文件类型')
    const file = path.join(stage,name)
    fs.mkdirSync(path.dirname(file),{recursive:true})
    const main = /^files\/[^/]+\.jsonl$/.test(name)
    fs.writeFileSync(file,main && overrideCwd ? rebaseHeader(bytes,overrideCwd) : bytes,{flag:'wx',flush:true,mode:0o600})
  }
}
module.exports = {capture,captureJournal,captureCheckpoint,materialize,hash,uuid,stamp,safeName,readClosed,withClosed,imageRefs}
