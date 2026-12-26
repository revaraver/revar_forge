'use strict'
const fs=require('node:fs')
const path=require('node:path')

function releaseTarget(root,args){
  if(args.length!==1||args[0]!=='--sync-release')throw Error('请单独使用 --sync-release 同步分发版')
  const output=path.join(root,'revar_forge')
  if(!fs.lstatSync(output,{throwIfNoEntry:false})?.isDirectory()||!fs.existsSync(path.join(output,'.forge-standalone')))
    throw Error('请先将正式版或 Nightly 解压到 '+output+'，不能使用目录联接')
  const pkg=JSON.parse(fs.readFileSync(path.join(output,'package.json'),'utf8'))
  if(pkg.name!=='revar_forge'||pkg.forgeChannel!=='release')throw Error('目标不是正式版或 Nightly '+output)
  return output
}

// Local builds retain both installed package manifests and the exact runtime
// used to reconstruct Nightly from its signed Stable base.
function stageLock(output,stage,{policySha256,extensionSha256},changes){
  const file='runtime/lock.json',dest=path.join(output,file),from=path.join(stage,file)
  if(!fs.lstatSync(dest).isFile())throw Error('同步目标必须是普通文件 '+dest)
  const installed=JSON.parse(fs.readFileSync(dest,'utf8'))
  const changed=installed.policySha256!==policySha256||installed.extensionSha256!==extensionSha256
  if(!changed&&!changes.length)return
  const {version}=JSON.parse(fs.readFileSync(path.join(output,'package.json'),'utf8'))
  const mark=!installed.localBuild&&require('../../backend/update-fetch.cjs').isVersion(version)
  if(!mark&&!changed)return
  if(mark)installed.localBuild=true
  fs.writeFileSync(from,JSON.stringify({...installed,policySha256,extensionSha256},null,2)+'\n')
  changes.push({from,dest,order:rank(file)})
}

// Publish assets before the HTML entry. Old asset names still serve open windows.
const rank=file=>file==='dist-v2/index.html'?2:file==='runtime/lock.json'?1:file.startsWith('backend/forge-')?-1:0
function syncFiles(output,stage,releaseHashes){
  const runtimePath=releaseHashes&&require('../../backend/nightly-tree.cjs').runtimePath
  const changes=[]
  for(const entry of fs.readdirSync(stage,{recursive:true,withFileTypes:true})){
    const from=path.join(entry.parentPath,entry.name)
    const file=path.relative(stage,from).split(path.sep).join('/')
    if(releaseHashes&&(file==='package.json'||file==='resources/app/package.json'||file==='.forge-standalone'||
      /\.exe$/i.test(file)||runtimePath(file)))continue
    const dest=path.join(output,file)
    const current=fs.lstatSync(dest,{throwIfNoEntry:false})
    if(entry.isDirectory()){
      if(current&&!current.isDirectory())throw Error('同步目录被占用或存在目录联接 '+dest)
      continue
    }
    if(!entry.isFile()||current&&!current.isFile())throw Error('同步目标必须是普通文件 '+dest)
    if(current&&current.size===fs.statSync(from).size&&fs.readFileSync(from).equals(fs.readFileSync(dest)))continue
    changes.push({from,dest,order:rank(file)})
  }
  if(releaseHashes)stageLock(output,stage,releaseHashes,changes)
  for(const {from,dest} of changes.sort((a,b)=>a.order-b.order)){
    fs.mkdirSync(path.dirname(dest),{recursive:true})
    fs.renameSync(from,dest)
  }
  console.log(`已同步${releaseHashes?'分发版':'独立版'}业务代码，更新 ${changes.length} 个文件，未移动运行程序`,output)
}
module.exports={releaseTarget,syncFiles}
