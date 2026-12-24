'use strict'
// Disposable checkout/restore harness. The storage primitives are shared with Forge.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const {ConversationStore}=require('../../backend/conversation-store.cjs')
const {randomUUID}=require('node:crypto')
const {capture,materialize,hash,uuid}=require('./bundle.cjs')
function projectKey(value) { return value===null ? null : uuid(value) }
function isolated(base) {
  const root = fs.realpathSync(base)
  if (path.relative(fs.realpathSync(os.tmpdir()),path.dirname(root)) || !/^forge-session-lab-[\w-]+$/.test(path.basename(root))) throw Error('仅允许临时实验目录')
  return root
}
function dirInside(root,name) {
  const dest = path.join(root,name)
  if (!fs.existsSync(dest)) fs.mkdirSync(dest)
  if (!fs.lstatSync(dest).isDirectory() || path.relative(fs.realpathSync(dest),dest)) throw Error('拒绝使用链接目录')
  return dest
}
const check = (ok,reason) => { if (!ok) throw Error(reason) }
class SessionLab extends ConversationStore {
  #root
  #runtime
  constructor(base, filename='conversations.sqlite') {
    const root=isolated(base)
    check(/^(conversations|backup-[a-f0-9-]{36})\.sqlite$/.test(filename),'非法实验库名')
    const file=path.join(root,filename)
    check(filename==='conversations.sqlite'||fs.existsSync(file),'备份不存在')
    super(file)
    this.#root=root
    this.#runtime=dirInside(root,'runtime')
  }
  // Exercise migration with isolated copies in inbox/<UUID>/{files,blobs} only.
  // The caller supplies membership. Never infer it from cwd or a display name.
  importBatch(manifest) {
    check(Array.isArray(manifest) && manifest.length,'缺少导入清单')
    const inbox=path.join(this.#root,'inbox')
    return this._transaction(()=>manifest.map(({id,project=null,updated})=>{
      id=uuid(id)
      this._idle(id)
      check(Number.isSafeInteger(updated) && updated>=0,'缺少原始更新时间')
      check(!this.get(id),'禁止覆盖已有对话')
      const source=path.join(inbox,id)
      check(!path.relative(source,fs.realpathSync(source)),'导入目录不可使用链接')
      const entries=capture(path.join(source,'files'),id,path.join(source,'blobs'))
      const {title,cwd,kind}=entries[0].journal
      check(kind==='session','不能把子代理作为主对话导入')
      const size=entries.reduce((n,f)=>n+f.bytes.length,0)
      this._sql.run`INSERT INTO chats VALUES(${id},${projectKey(project)},${title},${cwd},${randomUUID()},${updated},${size})`
      for (const entry of entries) this._saveFile(id,entry)
      for (const restored of this._files(id)) void restored
      return this.get(id)
    }))
  }
  // Leases survive crashes. An incomplete checkout is never silently overwritten or committed.
  checkout(id,{create=false,project=null,overrideCwd}={}) {
    id=uuid(id)
    if (overrideCwd!==undefined) {
      const rel=path.relative(this.#root,fs.realpathSync(overrideCwd))
      check(!create && path.isAbsolute(overrideCwd) && !path.isAbsolute(rel) && !rel.startsWith('..') && fs.statSync(overrideCwd).isDirectory(),'需指定实验区内的恢复工作目录')
    }
    const ticket=randomUUID()
    const active=this._transaction(()=>{
      this._idle(id)
      const row=this.get(id)
      check(create ? !row : row,create?'UUID 已存在':'会话不存在')
      this._sql.run`INSERT INTO checkouts VALUES(${id},${ticket},${row?row.project:projectKey(project)},${row?.revision??null})`
      return !!row
    })
    const work=path.join(this.#runtime,ticket)
    try {
      fs.mkdirSync(work)
      const dir=dirInside(work,'files'), blobDir=dirInside(work,'blobs')
      if (active) materialize(this._files(id),work,overrideCwd)
      return {id,ticket,dir,blobDir,resume:active}
    } catch(e) {
      this._sql.run`DELETE FROM checkouts WHERE ticket=${ticket}`
      throw e
    }
  }
  // Checkpoint on a settled turn while the engine still owns the working copy.
  // Release and clean it only after the child exits and a final save succeeds.
  checkpoint(ticket) { return this.#save(ticket,false) }
  checkin(ticket) { return this.#save(ticket,true) }
  #save(ticket,release) {
    ticket=uuid(ticket)
    const work=path.join(this.#runtime,ticket), sql=this._sql
    const lease=sql.get`SELECT * FROM checkouts WHERE ticket=${ticket}`
    check(lease,'工作副本已失效')
    const {id,project,revision}=lease
    const entries=capture(path.join(work,'files'),id,path.join(work,'blobs'))
    const {cwd,title}=entries[0].journal
    check(entries[0].journal.kind==='session','不能把子代理作为主对话保存')
    const total=entries.reduce((n,f)=>n+f.bytes.length,0)
    const result=this._transaction(()=>{
      check(sql.get`SELECT 1 FROM checkouts WHERE ticket=${ticket}` && (this.get(id)?.revision??null)===revision,'工作副本冲突')
      const prior=sql.all`SELECT name,digest FROM files WHERE chat=${id}`
      const files=new Map(entries.map(e=>[e.name,e]))
      check(prior.every(f=>files.has(f.name)),'工作副本缺少已保存的文件')
      if (prior.length!==entries.length || prior.some(f=>hash(files.get(f.name).bytes)!==f.digest)) {
        sql.run`INSERT INTO chats VALUES(${id},${project},${title},${cwd},${randomUUID()},${Date.now()},${total}) ON CONFLICT(id) DO UPDATE SET title=excluded.title,cwd=excluded.cwd,revision=excluded.revision,updated=excluded.updated,raw_bytes=excluded.raw_bytes`
        for (const entry of entries) this._saveFile(id,entry)
        this._collect()
      }
      const saved=this.get(id)
      if (release) sql.run`DELETE FROM checkouts WHERE ticket=${ticket}`
      else sql.run`UPDATE checkouts SET revision=${saved.revision} WHERE ticket=${ticket}`
      return saved
    })
    if (!release) return result
    try { fs.rmSync(work,{recursive:true,maxRetries:3}) }
    catch { result.cleanupPending=ticket }
    return result
  }
  backup() {
    check(!this.pending().length,'存在未归档工作副本')
    const name=`backup-${randomUUID()}.sqlite`
    this._db.prepare('VACUUM INTO ?').run(path.join(this.#root,name))
    const snapshot=new SessionLab(this.#root,name)
    try {
      check(!snapshot.pending().length,'快照期间出现新工作副本')
      snapshot.verify()
    } finally { snapshot.close() }
    return name
  }
}
module.exports={SessionLab}
