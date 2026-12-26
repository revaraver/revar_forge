'use strict'
// This file runs outside both program trees. Only use built-ins, including for rollback.
const fs=require('node:fs')
const path=require('node:path')
const {createHash,randomUUID}=require('node:crypto')
const {isDeepStrictEqual}=require('node:util')
const {spawn}=require('node:child_process')
const {once}=require('node:events')
const {setTimeout:delay}=require('node:timers/promises')
const {join}=path
const nodeFile='runtime/node/node.exe'
const exists=file=>fs.lstatSync(file,{throwIfNoEntry:false})!==undefined
const read=file=>fs.readFileSync(file,'utf8')
const id=stat=>`${stat.dev}:${stat.ino}`
const stamp=stat=>`${id(stat)}:${stat.size}:${stat.ctimeNs}:${stat.mtimeNs}`
const stat=file=>fs.lstatSync(file,{bigint:true})
const same=(a,b)=>!path.relative(a,b)
function inside(base,target){
  const rel=path.relative(base,target)
  return !path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep)
}
function directory(dir){
  const s=stat(dir)
  if(!s.isDirectory()||!same(dir,fs.realpathSync.native(dir)))throw Error('更新目录不能是链接 '+dir)
  return id(s)
}
function regular(file){
  const s=stat(file)
  if(!s.isFile()||s.nlink!==1n)throw Error('更新包含链接或特殊文件 '+file)
  return s
}
function unchanged(actual,expected){
  if(!isDeepStrictEqual(actual,expected))throw Error('更新文件或目录已变化，已停止安装')
}

// Keep file boundaries, relative names and empty directories in the digest.
// Hash in bounded chunks so preparation also works in the Electron main process.
async function append(hash,file,expected,buffer){
  const handle=await fs.promises.open(file,'r')
  try{
    let total=0n
    for(;;){
      const {bytesRead}=await handle.read(buffer)
      if(!bytesRead)break
      hash.update(buffer.subarray(0,bytesRead))
      total+=BigInt(bytesRead)
    }
    unchanged(total,expected.size)
    unchanged(stamp(await handle.stat({bigint:true})),stamp(expected))
  }finally{await handle.close()}
}
async function hashFile(file){
  const hash=createHash('sha256')
  await append(hash,file,regular(file),Buffer.allocUnsafe(1024*1024))
  return hash.digest('hex')
}
const privateName=/^(?:\.git|\.omp|\.forge-update|revar_forge-data|data|home|workspace|backups|broker\.json|desktop-options\.json|.*\.sqlite(?:-wal|-shm)?)$/i
function* entries(root,dir='',managed){
  for(const name of fs.readdirSync(join(root,dir)).sort()){
    const rel=join(dir,name),file=join(root,rel)
    const extra=managed && !managed.has(name.toLowerCase())
    if(extra ? /^(?:\.git|\.omp|\.forge-update|revar_forge-data)$/i.test(name) : privateName.test(name)){
      throw Error('程序目录含源码、待切换版本或用户数据 '+rel)
    }
    const s=stat(file)
    if(!s.isDirectory()&&(!s.isFile()||s.nlink!==1n))throw Error('程序目录含链接或特殊文件 '+rel)
    yield {file,rel,s,extra}
    // Only inspect managed contents. Move extra directories as opaque siblings.
    if(!extra&&s.isDirectory())yield* entries(root,rel)
  }
}
async function digestTree(root){
  const base=directory(root),hash=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024)
  const before=createHash('sha256'),after=createHash('sha256')
  for(const {file,rel,s} of entries(root)){
    before.update(JSON.stringify([rel,stamp(s)]))
    hash.update(JSON.stringify([rel,s.isDirectory()?null:Number(s.size)]))
    if(s.isFile())await append(hash,file,s,buffer)
  }
  // A file visited near the start may have changed while hashing a large runtime.
  unchanged(directory(root),base)
  for(const {rel,s} of entries(root))after.update(JSON.stringify([rel,stamp(s)]))
  unchanged(after.digest('hex'),before.digest('hex'))
  return hash.digest('hex')
}

