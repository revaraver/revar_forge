'use strict'
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomUUID } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')

const defaultRoot = process.platform === 'win32' && fs.existsSync('D:/git')
  ? path.resolve('D:/git/Revar-Projects') : path.join(process.env.LOCALAPPDATA || os.homedir(), 'Revar-Projects')
const now = () => new Date().toISOString()
const key = file => process.platform === 'win32' ? file.toLowerCase() : file
function inside(base, file) {
  const rel = path.relative(base, file)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}
function check(ok, message) { if (!ok) throw Error(message) }
function text(value, max = 200) {
  check(typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0'), '请提供有效的非空文本')
  return value.trim()
}
function segment(value) {
  const s = text(value, 100)
  check(!/[\\/:*?"<>|\x00-\x1f]|\.$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)|^\./i.test(s), '无效目录名 ' + s)
  return s
}
function identifier(id) {
  check(typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id), '需要 1–64 位小写字母、数字、短横或下划线组成的 ID')
  return segment(id)
}
function strings(values, paths = false) {
  check(Array.isArray(values), '需要字符串数组')
  return [...new Set(values.map(item => {
    const value = text(item, paths ? 1024 : 100)
    return paths ? value.split(/[\\/]/).map(s => s.startsWith('.') && /^\.[\w-]+$/.test(s) ? s : segment(s)).join('/') : value
  }))]
}
function absolute(file) {
  check(typeof file === 'string' && path.isAbsolute(file) && !/^[\\/]{2}/.test(file), '项目路径必须是本机绝对路径')
  return path.resolve(file)
}
function real(file) { return fs.realpathSync.native(absolute(file)) }
function readRow(row) { return row && JSON.parse(row.doc) }
function readProject(db, id) {
  const project = readRow(db.prepare('SELECT doc FROM projects WHERE id=?').get(identifier(id)))
  check(project, '项目未登记 ' + id)
  return project
}
function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) { db.exec('ROLLBACK'); throw error }
}
function open(root, write) {
  const dir = path.join(root, '.revar'), file = path.join(dir, 'projects.db')
  if (!write && !fs.existsSync(file)) return null
  if (write) fs.mkdirSync(root, { recursive: true })
  check(key(real(root))===key(root),'项目库路径不可经过目录联接或符号链接')
  if (write) fs.mkdirSync(dir, { recursive: true })
  check(!fs.lstatSync(dir).isSymbolicLink() && !fs.lstatSync(file, {throwIfNoEntry:false})?.isSymbolicLink(), '项目库不可使用目录联接或符号链接')
  const db = new DatabaseSync(file, { readOnly: !write })
  try {
    db.exec('PRAGMA busy_timeout=5000')
    if (write) db.exec(`
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, location TEXT NOT NULL UNIQUE, doc TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, id TEXT NOT NULL, at TEXT NOT NULL, action TEXT NOT NULL, sid TEXT, detail TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS project_events ON events(id,seq);
      CREATE INDEX IF NOT EXISTS session_events ON events(sid,id);
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, pid INTEGER NOT NULL);`)
    return db
  } catch (error) { db.close(); throw error }
}
function withPresence(project) { return { ...project, missing: !fs.existsSync(project.path) } }
function all(db) { return db ? db.prepare('SELECT doc FROM projects ORDER BY rowid').all().map(readRow) : [] }
function list(root = defaultRoot) {
  const db = open(root, false)
  try { return all(db).map(withPresence) } finally { db?.close() }
}
function save(db, p, action, sid, detail) {
  p.updatedAt = now()
  db.prepare(`INSERT INTO projects(id,location,doc) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET location=excluded.location,doc=excluded.doc`).run(p.id, key(p.path), JSON.stringify(p))
  db.prepare('INSERT INTO events(id,at,action,sid,detail) VALUES(?,?,?,?,?)').run(p.id,p.updatedAt,action,sid,JSON.stringify(detail))
  return withPresence(p)
}
function available(db, id) {
  const job = db.prepare('SELECT pid FROM jobs WHERE id=?').get(id)
  if (!job) return
  try { process.kill(job.pid, 0) } catch (error) {
    if (error.code !== 'ESRCH') throw error
    db.prepare('DELETE FROM jobs WHERE id=?').run(id)
    return
  }
  throw Error('该项目正在归档，请等待当前任务完成')
}
function defaultPolicy() { return { policy:'local', repo:'', branch:'', include:[], exclude:[], backupAt:null, backupRef:null, lastError:null } }
const metadata = ['name','kind','parentId','tags','description','version','entry','status','source']
const actions = {
  list:['query','status','kind','policy','parentId','missing','current','path'], get:['id'], history:['id'],
  register:['id','path',...metadata], create:['id','folder',...metadata], update:['id','revision','path',...metadata],
  policy:['id','revision','policy','repo','include','exclude'], preview:['id'], archive:['id','revision','note','status','version']
}
function search(db, input, sid) {
  const normalize = value => value.toLowerCase().replaceAll('\\','/')
  const words = normalize(input.query || '').split(/\s+/).filter(Boolean)
  const current = input.current && db ? new Set(db.prepare('SELECT DISTINCT id FROM events WHERE sid=?').all(sid).map(r=>r.id)) : null
  const file = input.path ? absolute(input.path) : null
  const target = file && (fs.existsSync(file) ? real(file) : file)
  const records = all(db)
  const nodes = new Map(records.map(r=>[r.id,r]))
  return records.filter(p => {
    if (current && !current.has(p.id) || target && !inside(p.path,target)) return false
    if (['kind','status','policy','parentId'].some(k=>Object.hasOwn(input,k) && p[k]!==input[k])) return false
    if (!words.length) return true
    const parts = [p.path,p.entry,p.description,p.source,p.status,p.version,p.repo]
    for (let n=p; n; n=nodes.get(n.parentId)) parts.push(n.id,n.name,n.kind,...n.tags)
    const content = normalize(parts.join(' '))
    return words.every(w=>content.includes(w))
  }).map(withPresence).filter(p=>input.missing===undefined || input.missing===p.missing)
    .sort((a,b)=>target ? b.path.length-a.path.length : b.updatedAt.localeCompare(a.updatedAt))
}
function modify(db, root, input, sid) {
  const {action} = input
  const fresh = action === 'register' || action === 'create'
  const id = fresh ? identifier(input.id ?? randomUUID()) : identifier(input.id)
  available(db,id)
  const records = all(db), nodes = new Map(records.map(p=>[p.id,p]))
  const before = nodes.get(id)
  if (fresh) check(!before, '此 ID 已登记 ' + id)
  else check(before && before.revision === input.revision, '找不到记录或版本已变，请先 get 后核对 revision')
  const p = fresh ? {id,createdAt:now(),revision:0,parentId:null,kind:'其他',tags:[],description:'',source:'',entry:'',version:'',status:action==='create'?'开发中':'已登记',archivedAt:null,...defaultPolicy()} : {...before}
  for (const k of metadata) if (Object.hasOwn(input,k)) {
    if (k==='tags') p.tags=strings(input.tags)
    else if (k==='parentId') p.parentId=input.parentId===null ? null : identifier(input.parentId)
    else if (['description','source','entry','version'].includes(k) && input[k]==='') p[k]=''
    else p[k]=text(input[k],['name','kind','status'].includes(k)?120:2048)
  }
  p.name = text(p.name,120)
  for (let parent=p.parentId;parent;parent=nodes.get(parent).parentId) {
    check(parent!==p.id, '父项目关系不能成环')
    check(nodes.has(parent),'父项目未登记 '+parent)
  }
  if (action==='policy') {
    check(['local','snapshot','github'].includes(input.policy),'策略应为 local、snapshot 或 github')
    const policy = {...defaultPolicy(),policy:input.policy,include:strings(input.include??[],true),exclude:strings(input.exclude??[],true)}
    if (policy.policy==='github') {
      check(typeof input.repo==='string' && /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[\w.-]{1,100}$/i.test(input.repo) && !/\/(?:\.|\.\.)$|\.git$/i.test(input.repo),'请指定私有 GitHub 仓库 owner/name')
      check(real(p.path)===p.path && (fs.statSync(p.path).isFile() || policy.include.length),'GitHub 目录备份需明确指定 include 文件或子目录')
      policy.repo=input.repo
      policy.branch='forge-archive/'+id
    } else check(input.repo===undefined,'本地策略不能指定 GitHub 仓库')
    Object.assign(p,policy)
  }
  if (action==='create') {
    const relative = (input.folder ?? `${p.kind}/${p.name}`).split(/[\\/]/).map(segment)
    const folder = path.join(root,...relative)
    check(!records.some(r=>r.parentId===p.parentId && r.name.toLowerCase()===p.name.toLowerCase()),'同级已有同名项目，请先查询')
    let dir=root
    for(const part of relative.slice(0,-1)) {
      dir=path.join(dir,part)
      const stat=fs.lstatSync(dir,{throwIfNoEntry:false})
      if(!stat) fs.mkdirSync(dir)
      else check(stat.isDirectory()&&!stat.isSymbolicLink(),'新项目不能穿过目录链接或文件')
    }
    check(!records.some(r=>key(r.path)===key(folder)),'目录已登记')
    fs.mkdirSync(folder)
    p.path=real(folder)
  } else if (fresh || Object.hasOwn(input,'path')) {
    p.path=real(input.path)
    const info=fs.statSync(p.path)
    check((info.isFile() || info.isDirectory()) && !inside(p.path,root) && !inside(path.join(root,'.revar'),p.path),'不能登记项目库、其上级目录或内部数据')
    const other=records.find(r=>r.id!==id && key(r.path)===key(p.path))
    check(!other,'路径已登记，请使用 '+other?.id)
    if (before && p.path!==before.path) Object.assign(p,defaultPolicy(),{archivedAt:null})
  }
  p.revision++
  return save(db,p,action,sid,{...input,revision:p.revision,path:p.path})
}
function archive(db, root, input, sid) {
  const preview=input.action==='preview'
  const prepare=()=>{
    const p=readProject(db,input.id)
    if (!preview) {
      available(db,p.id)
      check(p.revision===input.revision,'版本已变，请先 get 后核对 revision')
      for (const k of ['version','status']) if (input[k]!==undefined) p[k]=text(input[k])
      if(input.note!==undefined) text(input.note,2000)
      db.prepare('INSERT INTO jobs VALUES(?,?)').run(p.id,process.pid)
    }
    return p
  }
  const p=preview ? prepare() : transaction(db, prepare)
  let snapshot, published, failure
  try {
    check(real(p.path)===p.path,'项目位置已变，请重新核对路径')
    if(p.policy!=='local') {
      const privatePaths=all(db).filter(r=>r.id!==p.id && inside(p.path,r.path)).map(r=>r.path)
      snapshot=require('./snapshot.cjs').snapshot(p,{root,preview,privatePaths})
      check(snapshot.files.length,'备份清单为空，未执行推送')
      if(!preview && p.policy==='github') published=require('./github.cjs').publish(p,snapshot)
    }
  } catch (error) { failure=error }
  if(preview) {
    if(failure) throw failure
    return {project:withPresence(p),snapshot}
  }
  const project=transaction(db,()=>{
    db.prepare('DELETE FROM jobs WHERE id=?').run(p.id)
    p.revision++
    p.lastError=failure ? failure.message.slice(0,600) : null
    if(!failure) {
      p.archivedAt=now()
      if(snapshot){p.backupAt=p.archivedAt;p.backupRef=published?.ref??snapshot.path}
    }
    return save(db,p,failure?'failed':'archive',sid,{note:input.note,status:p.status,version:p.version,policy:p.policy,
      snapshot:snapshot?.path,digest:snapshot?.digest,count:snapshot?.files.length,repo:p.repo,published,error:p.lastError})
  })
  return {project,snapshot,published,ok:!failure}
}
function execute(input,{root=defaultRoot,sid=process.env.COMFY_SESSION_ID||null}={}) {
  check(input && typeof input.action==='string' && Object.hasOwn(actions,input.action),'请选择 list/get/history/register/create/update/policy/preview/archive')
  for(const k of Object.keys(input)) check(k==='action'||actions[input.action].includes(k),'不支持的字段 '+k)
  root=absolute(root)
  const readOnly=['list','get','history','preview'].includes(input.action)
  const db=open(root,!readOnly)
  try {
    if(input.action==='list') return {root,projects:search(db,input,sid)}
    check(db,'尚未登记任何项目')
    if(input.action==='get') return withPresence(readProject(db,input.id))
    if(input.action==='history') {
      readProject(db,input.id)
      return db.prepare('SELECT at,action,sid,detail FROM events WHERE id=? ORDER BY seq DESC').all(input.id).map(r=>({...r,detail:JSON.parse(r.detail)}))
    }
    if(['archive','preview'].includes(input.action)) return archive(db,root,input,sid)
    return transaction(db,()=>modify(db,root,input,sid))
  } finally {db?.close()}
}
module.exports={defaultRoot,execute,list}
