'use strict'
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const {createHash} = require('node:crypto')
const app = path.resolve(__dirname,'..')

// Resolve on demand. History workers and disposable fixtures may have their own home.
function paths(env=process.env, home=os.homedir()) {
  const fixed = env.FORGE_CONFIG_ROOT
  const base = fixed || path.resolve(home, env.PI_CONFIG_DIR || '.omp')
  const profile = fixed ? '' : (env.OMP_PROFILE ?? env.PI_PROFILE ?? '').trim()
  const named = profile && profile !== 'default'
  if (named && (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile) || profile.endsWith('.') || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/.test(profile))) throw Error('无效的 OMP Profile')
  const root = named ? path.join(base,'profiles',profile) : base
  const agent = !fixed && !named && env.PI_CODING_AGENT_DIR ? path.resolve(env.PI_CODING_AGENT_DIR) : path.join(root,'agent')
  const sessions=env.FORGE_SQL_PRIMARY==='1' && env.FORGE_DATA && !named ? path.join(env.FORGE_DATA,'runtime','sessions') : path.join(agent,'sessions')
  return {root,agent,sessions,logs:path.join(root,'logs')}
}

// FOMP 19.6 joins PI_CONFIG_DIR to os.homedir(). A drive-qualified path
// would produce C:\Users\...\D:\... . Only bridge different volumes.
function configName(profile,root) {
  const relative=path.relative(profile,root)
  if(!path.isAbsolute(relative))return relative || '.'
  const id=createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0,16)
  const name=path.join('AppData','Local','revar_forge','fomp-'+id)
  const link=path.join(profile,name)
  if(!fs.lstatSync(link,{throwIfNoEntry:false})) {
    fs.mkdirSync(path.dirname(link),{recursive:true})
    try { fs.symlinkSync(root,link,'junction') } catch(error) { if(error.code!=='EEXIST')throw error }
  }
  if(!fs.lstatSync(link).isSymbolicLink() || path.relative(fs.realpathSync.native(link),fs.realpathSync.native(root))) {
    throw Error('FOMP 目录联接与独立配置不符，已保留原目录 '+link)
  }
  return name
}

// The host keeps the user's OMP profile and search order. Only an engine
// launch receives the pinned policy, private registry and agent selection.
function engineEnv(env=process.env) {
  const out={...env},root=env.FORGE_CONFIG_ROOT
  if(!root)return out
  for(const key of Object.keys(out))if(/^(PI_|OMP_)/i.test(key))delete out[key]
  const key=Object.keys(out).find(k=>k.toUpperCase()==='PATH')||'PATH'
  const base=path.resolve(env.FORGE_OMP,'../../..')
  out[key]=[...new Set([...(out[key]||'').split(path.delimiter),path.dirname(env.FORGE_NODE),base].filter(Boolean))].join(path.delimiter)
  return Object.assign(out,{PI_CONFIG_DIR:configName(env.USERPROFILE||os.homedir(),root),
    PI_NATIVES_DIR:path.join(root,'natives'),PI_CODING_AGENT_DIR:path.join(root,'agent'),
    PI_CONFIG_FILES:path.join(base,'runtime','pinned.yml')})
}

function terminalEnv(env=process.env) {
  const out={...env}
  if(env.FORGE_CONFIG_ROOT)for(const key of Object.keys(out)){
    if(/^(ORBIT_|FORGE_)/i.test(key))delete out[key]
  }
  return out
}

function verify(file,sha256) {
  const fd=fs.openSync(file,'r'), hash=createHash('sha256'), buf=Buffer.allocUnsafe(1024*1024)
  try {
    for(let n;(n=fs.readSync(fd,buf));) hash.update(buf.subarray(0,n))
    if(hash.digest('hex')!==sha256) throw Error('固定版本校验失败，保留原文件 '+file)
  } finally { fs.closeSync(fd) }
}