function checkPackage(dir,version){
  for(const name of ['backend','runtime','runtime/node','runtime/omp','resources','resources/app','dist-v2'])directory(join(dir,name))
  for(const name of ['package.json','.forge-standalone','revar_forge.exe','desktop.cjs','backend/locations.cjs',
    'resources/app/package.json','resources/app/launch.cjs','runtime/lock.json',nodeFile,'runtime/omp/fomp.exe','dist-v2/index.html'])regular(join(dir,name))
  const pkg=JSON.parse(read(join(dir,'package.json'))),lock=JSON.parse(read(join(dir,'runtime/lock.json')))
  if(pkg.name!=='revar_forge'||pkg.forgeChannel!=='release'||!pkg.version||(version&&pkg.version!==version)||
    !lock.revision||read(join(dir,'.forge-standalone')).trim()!==lock.revision)throw Error('只允许更新独立正式版程序目录')
  return {nodeSha256:lock.nodeSha256,version:pkg.version,managedRoots:lock.managedRoots}
}
function checkPaths({root,work,dataDir}){
  const profile=path.dirname(dataDir)
  if(![root,work,dataDir].every(path.isAbsolute)||same(root,work)||!same(path.dirname(root),path.dirname(work))||
    !same(dataDir,join(profile,'data'))||path.basename(root).toLowerCase()==='.forge-runtime-standalone'||
    !/^\.revar-forge-update-[a-z0-9]+$/i.test(path.basename(work)))throw Error('程序、更新或数据目录不正确')
  const data=fs.realpathSync.native(dataDir),storage=fs.realpathSync.native(profile)
  for(const base of [root,work]){
    if(inside(base,profile)||inside(base,storage)||inside(base,data)||inside(data,base))throw Error('程序包与更新目录必须和用户数据分开')
  }
  return {parent:directory(path.dirname(root)),root:directory(root),work:directory(work),data:directory(data),exe:stamp(regular(join(root,'revar_forge.exe')))}
}
function prepare(plan){
  const {root,work,dataDir,manifest}=plan,stage=join(work,'revar_forge')
  const ids=checkPaths(plan)
  if(exists(join(dataDir,'broker.json')))throw new Occupied('后台尚未退出')
  const current=checkPackage(root)
  if(!Array.isArray(current.managedRoots)||!current.managedRoots.includes('revar_forge.exe'))throw Error('原程序文件清单缺失或已损坏')
  const managed=new Set(current.managedRoots.map(name=>name.toLowerCase()))
  const extras=[]
  for(const {rel,s,extra} of entries(root,'',managed)){
    if(extra)extras.push({name:rel,identity:id(s)})
  }
  ids.stage=directory(stage)
  ids.zip=stamp(regular(join(work,'package.zip')))
  checkPackage(stage,manifest.version)
  return {ids,nodeSha256:current.nodeSha256,version:current.version,extras}
}
class Occupied extends Error{}
function occupied(dataDir){
  return ['broker.json','desktop/lockfile','desktop/SingletonLock'].some(name=>exists(join(dataDir,name)))
}
function idle(dataDir){
  if(occupied(dataDir))throw new Occupied('检测到后台或桌面锁，已停止更新')
}
function alive(pid){
  try{process.kill(pid,0);return true}catch(error){if(error.code==='ESRCH')return false;throw error}
}
async function waitForExit(pid){
  const end=performance.now()+60000
  while(alive(pid)){
    if(performance.now()>=end)throw Error('等待原进程退出超时，未替换程序')
    await delay(100)
  }
}
function childEnv(dataDir){
  const env={...process.env}
  for(const key of Object.keys(env))if(/^(?:NODE_OPTIONS|NODE_PATH|NODE_CHANNEL_FD|ELECTRON_RUN_AS_NODE|FORGE_UPDATE_TOKEN|FORGE_PRIVATE_ROOT)$/i.test(key))delete env[key]
  env.FORGE_PRIVATE_ROOT=path.dirname(dataDir)
  return env
}
const readyFile=(dataDir,token,pid)=>join(dataDir,`.client-update-${token}-${pid}.ready`)
function confirmStartup(dataDir){
  const token=process.env.FORGE_UPDATE_TOKEN
  if(!/^[0-9a-f-]{36}$/.test(token))return
  delete process.env.FORGE_UPDATE_TOKEN
  try{fs.writeFileSync(readyFile(dataDir,token,process.pid),'',{flag:'wx'})}
  catch(error){console.warn('无法确认更新启动',error.message)}
}
function launch({root,dataDir},start,token){
  const env=childEnv(dataDir)
  if(token)env.FORGE_UPDATE_TOKEN=token
  // SW_HIDE suppresses the GUI's first ShowWindow on both install and rollback.
  return start(join(root,'revar_forge.exe'),[],{cwd:root,env,detached:true,windowsHide:false,stdio:'ignore'})
}
async function mounted(child,dataDir,token,timeout){
  const ready=readyFile(dataDir,token,child.pid),end=performance.now()+timeout
  while(!exists(ready)){
    if(child.exitCode!==null||child.signalCode!==null)throw Error('新版在界面就绪前退出')
    if(performance.now()>=end)throw Error('等待新版界面确认超时')
    await delay(100)
  }
  fs.unlinkSync(ready)
}
function report(plan,ok,message){
  const {dataDir,manifest,ids}=plan
  unchanged(id(stat(fs.realpathSync.native(dataDir))),ids.data)
  const target=join(dataDir,'client-update-result.json'),tmp=target+'.'+randomUUID()
  fs.writeFileSync(tmp,JSON.stringify({ok,version:manifest.version,message}),{flag:'wx'})
  fs.renameSync(tmp,target)
}
async function move(from,to,expected,elevation){
  unchanged(directory(from),expected)
  if(exists(to))throw Error('更新目标已被占用 '+to)
  if(!elevation)return fs.renameSync(from,to)
  try{await elevation.move(from,to)}catch(error){
    // A lost reply can follow a successful rename. Reconcile by file identity.
    if(exists(from)||!exists(to)||directory(to)!==expected)throw error
  }
  unchanged(directory(to),expected)
}
// Windows can retain image handles briefly after either client exits.
async function switchDirectory(from,to,expected,checkIdle,elevation){
  const end=performance.now()+8000
  for(;;){
    checkIdle?.()
    try{return await move(from,to,expected,elevation)}catch(error){
      if(error.syscall!=='rename'||!['EBUSY','EPERM','EACCES'].includes(error.code))throw error
      if(performance.now()>=end)throw Error(`无法重命名 ${from}（${error.code}）。请关闭占用该目录的程序或终端，并检查文件夹修改权限。`)
      await delay(200)
    }
  }
}
function moveExtra(from,to,{name,identity}){
  const source=join(from,name),target=join(to,name)
  unchanged(id(stat(source)),identity)
  if(exists(target))throw Error('文件已存在，未覆盖 '+target)
  fs.renameSync(source,target)
}
async function install(plan,{start=spawn,timeout=60000,lockId,elevation,previous=plan.root+'.previous-'+randomUUID()}={}){
  const {root,work,dataDir,ids,manifest}=plan,stage=join(work,'revar_forge'),zip=join(work,'package.zip')
  if(!previous.startsWith(root+'.previous-')||!same(path.dirname(previous),path.dirname(root)))throw Error('备份必须位于原程序旁')
  const token=randomUUID()
  function checkIdle(){
    unchanged(directory(path.dirname(root)),ids.parent)
    unchanged(directory(fs.realpathSync.native(dataDir)),ids.data)
    idle(dataDir)
    if(lockId)unchanged(directory(root+'.update.lock'),lockId)
  }
  function checkSwitched(){
    unchanged(directory(root),ids.stage)
    unchanged(directory(previous),ids.root)
  }
  async function restore(from,to,identity,guard){
    // Never fall back to an unprivileged rename through a substituted parent.
    function checkDestination(){
      guard?.()
      unchanged(directory(path.dirname(to)),to===stage?ids.work:ids.parent)
    }
    try{await switchDirectory(from,to,identity,checkDestination,elevation)}catch(error){
      // If the privileged pipe broke mid-switch, the portable install may
      // still be restorable with our original rights. Recheck paths and locks.
      if(!elevation||error instanceof Occupied||!exists(from)||exists(to))throw error
      await switchDirectory(from,to,identity,checkDestination)
    }
  }
  let saved=false,switched=false,child
  const moved=[],conflicts=[]
  try{
    checkIdle()
    const archive=regular(zip)
    unchanged(stamp(archive),ids.zip)
    unchanged(archive.size,BigInt(manifest.size))
    unchanged(await hashFile(zip),manifest.sha256)
    unchanged(await digestTree(stage),plan.digest)
    // Collect the latest extras after the desktop exits. Never add them to
    // the signed staging tree or trust file paths from the handoff message.
    const current=prepare(plan)
    unchanged(current.ids,ids)
    await switchDirectory(root,previous,ids.root,checkIdle,elevation)
    saved=true
    await switchDirectory(stage,root,ids.stage,checkIdle,elevation)
    switched=true
    checkIdle()
    for(const item of current.extras){
      checkSwitched()
      if(exists(join(root,item.name))){conflicts.push(item.name);continue}
      moveExtra(previous,root,item)
      moved.push(item)
    }
    checkIdle()
    checkSwitched()
    child=launch(plan,start,token)
    await once(child,'spawn')
    child.unref()
    await mounted(child,dataDir,token,timeout)
  }catch(error){
    // Another launch owns this profile even if its descriptor disappears during rollback.
    let message=error.message,restart=!(error instanceof Occupied)
    try{
      if(switched){
        // No UI acknowledgement is not evidence that a running client has exited.
        if(child?.pid&&alive(child.pid))throw Error('新版仍在运行，未移动使用中的目录')
        checkIdle()
        while(moved.length){
          checkSwitched()
          moveExtra(root,previous,moved.at(-1))
          moved.pop()
        }
        // Keep the installed tree in place if the old one cannot be restored.
        await restore(root,stage,ids.stage,()=>{checkIdle();unchanged(directory(previous),ids.root)})
      }
      // Once the installation path is empty always put the original back.
      if(saved)await restore(previous,root,ids.root)
      unchanged(directory(root),ids.root)
      unchanged(stamp(regular(join(root,'revar_forge.exe'))),ids.exe)
      message+='。已保留原版本。'
    }catch(rollback){
      restart=false
      message+=`。${rollback.message}。请检查 ${root}`+(saved?` 和 ${previous}`:'')
    }
    try{report(plan,false,message)}finally{
      if(restart&&!occupied(dataDir)&&directory(fs.realpathSync.native(dataDir))===ids.data){
        const old=launch(plan,start)
        await once(old,'spawn')
        old.unref()
      }
    }
    return null
  }
  const notice=conflicts.length?`。以下同名项的原件保留在上一版目录中：${conflicts.join('、')}`:''
  report(plan,true,`已安装 ${manifest.version}。上一版保留在 ${previous}${notice}`)
  return previous
}

