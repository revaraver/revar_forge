'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {checkRelease,checkDelta,downloadRelease}=require('./update-fetch.cjs')
const {unpackRelease,checkRelease:checkTree}=require('./update-unpack.cjs')
const {applyDelta}=require('./update-delta.cjs')
const {digestTree,handoff}=require('./update-install.cjs')

// Release prose is optional, unsigned display text. Never attach it to a manifest.
const maxResponse=512*1024,maxNotes=4000
async function readNotes(fetch,version,signal){
  const tag=`v${version}`,url=`https://api.github.com/repos/revaraver/revar_forge/releases/tags/${tag}`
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
    if(data?.tag_name!==tag||data.draft||data.prerelease||typeof data.body!=='string')return null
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

// The renderer can request actions, never specify a repository, executable,
// destination or version. Only an assembled release can replace itself.
module.exports=function createClientUpdate({root,dataDir,fetch,downloads,notify,reveal,
  publicKey=require('./update-key.cjs'),unpack=unpackRelease,digest=digestTree,install=handoff}){
  const {version:current,forgeChannel}=require(path.join(root,'package.json'))
  const release=forgeChannel==='release'&&fs.existsSync(path.join(root,'.forge-standalone'))&&
    !fs.existsSync(path.join(root,'.git'))&&path.basename(root)!=='.forge-runtime-standalone'
  let manifest,full,transfer,staged,saved,handedOff=false
  let notes,notesController
  let state={current,release,stage:'idle'}
  const result=path.join(dataDir,'client-update-result.json')
  function status(){
    if(release&&state.stage==='idle'&&!state.message&&fs.existsSync(result)){
      try{
        const {version,ok,message}=JSON.parse(fs.readFileSync(result,'utf8'))
        if(typeof message==='string'&&(!ok||version===current))return {...state,message}
      }catch{return {...state,message:'无法读取上次更新结果，请核对当前版本。'}}
    }
    return state
  }
  function set(stage,extra){
    state={current,release,stage,...(manifest&&{version:manifest.version,size:manifest.size,delta:!!manifest.from,fullSize:full.size}),...extra}
    notify(state)
    return state
  }
  async function run(action){
    if(action==='status')return status()
    if(action==='notes'){
      if(!manifest)return null
      if(!notes){
        notesController=new AbortController()
        const signal=AbortSignal.any([notesController.signal,AbortSignal.timeout(4000)])
        notes=Promise.race([readNotes(fetch,manifest.version,signal),
          new Promise(resolve=>signal.addEventListener('abort',()=>resolve(null),{once:true}))]).catch(()=>null)
      }
      return notes
    }
    if(action==='cancel'&&transfer&&['checking','downloading'].includes(state.stage)){
      transfer.abort()
      return state
    }
    if(transfer||handedOff)throw Error('更新正在进行')
    if(action==='reveal'&&saved){reveal(saved);return state}
    if(action==='discard'&&staged){
      fs.rmSync(staged.work,{recursive:true,force:true})
      staged=null
      return set('available')
    }
    if(staged)throw Error('已有待安装更新，请先安装或取消')
    const checking=action==='check'
    if(!checking&&!(['download','downloadFull'].includes(action)&&manifest&&!saved))throw Error('请先检查更新')
    if(action==='downloadFull')manifest=full
    transfer=new AbortController()
    const {signal}=transfer
    let work
    try{
      if(checking){
        full=manifest=saved=null
        notesController?.abort()
        notes=null
        set('checking')
        full=await checkRelease({current,publicKey,fetch,signal})
        if(!full)return set('current')
        if(release){
          try{manifest=await checkDelta({current,full,publicKey,fetch,signal})}
          catch(error){
            signal.throwIfAborted()
            manifest=full
            return set('available',{message:`增量检查失败，${error.message}。可下载已验证清单中的完整包。`})
          }
        }
        manifest??=full
        return set('available')
      }
      set('downloading',{received:0})
      const parent=release?path.dirname(root):downloads()
      work=await fs.promises.mkdtemp(path.join(parent,release?'.revar-forge-update-':'revar_forge-'))
      const dest=path.join(work,release?'package.zip':manifest.file)
      await downloadRelease({manifest,publicKey,dest,fetch,signal,onProgress:received=>set('downloading',{received})})
      signal.throwIfAborted()
      if(!release){
        saved=dest
        return set('saved',{message:`已校验并保存到 ${dest}。开发版不会被覆盖。`})
      }
      set('unpacking')
      const dir=path.join(work,'revar_forge')
      if(manifest.from){
        const managedRoots=await installedRoots(root)
        await applyDelta({base:root,dest,root:dir,signal,managedRoots})
        await checkTree(dir,manifest.version)
      }else await unpack({work,manifest})
      const digestValue=await digest(dir)
      if(manifest.from&&digestValue!==manifest.tree)throw Error('重建后的程序目录与发行签名不符')
      signal.throwIfAborted()
      staged={work,digest:digestValue}
      return set('ready')
    }catch(error){
      let message=signal.aborted?'已取消':error.message
      if(work){
        try{await fs.promises.rm(work,{recursive:true,force:true})}
        catch{message+=`。清理未完成，请检查 ${work}`}
      }
      if(manifest?.from&&!signal.aborted){
        // Never turn a small, explicitly requested download into a full one without consent.
        manifest=full
        message=`增量更新未完成，${message}。可改用完整包。`
      }
      return set(manifest?'available':'idle',{message})
    }finally{transfer=null}
  }
  function assertReady(){
    if(!release||!staged||handedOff)throw Error('当前没有可安装的正式版更新')
  }
  async function apply(){
    assertReady()
    try{
      await install({root,dataDir,...staged,manifest,publicKey})
      handedOff=true
    }catch(error){
      set('ready',{message:error.message})
      throw error
    }
  }
  function close(){
    transfer?.abort()
    notesController?.abort()
    if(!handedOff&&staged)fs.rmSync(staged.work,{recursive:true,force:true})
  }
  return {run,assertReady,apply,close}
}
