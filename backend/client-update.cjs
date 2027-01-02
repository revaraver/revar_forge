'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {randomUUID}=require('node:crypto')
const {checkRelease,checkDelta,fetchRelease,latestRelease,fetchNightly,fetchNightlyBase,nightlyBase,BASE_FILE,compareVersions}=require('./update-fetch.cjs')
const {planRoute}=require('./update-routes.cjs')
const {listReleases}=require('./update-catalog.cjs')
const {updateNotes}=require('./update-history.cjs')
const {downloadSteps,rebuild,cachedBase}=require('./update-stage.cjs')
const {unpackRelease}=require('./update-unpack.cjs')
const {digestTree,handoff}=require('./update-install.cjs')

const routeSize=steps=>steps.reduce((n,m)=>n+m.size,0)

async function installedLock(root){
  const runtime=path.join(root,'runtime'),lock=path.join(runtime,'lock.json')
  try{
    if(!(await fs.promises.lstat(runtime)).isDirectory()||path.relative(runtime,await fs.promises.realpath(runtime))){
      throw Error('原安装运行目录不能包含链接或联接')
    }
    const stat=await fs.promises.lstat(lock)
    if(!stat.isFile()||stat.nlink!==1||stat.size>1024*1024)throw Error('原安装 runtime/lock.json 无效')
  }catch(error){
    if(error.code==='ENOENT')return undefined
    throw error
  }
  return JSON.parse(await fs.promises.readFile(lock,'utf8'))
}
const installedRoots=async root=>(await installedLock(root))?.managedRoots

