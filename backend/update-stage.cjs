'use strict'
const fs=require('node:fs/promises')
const {join}=require('node:path')
const {applyDelta}=require('./update-delta.cjs')
const {checkRelease}=require('./update-unpack.cjs')
const {randomUUID}=require('node:crypto')
const {downloadRelease,nightlyBase,BASE_FILE,verifyStep}=require('./update-fetch.cjs')
const {hashFile}=require('./update-helper.cjs')

const cachePath=(dataDir,m)=>join(dataDir,`nightly-base-${m.baseSha256??m.sha256}.delta`)
async function cachedBase(dataDir,m){
  const file=cachePath(dataDir,m)
  const stat=await fs.lstat(file).catch(error=>{if(error.code!=='ENOENT')throw error})
  return !!stat&&stat.isFile()&&stat.nlink===1&&stat.size===(m.baseSize??m.size)&&await hashFile(file)===(m.baseSha256??m.sha256)
}

// Keep completed packages until the whole download succeeds. A retry only
// reuses verified regular files belonging to this desktop's private workdir.
async function downloadSteps({steps,work,dataDir,publicKey,nightlyKey,fetch,signal,progress}){
  let total=0
  for(const step of steps){
    signal.throwIfAborted()
    const dest=join(work,step.file)
    const options={manifest:step,publicKey,nightlyKey,fetch,signal,onProgress:n=>progress(total+n)}
    if(nightlyBase(step.version)||step.file===BASE_FILE){
      verifyStep(step,publicKey,nightlyKey)
      const file=cachePath(dataDir,step)
      if(!await cachedBase(dataDir,step)){
        const tmp=file+'.'+randomUUID()
        try{
          await downloadRelease({...options,dest:tmp,base:step.file!==BASE_FILE})
          await fs.rename(tmp,file)
        }finally{await fs.rm(tmp,{force:true})}
        if(step.file!==BASE_FILE)total+=step.baseSize
      }
    }
    const prior=await fs.lstat(dest).catch(error=>{if(error.code!=='ENOENT')throw error})
    if(prior){
      if(!prior.isFile()||prior.nlink!==1||prior.size!==step.size||await hashFile(dest)!==step.sha256){
        throw Object.assign(Error('临时更新文件已变化，请重新检查版本'),{code:'CACHE_CHANGED'})
      }
    }else if(step.file===BASE_FILE){
      await fs.copyFile(cachePath(dataDir,step),dest,fs.constants.COPYFILE_EXCL)
    }else await downloadRelease({...options,dest})
    total+=step.size
    if(prior||step.file===BASE_FILE)progress(total)
  }
}

async function rebuild({steps,work,root,dataDir,signal,installedRoots,unpack,digest}){
  const dir=join(work,'revar_forge'),dest=join(work,'package.zip'),prior=join(work,'base')
  let tree
  for(const [index,step] of steps.entries()){
    signal.throwIfAborted()
    if(index)await fs.rename(dir,prior)
    await fs.rename(join(work,step.file),dest)
    const base=index?prior:root
    if(nightlyBase(step.version)||step.file===BASE_FILE){
      const restore=step.file===BASE_FILE
      const baseFile=restore?dest:cachePath(dataDir,step)
      if(await hashFile(baseFile)!==(restore?step.sha256:step.baseSha256)||(!restore&&await hashFile(dest)!==step.sha256)){
        throw Error('Nightly 基线或增量文件已变化，请重新检查更新')
      }
      await require('./nightly-tree.cjs').rebuildNightly({root:base,baseFile,dest:restore?null:dest,dir,
        version:step.version,from:step.from??step.version,signal})
      await checkRelease(dir,step.version)
      tree=await digest(dir)
    }else if(step.from){
      await applyDelta({base,dest,root:dir,signal,managedRoots:index?undefined:await installedRoots(base)})
      await checkRelease(dir,step.version)
      tree=await digest(dir)
      if(tree!==step.tree)throw Error(`重建 v${step.version} 后的程序目录与发行签名不符`)
    }else{
      await unpack({work,manifest:step})
      if(steps.length===1)tree=await digest(dir)
    }
    if(index)await fs.rm(prior,{recursive:true})
    if(index<steps.length-1)await fs.unlink(dest)
  }
  signal.throwIfAborted()
  return tree
}
module.exports={downloadSteps,rebuild,cachedBase}
