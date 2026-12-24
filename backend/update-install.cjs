'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {spawn}=require('node:child_process')
const {verifyManifest,compareVersions}=require('./update-fetch.cjs')
const {digestTree,hashFile,prepare,childEnv,confirmStartup,nodeFile,regular,stamp}=require('./update-helper.cjs')

// Pass the authenticated plan over a private IPC channel. In particular, the
// expected digest must never be reloaded from the writable staging directory.
function transfer(child,plan){
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>fail(Error('等待更新助手就绪超时')),30000)
    const stopped=()=>fail(Error('更新助手在交接前退出'))
    function fail(error){
      clearTimeout(timer)
      if(child.connected)child.disconnect()
      reject(error)
    }
    child.once('error',fail)
    child.once('exit',stopped)
    child.once('disconnect',stopped)
    child.once('message',reply=>{
      if(!reply?.ready||!child.connected)return fail(Error(reply?.error||'更新助手未就绪'))
      clearTimeout(timer)
      child.off('disconnect',stopped)
      child.send('install',error=>{
        if(error)return fail(error)
        child.off('exit',stopped)
        child.unref()
        resolve()
      })
    })
    child.send(plan,error=>{if(error)fail(error)})
  })
}
async function handoff({root,dataDir,work,manifest,publicKey,digest}){
  const plan={root,dataDir,work,manifest:verifyManifest({...manifest},publicKey),pid:process.pid}
  const {ids,nodeSha256,version}=prepare(plan)
  if(compareVersions(plan.manifest.version,version)<=0)throw Error('更新版本必须比当前版本新')
  if(fs.readdirSync(work).some(name=>name!=='package.zip'&&name!=='revar_forge'))throw Error('更新目录有其他文件，禁止启动安装助手')
  plan.ids=ids
  plan.digest=digest??await digestTree(path.join(work,'revar_forge'))
  if(plan.manifest.from && (plan.manifest.from!==version || plan.manifest.tree!==plan.digest))throw Error('增量更新的原版本或目标目录校验失败')
  if(!/^[a-f0-9]{64}$/.test(plan.digest))throw Error('缺少待安装目录摘要')
  const files=plan.files={work:ids.work,'package.zip':ids.zip}
  const copied=[]
  let child
  async function copy(from,name){
    const file=path.join(work,name)
    await fs.promises.copyFile(from,file,fs.constants.COPYFILE_EXCL)
    files[name]=stamp(regular(file))
    copied.push(name)
    return file
  }
  function discardCopies(){
    for(const name of copied){
      const file=path.join(work,name)
      try{if(stamp(regular(file))===files[name])fs.unlinkSync(file)}
      catch(error){if(error.code!=='ENOENT')console.warn('无法清理更新助手',error.message)}
    }
  }
  try{
    const node=await copy(path.join(root,nodeFile),'node.exe')
    if(await hashFile(node)!==nodeSha256)throw Error('更新助手的固定 Node 校验失败')
    const script=await copy(path.join(__dirname,'update-helper.cjs'),'update-helper.cjs')
    child=spawn(node,[script],{cwd:work,env:childEnv(dataDir),detached:true,windowsHide:true,stdio:['ignore','ignore','ignore','ipc']})
    await transfer(child,plan)
    return child.pid
  }catch(error){
    if(child?.pid&&child.exitCode===null&&child.signalCode===null)child.once('exit',discardCopies)
    else discardCopies()
    throw error
  }
}
module.exports={handoff,digestTree,confirmStartup}
