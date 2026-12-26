'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {randomUUID}=require('node:crypto')
const {checkRelease,checkDelta,fetchRelease,fetchNightly,fetchNightlyBase,nightlyBase,BASE_FILE,compareVersions}=require('./update-fetch.cjs')
const {listReleases,planRoute}=require('./update-routes.cjs')
const {downloadSteps,rebuild,cachedBase}=require('./update-stage.cjs')
const {unpackRelease}=require('./update-unpack.cjs')
const {digestTree,handoff}=require('./update-install.cjs')

// Release prose is optional, unsigned display text. Never attach it to a manifest.
const maxResponse=512*1024,maxNotes=4000
const routeSize=steps=>steps.reduce((n,m)=>n+m.size,0)
async function readNotes(fetch,{version,commit},signal){
  const tag=commit?'nightly':`v${version}`,url=`https://api.github.com/repos/revaraver/revar_forge/releases/tags/${tag}`
  const response=await fetch(url,{signal,credentials:'omit',redirect:'manual',referrerPolicy:'no-referrer',
    cache:'no-store',bypassCustomProtocolHandlers:true,headers:{'User-Agent':'revar_forge',Accept:'application/vnd.github+json'}})
  const reader=response.body?.getReader()
  if(!reader)return null
  try{
    if(response.status!==200||response.redirected||(response.url&&response.url!==url)||
      Number(response.headers.get('content-length'))>maxResponse)return null
    const decoder=new TextDecoder('utf-8',{fatal:true})
    let text='',bytes=0
    for(;;){
      signal.throwIfAborted()
      const {done,value}=await reader.read()
      if(done)break
      bytes+=value.byteLength
      if(bytes>maxResponse)return null
      text+=decoder.decode(value,{stream:true})
    }
    const data=JSON.parse(text+decoder.decode())
    if(data?.tag_name!==tag||data.draft||typeof data.body!=='string')return null
    // The nightly tag can move while this client is reviewing a signed update.
    if(commit?data.prerelease!==true||data.name!==`Nightly v${version}`:data.prerelease)return null
    const body=data.body.replace(/\r\n?/g,'\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'').trim()
    if(!body)return null
    let end=0,count=0
    for(const char of body){
      if(++count>maxNotes)return {version,body:body.slice(0,end),truncated:true}
      end+=char.length
    }
    return {version,body,truncated:false}
  }finally{reader.cancel().catch(()=>{})}
}

async function installedRoots(root){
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
  return JSON.parse(await fs.promises.readFile(lock,'utf8')).managedRoots
}

// Renderer selections must be present in the official catalog. Only signed
// manifests determine the actual downloads, and only releases replace themselves.
module.exports=function createClientUpdate({root,dataDir,fetch,downloads,notify,reveal,
  publicKey=require('./update-key.cjs'),nightlyKey,unpack=unpackRelease,digest=digestTree,install=handoff,
  list=listReleases,permissions=require('./process-permissions.cjs')}){
  const {version:current,forgeChannel,forgeBase}=require(path.join(root,'package.json'))
  const release=forgeChannel==='release'&&fs.existsSync(path.join(root,'.forge-standalone'))&&
    !fs.existsSync(path.join(root,'.git'))&&path.basename(root)!=='.forge-runtime-standalone'
  const currentBase=nightlyBase(current)
  // A Nightly tree cannot seed any stable delta, including one from its own base.
  const stableCurrent=currentBase?'0.0.0':current,allowBase=release&&!currentBase
  const canRestore=version=>release&&currentBase===version&&forgeBase===version
  const info={current,release,root,currentBase}
  const settings=path.join(dataDir,'client-update-channel.json')
  let channel='stable'
  try{
    if(JSON.parse(fs.readFileSync(settings,'utf8'))?.channel==='nightly')channel='nightly'
  }catch(error){if(error.code!=='ENOENT')console.warn('无法读取更新通道，已使用 Stable')}
  let manifest,full,transfer,staged,saved,handedOff=false
  let notes,notesController
  let catalog,steps,hasFull,partial,baseCached,closed=false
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
    clearPartial()
    if(staged)fs.rmSync(staged.work,{recursive:true,force:true})
    notesController?.abort()
    staged=full=manifest=saved=steps=notes=null
    hasFull=baseCached=false
  }
  async function versions(signal){
    const rows=await list({fetch,signal})
    catalog=rows.map(row=>release&&compareVersions(row.version,'0.3.8')<0&&compareVersions(row.version,current)<0
      ?{...row,disabledReason:'此版本无法读取分叉数据块'}:row)
    return catalog
  }
  const result=path.join(dataDir,'client-update-result.json')
  function status(){
    if(release&&state.stage==='idle'&&!state.message&&fs.existsSync(result)){
      try{
        const {version,ok,message}=JSON.parse(fs.readFileSync(result,'utf8'))
        if(typeof message==='string'&&(!ok||version===current))return {...state,message}
      }catch{return {...state,message:'无法读取上次更新结果，请核对当前版本。'}}
    }
    return {...state,diskVersion:diskVersion()}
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
  async function routeTo(target,signal){
    const options={catalog,target,knownFull:full,publicKey,fetch,signal}
    const normal=()=>planRoute({...options,current:stableCurrent,allowBase})
    if(!currentBase||!canRestore(currentBase)||compareVersions(target,currentBase)<=0||
      !catalog.some(row=>row.deltas.includes(currentBase)))return normal()

    // Price the shortest forward route as if the signed Stable base had already
    // been restored. A route starting with a ZIP already wins without its cost.
    let forward
    try{forward=await planRoute({...options,current:currentBase,allowBase:true})}
    catch(error){if(error.code!=='NO_UPDATE_ROUTE')throw error;return normal()}
    if(!forward.steps[0].from)return forward
    options.knownFull=forward.full
    let base
    try{base=await fetchNightlyBase({version:currentBase,fetch,signal,publicKey})}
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
  async function checkNightly(signal){
    const nightly=await fetchNightly({fetch,signal,nightlyKey})
    if(!nightly)return set('current',{message:'暂时没有已发布的 Nightly。'})
    if(nightly.version===current)return set('current',{base:nightly.from,commit:nightly.commit})
    if(compareVersions(nightly.version,current)<0)return set('current')
    const local=allowBase&&current===nightly.from||canRestore(nightly.from)
    if(!local){
      await versions(signal)
      steps=(await routeTo(nightly.from,signal)).steps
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
      if(!notes){
        notesController=new AbortController()
        const signal=AbortSignal.any([notesController.signal,AbortSignal.timeout(4000)])
        notes=Promise.race([readNotes(fetch,manifest,signal),
          new Promise(resolve=>signal.addEventListener('abort',()=>resolve(null),{once:true}))]).catch(()=>null)
      }
      return notes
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
      try{return await versions(transfer.signal)}finally{transfer=null}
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
        if(action==='check'){
          if(channel==='nightly')return await checkNightly(signal)
          full=await checkRelease({current:stableCurrent,publicKey,fetch,signal})
          if(!full)return set('current')
          version=full.version
          if(canRestore(version))return await restoreBase(version,signal,true)
          try{await versions(signal)}catch(error){
            signal.throwIfAborted()
            // GitHub's catalog can be rate limited independently of release assets.
            const direct=allowBase&&await checkDelta({current,full,publicKey,fetch,signal})
            if(!direct)throw error
            steps=[direct];manifest=direct;hasFull=false
            return set('available')
          }
        }
        const target=catalog?.find(row=>row.version===version)
        if(!target||target.disabledReason||version===current)throw Error(target?.disabledReason||'请重新选择可用版本')
        if(action==='select')changeChannel('stable')
        if(canRestore(version)){
          const restored=await restoreBase(version,signal,target.full)
          if(restored)return restored
        }
        const route=await routeTo(version,signal)
        full=route.full;steps=route.steps;hasFull=route.hasFull
        manifest=steps.at(-1)
        return set('available',route.warning?{message:`增量检查失败，${route.warning}。可下载已验证清单中的完整包。`}:undefined)
      }
      if(release&&state.downgrade&&manifest.version==='0.3.8'&&!(await permissions()).elevated){
        return set('available',{message:'v0.3.8 强制要求管理员权限。请以管理员身份重启当前程序后再降级。'})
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
    transfer?.abort()
    clearPartial()
    notesController?.abort()
    if(!handedOff&&staged)fs.rmSync(staged.work,{recursive:true,force:true})
  }
  function target(){
    return staged?{version:manifest.version,downgrade:staged.downgrade,current}:null
  }
  return {run,assertReady,apply,close,target}
}
