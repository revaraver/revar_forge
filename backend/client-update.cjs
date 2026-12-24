'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {checkRelease,downloadRelease}=require('./update-fetch.cjs')
const {unpackRelease}=require('./update-unpack.cjs')
const {digestTree,handoff}=require('./update-install.cjs')

// The renderer can request actions, never specify a repository, executable,
// destination or version. Only an assembled release can replace itself.
module.exports=function createClientUpdate({root,dataDir,fetch,downloads,notify,reveal,
  publicKey=require('./update-key.cjs'),unpack=unpackRelease,digest=digestTree,install=handoff}){
  const {version:current,forgeChannel}=require(path.join(root,'package.json'))
  const release=forgeChannel==='release'&&fs.existsSync(path.join(root,'.forge-standalone'))&&
    !fs.existsSync(path.join(root,'.git'))&&path.basename(root)!=='.forge-runtime-standalone'
  let manifest,transfer,staged,saved,handedOff=false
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
    state={current,release,stage,...(manifest&&{version:manifest.version,size:manifest.size}),...extra}
    notify(state)
    return state
  }
  async function run(action){
    if(action==='status')return status()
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
    if(!checking&&!(action==='download'&&manifest&&!saved))throw Error('请先检查更新')
    transfer=new AbortController()
    const {signal}=transfer
    let work
    try{
      if(checking){
        manifest=saved=null
        set('checking')
        manifest=await checkRelease({current,publicKey,fetch,signal})
        return set(manifest?'available':'current')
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
      const dir=await unpack({work,manifest})
      const digestValue=await digest(dir)
      staged={work,digest:digestValue}
      return set('ready')
    }catch(error){
      let message=signal.aborted?'已取消':error.message
      if(work){
        try{await fs.promises.rm(work,{recursive:true,force:true})}
        catch{message+=`。清理未完成，请检查 ${work}`}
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
    if(!handedOff&&staged)fs.rmSync(staged.work,{recursive:true,force:true})
  }
  return {run,assertReady,apply,close}
}
