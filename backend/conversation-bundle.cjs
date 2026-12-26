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
function readClosed(file) {
  const stat = fs.lstatSync(file, {bigint:true})
  if (!stat.isFile() || path.relative(file,fs.realpathSync(file))) throw Error('会话文件含符号链接或不是普通文件')
  const data = fs.readFileSync(file)
  const current = fs.lstatSync(file, {bigint:true})
  if (['ino','size','ctimeNs','mtimeNs'].some(k=>stat[k]!==current[k]) || BigInt(data.length)!==stat.size) throw Error('会话写入尚未结束')
  return data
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
function captureJournal(file,id,blobDir,previous=new Map(),fork) {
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
    entries.push({name,prior:old,stamp:current})
    return true
  }
  function visit(name, ledger=false) {
    safeName(name)
    const full = path.join(dir,name), stat = fs.lstatSync(full)
    if (stat.isDirectory()) {
      for (const item of fs.readdirSync(full)) visit(`${name}/${item}`)
      return
    }
    const key='files/'+name
    if (reuse(key,stat)) return
    const bytes = fork && ledger ? fork.readLedger(full) : readClosed(full)
    if (previous.get(key)?.size===bytes.length && reuse(key,stat,hash(bytes))) return
    const journal = ledger ? inspectJournal(bytes) : null
    if (journal) {
      const advisor=/^__advisor(?:\..+)?\.jsonl$/.test(path.basename(name))
      if (entries.length && journal.kind!=='task' && !advisor) throw Error('非任务会话不能作为子代理归档')
      remember(journal.id)
    }
    const images=journal?imageRefs(bytes):[]
    for (const digest of images) refs.add(digest)
    entries.push({name:key,bytes,journal,stamp:stamp(stat),refs:images})
  }
  if(fork) {
    remember(fork.journal.id)
    const images=imageRefs(fork.bytes)
    for(const digest of images)refs.add(digest)
    entries.push({bytes:fork.bytes,journal:fork.journal,refs:images})
  } else visit(main,true)
  if (uuid(entries[0]?.journal?.id??entries[0]?.prior?.sid)!==uuid(id)) throw Error('主日志 UUID 不符')
  // Only direct <agent>.jsonl siblings are task journals. Other subdirectories
  // contain ordinary attachments, possibly also named *.jsonl.
  function artifacts(parent) {
    const items = fs.readdirSync(path.join(dir,parent),{withFileTypes:true})
    const agents = new Set(items.filter(f=>f.isFile() && f.name!=='changes.jsonl' && f.name.endsWith('.jsonl')).map(f=>f.name.slice(0,-6)))
    for (const f of items) {
      const name = `${parent}/${f.name}`
      if (f.isDirectory() && agents.has(f.name)) artifacts(name)
      else visit(name, f.isFile() && agents.has(f.name.slice(0,-6)) && f.name.endsWith('.jsonl'))
    }
  }
  const side=fs.lstatSync(path.join(dir,stem),{throwIfNoEntry:false})
  if (side && !side.isDirectory()) throw Error('附属目录无效')
  if (side) artifacts(stem)
  for (const digest of refs) {
    if (!blobDir) throw Error('缺少会话图片目录')
    const blob=path.join(blobDir,digest), stat=fs.lstatSync(blob)
    if (reuse('blobs/'+digest,stat)) continue
    const bytes = readClosed(blob)
    if (hash(bytes)!==digest) throw Error('图片摘要不匹配')
    if (reuse('blobs/'+digest,stat,digest)) continue
    entries.push({name:'blobs/'+digest,bytes,stamp:stamp(stat),refs:[]})
  }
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
module.exports = {capture,captureJournal,materialize,hash,uuid,stamp,safeName,readClosed,imageRefs}
