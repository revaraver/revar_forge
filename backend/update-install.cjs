'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {spawn}=require('node:child_process')
const {verifyStep,compareVersions,nightlyBase,BASE_FILE}=require('./update-fetch.cjs')
const {digestTree,hashFile,prepare,childEnv,confirmStartup,nodeFile,regular,stamp}=require('./update-helper.cjs')

// Pass the authenticated plan over a private IPC channel. In particular, the
// expected digest must never be reloaded from the writable staging directory.
function transfer(child,plan){
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>fail(Object.assign(Error('等待更新助手就绪超时'),{code:'ETIMEDOUT'})),plan.temporaryElevation?150000:30000)
    const stopped=()=>fail(Error('更新助手在交接前退出'))
    function fail(error){
      clearTimeout(timer)
      child.off('message',ready)
      if(child.connected)child.disconnect()
      reject(error)
    }
    child.once('error',fail)
    child.once('exit',stopped)
    child.once('disconnect',stopped)
    function ready(reply){
      if(!reply?.ready||!child.connected)return fail(Error(reply?.error||'更新助手未就绪'))
      clearTimeout(timer)
      child.off('disconnect',stopped)
      child.send('install',error=>{
        if(error)return fail(error)
        child.off('exit',stopped)
        child.unref()
        resolve()
      })
    }
    child.once('message',ready)
    child.send(plan,error=>{if(error)fail(error)})
  })
}
async function handoff({root,dataDir,work,manifest,publicKey,nightlyKey,digest,steps=[manifest],downgrade=false,temporaryElevation=false}){
  const plan={root,dataDir,work,manifest:verifyStep({...manifest},publicKey,nightlyKey),pid:process.pid,temporaryElevation}
  const {ids,nodeSha256,version}=prepare(plan)
  const direction=compareVersions(plan.manifest.version,version)
  if(direction===0||downgrade!==(direction<0))throw Error('安装方向与所选版本不符')
  if(downgrade&&compareVersions(plan.manifest.version,'0.3.8')<0)throw Error('目标版本无法读取分叉数据块')
  let base=version
  for(const [i,item] of steps.entries()){
    const step=verifyStep(item,publicKey,nightlyKey)
    if(nightlyBase(step.version)){
      if(i!==steps.length-1||step.from!==(nightlyBase(base)??base))throw Error('Nightly 与正式版基线不匹配')
    }else if(step.file===BASE_FILE){
      const nightly=nightlyBase(base)
      if(i!==0||(nightly??base)!==step.version||!nightly&&(!steps[1]?.from||nightlyBase(steps[1].version))){
        throw Error('只能还原当前版本的正式基线，Stable 还原后必须继续增量升级')
      }
    }else if(step.from?step.from!==base:i!==0)throw Error('增量更新的原版本与补丁链不符')
    base=step.version
  }
  if(steps.at(-1)?.signature!==plan.manifest.signature)throw Error('安装目标与补丁链不符')
  if(fs.readdirSync(work).some(name=>name!=='package.zip'&&name!=='revar_forge'))throw Error('更新目录有其他文件，禁止启动安装助手')
  plan.ids=ids
  plan.digest=digest??await digestTree(path.join(work,'revar_forge'))
  if(plan.manifest.tree&&plan.manifest.tree!==plan.digest)throw Error('增量更新的目标目录校验失败')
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
    if(temporaryElevation)await copy(path.join(__dirname,'update-elevation.cjs'),'update-elevation.cjs')
    child=spawn(node,[script],{cwd:work,env:childEnv(dataDir),detached:true,windowsHide:true,stdio:['ignore','ignore','ignore','ipc']})
    await transfer(child,plan)
    return child.pid
  }catch(error){
    // The copied node.exe is locked until exit. A cancelled update can be
    // retried as soon as handoff rejects, using the same verified download.
    if(child?.pid&&child.exitCode===null&&child.signalCode===null){
      // A timed-out helper may itself be stuck. Keep the desktop responsive.
      if(error.code==='ETIMEDOUT'){
        child.once('exit',discardCopies)
        child.unref()
        throw error
      }
      await new Promise(resolve=>child.once('exit',resolve))
    }
    discardCopies()
    throw error
  }
}
module.exports={handoff,digestTree,confirmStartup}