// Renderer selections must be present in the official catalog. Only signed
// manifests determine the actual downloads, and only releases replace themselves.
module.exports=function createClientUpdate({root,dataDir,fetch,downloads,notify,reveal,
  publicKey=require('./update-key.cjs'),nightlyKey,unpack=unpackRelease,digest=digestTree,install=handoff,
  list=listReleases}){
  const {version:current,forgeChannel,forgeBase,forgeNotes,forgePreviousNotes=[]}=require(path.join(root,'package.json'))
  const release=forgeChannel==='release'&&fs.existsSync(path.join(root,'.forge-standalone'))&&
    !fs.existsSync(path.join(root,'.git'))&&path.basename(root)!=='.forge-runtime-standalone'
  const currentBase=nightlyBase(current)
  const stableCurrent=currentBase?'0.0.0':current,installedStable=release&&!currentBase
  const canRestore=version=>release&&currentBase===version&&forgeBase===version
  const info={current,release,root,currentBase,currentNotes:forgeNotes}
  const settings=path.join(dataDir,'client-update-channel.json')
  let channel='stable'
  try{
    if(JSON.parse(fs.readFileSync(settings,'utf8'))?.channel==='nightly')channel='nightly'
  }catch(error){if(error.code!=='ENOENT')console.warn('无法读取更新通道，已使用 Stable')}
  let manifest,full,transfer,staged,saved,handedOff=false
  let displayed,steps,hasFull,partial,baseCached,closed=false
  let noteRequest,noteResult,noteCatalog,nightlyStable
  let state={...info,channel,stage:'idle'}
  function changeChannel(next){
    if(next===channel)return
    if(next!=='stable'&&next!=='nightly')throw Error('更新通道无效')
    const tmp=settings+'.'+randomUUID()
    fs.mkdirSync(dataDir,{recursive:true})
    try{
      fs.writeFileSync(tmp,JSON.stringify({channel:next}),{flag:'wx',flush:true})
      fs.renameSync(tmp,settings)
    }finally{fs.rmSync(tmp,{force:true})}
    channel=next
  }
  function diskVersion(){
    if(!release)try{return JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8')).version}catch{}
  }
  function clearPartial(){
    if(partial)fs.rmSync(partial,{recursive:true,force:true})
    partial=null
  }
  function clearSelection(){
    delete info.warning
    noteRequest?.abort()
    noteRequest=noteResult=noteCatalog=nightlyStable=null
    clearPartial()
    if(staged)fs.rmSync(staged.work,{recursive:true,force:true})
    staged=full=manifest=saved=steps=null
    hasFull=baseCached=false
  }
  async function versions(signal,version){
    let message
    const entries=await list({fetch,signal,version,dataDir,publicKey,onFallback:text=>{message=text}})
    return {rows:entries,message}
  }
  const result=path.join(dataDir,'client-update-result.json')
  async function refreshLocalBuild(){
    info.localBuild=installedStable&&(await installedLock(root))?.localBuild===true
  }
  async function status(){
    await refreshLocalBuild()
    const snapshot={...state,localBuild:info.localBuild}
    if(release&&state.stage==='idle'&&!state.message&&fs.existsSync(result)){
      try{
        const {version,ok,message}=JSON.parse(fs.readFileSync(result,'utf8'))
        if(typeof message==='string'&&(!ok||version===current))return {...snapshot,message}
      }catch{return {...snapshot,message:'无法读取上次更新结果，请核对当前版本。'}}
    }
    snapshot.diskVersion=diskVersion()
    return snapshot
  }
  function set(stage,extra){
    const restore=manifest?.file===BASE_FILE
    state={...info,channel,diskVersion:diskVersion(),stage,...(manifest&&{version:manifest.version,restore,
      size:routeSize(steps)+(manifest.commit&&!baseCached?manifest.baseSize:0),
      ...(manifest.commit&&{base:manifest.from,commit:manifest.commit,baseSize:manifest.baseSize,baseCached}),
      delta:!!manifest.from,fullSize:full?.size,hasFull,
      route:steps.map(m=>m.version),viaBase:!restore&&steps[0].file===BASE_FILE,
      baseFull:!steps[0].from&&steps[0].file!==BASE_FILE,downgrade:compareVersions(manifest.version,current)<0}),...extra}
    notify(state)
    return state
  }
  async function routeTo(target,signal,catalog){
    const options={catalog,target,knownFull:full,publicKey,fetch,signal}
    // Both Nightly and locally edited Stable need a clean signed tree before a Stable delta.
    const modified=info.localBuild
    const restore=modified?current:canRestore(currentBase)?currentBase:null
    const normal=()=>planRoute({...options,current:stableCurrent,allowBase:installedStable&&!modified})
    if(!restore||compareVersions(target,restore)<=0||!catalog.some(row=>row.deltas.includes(restore)))return normal()

    // Price the shortest forward route as if the signed Stable base had already
    // been restored. A route starting with a ZIP already wins without its cost.
    let forward
    try{forward=await planRoute({...options,current:restore,allowBase:true})}
    catch(error){if(error.code!=='NO_UPDATE_ROUTE')throw error;return normal()}
    if(!forward.steps[0].from)return forward
    options.knownFull=forward.full
    let base
    try{base=await fetchNightlyBase({version:restore,fetch,signal,publicKey})}
    catch{signal.throwIfAborted();return normal()}
    try{
      const zip=await normal()
      if(routeSize(zip.steps)<=base.size+routeSize(forward.steps))return zip
    }catch(error){if(error.code!=='NO_UPDATE_ROUTE')throw error}
    forward.steps.unshift(base)
    return forward
  }
  async function restoreBase(version,signal,zip){
    full??=await fetchRelease({version,fetch,signal,publicKey})
    let message
    try{manifest=await fetchNightlyBase({version,fetch,signal,publicKey})}
    catch(error){
      signal.throwIfAborted()
      if(!zip)return null // A chain from another published ZIP may still work.
      message=`无法获取 v${version} 正式基线，${error.message}。可下载完整包返回 Stable。`
      manifest=full
    }
    hasFull=zip
    steps=[manifest]
    return set('available',{message})
  }
  async function latestUpdate(signal){
    if(channel==='stable')return checkRelease({current:stableCurrent,publicKey,fetch,signal})
    const [preview,stable]=await Promise.allSettled([
      fetchNightly({fetch,signal,nightlyKey}),latestRelease({fetch,signal})
    ])
    signal.throwIfAborted()
    const failures=[]
    if(preview.status==='rejected')failures.push(`Nightly 检查失败，${preview.reason.message}`)
    if(stable.status==='rejected')failures.push(`Stable 检查失败，${stable.reason.message}`)
    let candidate=preview.value
    if(candidate&&compareVersions(candidate.version,current)<=0)candidate=null
    // The redirect is only a version hint. Authenticate a newer Stable before
    // replacing a verified preview, without fetching irrelevant old manifests.
    if(stable.value&&compareVersions(stable.value,candidate?.version??current)>0){
      try{candidate=await fetchRelease({version:stable.value,publicKey,fetch,signal})}
      catch(error){signal.throwIfAborted();failures.push(`Stable 检查失败，${error.message}`)}
    }
    if(failures.length){
      if(!candidate)throw Error(failures.join('。'))
      info.warning=failures.join('。')
    }
    return candidate
  }
  async function planNightly(nightly,signal){
    const local=installedStable&&current===nightly.from||canRestore(nightly.from)
    if(!local){
      const {rows}=await versions(signal,nightly.from)
      const route=await routeTo(nightly.from,signal,rows)
      steps=route.steps
      nightlyStable=route.full
      noteCatalog=rows
    }else steps=[]
    baseCached=await cachedBase(dataDir,nightly)
    signal.throwIfAborted()
    steps.push(nightly)
    manifest=nightly
    return set('available')
  }
  async function run(action,version){
    if(action==='status')return status()
    if(action==='notes'){
      if(!manifest)return null
      if(noteResult)return noteResult
      noteRequest=new AbortController()
      const stable=manifest.commit?nightlyStable:full
      const installed=currentBase&&forgeNotes?[{version:current,body:forgeNotes},...forgePreviousNotes]:[]
      noteResult=updateNotes({current,installed,target:manifest.commit?manifest:full??manifest,
        stable,catalog:noteCatalog,fetch,publicKey,nightlyKey,
        signal:AbortSignal.any([noteRequest.signal,AbortSignal.timeout(8000)])})
      return noteResult
    }
    if(action==='cancel'&&transfer&&['checking','downloading','unpacking'].includes(state.stage)){
      transfer.abort()
      return state
    }
    if(transfer||handedOff)throw Error('更新正在进行')
    if(action==='channel'){
      if(version===channel)return status()
      changeChannel(version)
      clearSelection()
      return set('idle')
    }
    if(action==='reveal'&&saved){reveal(saved);return state}
    if(action==='discard'&&staged){
      fs.rmSync(staged.work,{recursive:true,force:true})
      staged=null
      return set('available')
    }
    if(staged)throw Error('已有待安装更新，请先安装或取消')
    if(action==='versions'){
      transfer=new AbortController()
      try{
        const result=await versions(transfer.signal)
        displayed=result.rows
        return result
      }finally{transfer=null}
    }
    const checking=action==='check'||action==='select'
    if(!checking&&!(['download','downloadFull'].includes(action)&&manifest&&!saved))throw Error('请先检查更新')
    if(action==='downloadFull'){
      if(!hasFull)throw Error('该版本未发布完整包')
      clearPartial();manifest=full;steps=[full]
    }
    transfer=new AbortController()
    const {signal}=transfer
    let work
    try{
      if(checking){
        clearSelection()
        set('checking')
        await refreshLocalBuild()
        signal.throwIfAborted()
        let catalog=displayed
        if(action==='check'){
          const candidate=await latestUpdate(signal)
          signal.throwIfAborted()
          if(!candidate)return set('current')
          if(candidate.commit)return await planNightly(candidate,signal)
          full=candidate
          version=full.version
          if(canRestore(version))return await restoreBase(version,signal,true)
          try{catalog=(await versions(signal,version)).rows}catch(error){
            signal.throwIfAborted()
            // A direct patch is independently bound to this signed release.
            const direct=installedStable&&await checkDelta({current,full,publicKey,fetch,signal})
            if(!direct)throw error
            steps=info.localBuild?[await fetchNightlyBase({version:current,fetch,signal,publicKey}),direct]:[direct]
            manifest=direct;hasFull=false
            return set('available')
          }
        }
        noteCatalog=catalog
        const target=catalog?.find(row=>row.version===version)
        if(!target||target.disabledReason||version===current)throw Error(target?.disabledReason||'请重新选择可用版本')
        if(action==='select')changeChannel('stable')
        if(canRestore(version)){
          const restored=await restoreBase(version,signal,target.full)
          if(restored)return restored
        }
        const route=await routeTo(version,signal,catalog)
        full=route.full;steps=route.steps;hasFull=route.hasFull
        manifest=steps.at(-1)
        return set('available',route.warning?{message:`增量检查失败，${route.warning}。可下载已验证清单中的完整包。`}:undefined)
      }
      // A running desktop can receive a local sync after offering a direct patch.
      await refreshLocalBuild()
      if(steps[0].from===current&&!steps[0].commit&&info.localBuild){
        steps.unshift(await fetchNightlyBase({version:current,fetch,signal,publicKey}))
      }
      set('downloading',{received:0})
      const parent=release?path.dirname(root):downloads()
      work=partial||await fs.promises.mkdtemp(path.join(parent,release?'.revar-forge-update-':'revar_forge-'))
      partial=null
      await downloadSteps({steps,work,dataDir,publicKey,nightlyKey,fetch,signal,progress:received=>set('downloading',{received})})
      signal.throwIfAborted()
      if(manifest.commit)baseCached=true
      if(!release&&!manifest.from){
        saved=path.join(work,manifest.file)
        return set('saved',{message:`已校验并保存到 ${saved}。开发版不会被覆盖。`})
      }
      set('unpacking')
      const digestValue=await rebuild({steps,work,root,dataDir,signal,installedRoots,unpack,digest})
      if(!release){
        await fs.promises.unlink(path.join(work,'package.zip'))
        saved=path.join(work,'revar_forge','revar_forge.exe')
        return set('saved',{message:`已另存独立版到 ${saved}。启动后使用独立数据目录。`})
      }
      if(!info.localBuild)await refreshLocalBuild()
      signal.throwIfAborted()
      staged={work,digest:digestValue,steps,downgrade:state.downgrade}
      return set('ready')
    }catch(error){
      let message=signal.aborted?'已取消':error.message
      if(work&&manifest?.commit&&state.stage==='downloading'){
        // The base can finish before the Nightly delta fails or is cancelled.
        try{baseCached=await cachedBase(dataDir,manifest)}
        catch(cacheError){message+=`。无法检查基线缓存，${cacheError.message}`}
      }
      if(work&&!closed&&error.code!=='CACHE_CHANGED'&&state.stage==='downloading'&&steps.length>1&&fs.existsSync(path.join(work,steps[0].file))){
        partial=work
        return set('available',{message:message+'。重试时复用已校验的完整下载项。'})
      }
      if(work){
        try{await fs.promises.rm(work,{recursive:true,force:true})}
        catch{message+=`。清理未完成，请检查 ${work}`}
      }
      if((manifest?.from||state.restore)&&hasFull&&!signal.aborted){
        // Never turn a small, explicitly requested download into a full one without consent.
        manifest=full;steps=[full]
        message=`${state.restore?'基线还原':'增量更新'}未完成，${message}。可改用完整包。`
      }
      return set(manifest?'available':'idle',{message})
    }finally{transfer=null}
  }
  function assertReady(){
    if(!release||!staged||handedOff)throw Error('当前没有可安装的更新')
  }
  async function apply(){
    assertReady()
    try{
      handedOff=true
      await install({root,dataDir,...staged,manifest,publicKey,nightlyKey})
    }catch(error){
      handedOff=false
      set('ready',{message:error.message})
      throw error
    }
  }
  function close(){
    closed=true
    noteRequest?.abort()
    transfer?.abort()
    clearPartial()
    if(!handedOff&&staged)fs.rmSync(staged.work,{recursive:true,force:true})
  }
  function target(){
    return staged?{version:manifest.version,downgrade:staged.downgrade,current}:null
  }
  return {run,assertReady,apply,close,target}
}