// The copied node.exe stays locked until this process exits. Run the old
// installation's pinned Node only after a successful UI acknowledgement.
async function cleanup(work,files,pid){
  await waitForExit(pid)
  unchanged(directory(work),files.work)
  for(const name of ['package.zip','update-helper.cjs','node.exe',...(files['update-elevation.cjs']?['update-elevation.cjs']:[])]){
    const file=join(work,name)
    unchanged(stamp(regular(file)),files[name])
    fs.unlinkSync(file)
  }
  fs.rmdirSync(work) // never recurse into unknown files
}
function receive(){
  return new Promise((resolve,reject)=>{
    const disconnect=()=>reject(Error('安装交接已取消'))
    process.once('disconnect',disconnect)
    process.once('message',message=>{process.off('disconnect',disconnect);resolve(message)})
  })
}
async function main(){
  const plan=await receive()
  if(process.argv[2]==='--cleanup')return cleanup(plan.work,plan.files,plan.pid)
  const {root,work,ids,pid}=plan
  const lock=root+'.update.lock'
  let owned,elevation
  try{
    if(!same(work,__dirname)||pid!==process.ppid)throw Error('安装助手交接路径或进程不符')
    unchanged(prepare(plan).ids,ids)
    fs.mkdirSync(lock)
    owned=directory(lock)
    const backup=root+'.previous-'+randomUUID()
    // The node helper never changes its token. Only directory renames use
    // the elevated worker, including rollback. Both launches inherit our token.
    if(plan.temporaryElevation){
      unchanged(stamp(regular(join(work,'update-elevation.cjs'))),plan.files['update-elevation.cjs'])
      elevation=await require('./update-elevation.cjs').openElevation({root,stage:join(work,'revar_forge'),previous:backup})
      if(!process.connected)return
      unchanged(prepare(plan).ids,ids)
    }
    const commit=receive()
    process.send({ready:true})
    if(await commit!=='install')return
    if(process.connected)process.disconnect()
    try{await waitForExit(pid)}catch(error){report(plan,false,error.message);return}
    const previous=await install(plan,{lockId:owned,elevation,previous:backup})
    if(previous){
      unchanged(directory(previous),ids.root)
      const cleaner=spawn(join(previous,nodeFile),[join(previous,'backend/update-helper.cjs'),'--cleanup'],{
        cwd:path.dirname(root),stdio:['ignore','ignore','ignore','ipc'],windowsHide:true,detached:true,env:childEnv(plan.dataDir)})
      await once(cleaner,'spawn')
      cleaner.send({work,files:plan.files,pid:process.pid},()=>cleaner.disconnect())
      cleaner.unref()
    }
  }finally{
    elevation?.close()
    if(owned&&exists(lock)&&directory(lock)===owned)fs.rmdirSync(lock)
  }
}
if(require.main===module&&process.send)main().catch(error=>{
  if(process.connected)process.send({error:error.message},()=>{if(process.connected)process.disconnect()})
  process.exitCode=1
})
module.exports={digestTree,hashFile,prepare,childEnv,install,confirmStartup,nodeFile,regular,stamp}