// The private distribution has its own entry point. Do not infer this mode from
// the presence of an EXE: a damaged distribution must never select a system OMP.
function privateRuntime(base=app, env=process.env) {
  const lock=JSON.parse(fs.readFileSync(path.join(base,'runtime','lock.json'),'utf8'))
  const dir=env.FORGE_PRIVATE_ROOT ?? path.resolve(base,'..','revar_forge-data')
  if(!path.isAbsolute(dir))throw Error('FORGE_PRIVATE_ROOT 必须是绝对路径')
  const storage=path.resolve(dir), home=path.join(storage,'home'), dataDir=path.join(storage,'data')
  const relative=path.relative(base,storage)
  if(!relative || !(path.isAbsolute(relative)||relative==='..'||relative.startsWith('..'+path.sep))) throw Error('独立数据必须放在程序包之外')
  if(!path.relative(home,os.homedir()) && (!env.FORGE_DATA || path.relative(env.FORGE_DATA,dataDir)))throw Error('请使用独立数据目录')
  const ompPath=path.join(base,'runtime','omp','fomp.exe'),node=path.join(base,'runtime','node','node.exe')
  verify(ompPath,lock.sha256)
  verify(node,lock.nodeSha256)
  const config=path.join(base,'runtime','pinned.yml')
  verify(config,lock.policySha256)
  const primary=lock.storage==='sqlite-primary'
  const dirs=paths(primary?{FORGE_SQL_PRIMARY:'1',FORGE_DATA:dataDir}:{},home)
  const work=path.join(storage,'workspace')
  const ext=path.join(base,'runtime','forge-compaction.ts')
  verify(ext,lock.extensionSha256)
  const extensions=path.join(dirs.agent,'extensions')
  for(const d of [dataDir,extensions,work])fs.mkdirSync(d,{recursive:true})
  const target=path.join(extensions,'forge-compaction.ts')
  // Only replace a known, managed previous bundle. Keep user edits and fail explicitly.
  const stamp=path.join(dataDir,'compaction.sha256')
  const previous=fs.existsSync(stamp)?fs.readFileSync(stamp,'utf8'):null
  if(!fs.existsSync(target)||previous!==lock.extensionSha256){
    if(fs.existsSync(target)){
      try{verify(target,lock.extensionSha256)}catch{verify(target,previous)}
    }
    const temp=path.join(dataDir,'compaction-'+process.pid+'.tmp')
    try{fs.copyFileSync(ext,temp);fs.renameSync(temp,target)}finally{fs.rmSync(temp,{force:true})}
    fs.writeFileSync(stamp,lock.extensionSha256)
  }
  verify(target,lock.extensionSha256)
  const seed=(file,value)=>{
    try{fs.writeFileSync(file,JSON.stringify(value),{flag:'wx'})}catch(e){if(e.code!=='EEXIST')throw e}
  }
  seed(path.join(dataDir,'desktop-options.json'),{acceleration:false})
  // Preserve the archive roots inherited from a previous launcher.
  const systemHome=env.USERPROFILE || env.HOME || os.homedir()
  const archive=env.FORGE_AGY_ARCHIVE || path.join(systemHome,'.gemini','antigravity')
  const originalHome=!path.relative(home,systemHome) && path.basename(archive)==='antigravity' && path.basename(path.dirname(archive))==='.gemini'
    ? path.resolve(archive,'../..') : systemHome
  const legacyAgent=env.FORGE_LEGACY_OMP_AGENT || path.join(originalHome,'.omp','agent')
  const update=env=>{
    for(const k of Object.keys(env))if(/^(ORBIT_|FORGE_(DATA|OMP|NODE|PRIVATE_ROOT|JOB_PIPE|CHANGES_PIPE|CHANGE_WORKER|APPROVAL_MODE|FUSE_HOST|FUSE_CAPTAIN|EDITOR_MODE|EDITOR_ARGS|PLUGIN_RUNTIME|SOURCE_ROOT)$|ELECTRON_RUN_AS_NODE$)/i.test(k))delete env[k]
    return Object.assign(env,{FORGE_CONFIG_ROOT:dirs.root,
      FORGE_DATA:dataDir,FORGE_OMP:ompPath,FORGE_NODE:node,FORGE_PRIVATE_ROOT:storage,FORGE_AGY_ARCHIVE:archive,
      FORGE_SQL_PRIMARY:primary?'1':'0',FORGE_LEGACY_OMP_AGENT:legacyAgent})
  }
  return {...dirs,primary,standalone:true,legacyAgent,dataDir,ompPath,node,home,storage,work,ext,update}
}
function activate() {
  const runtime=privateRuntime()
  runtime.update(process.env)
  return runtime
}
module.exports={paths,privateRuntime,verify,activate,engineEnv,terminalEnv}
