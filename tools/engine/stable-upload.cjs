'use strict'
const fs=require('node:fs')
const {join,resolve}=require('node:path')
const {execFileSync}=require('node:child_process')
const {verifyManifest,verifyBase,deltaIndex}=require('../../backend/update-fetch.cjs')
const {verifyCatalog}=require('../../backend/update-catalog.cjs')
const {historyName,verifyHistory}=require('../../backend/update-history.cjs')
const {regular,hashFile}=require('../../backend/update-helper.cjs')
const repo='revaraver/revar_forge'

async function releasePlan(root,key){
  const {version}=JSON.parse(fs.readFileSync(join(root,'package.json'),'utf8'))
  const dir=join(root,'.forge-runtime-release')
  if(!fs.lstatSync(dir).isDirectory())throw Error('发布目录不能是链接或目录联接')
  const assets=[]
  function read(name){
    const file=join(dir,name)
    regular(file)
    assets.push(name)
    return JSON.parse(fs.readFileSync(file,'utf8'))
  }
  async function payload({file,size,sha256}){
    const path=join(dir,file)
    if(regular(path).size!==BigInt(size)||await hashFile(path)!==sha256)throw Error('文件与签名清单不一致 '+file)
    assets.push(file)
  }
  const full=verifyManifest(read('update.json'),key)
  const described=verifyManifest(read('update-v2.json'),key)
  if(full.version!==version||full.from||full.notes||!described.notes||
    ['version','file','size','sha256'].some(field=>full[field]!==described[field])){
    throw Error('完整包清单、签名说明与 package.json 版本不一致')
  }
  const {rows}=verifyCatalog(read('versions.json'),key,version)
  const [current]=rows
  const base=verifyBase(read('nightly-base.json'),key)
  if(base.version!==version)throw Error('Nightly 基线与正式版版本不一致')
  await payload(base)
  if(rows.length>1){
    const {entries}=verifyHistory(read(historyName(version)),key,described)
    if(entries.length!==rows.length-1||entries.some((row,i)=>row.version!==rows[i].version)||entries[0].body!==described.notes){
      throw Error('累计更新说明与签名版本目录或本版说明不一致')
    }
  }
  // A delta-only release keeps the full ZIP locally for the next build.
  if(current.full)await payload(full)
  let tree
  for(const from of current.deltas){
    const delta=verifyManifest(read(deltaIndex(from)),key)
    if(delta.from!==from||delta.version!==version||delta.fullSha256!==full.sha256||(tree&&tree!==delta.tree)){
      throw Error(`v${from} 增量清单与本次发布不一致`)
    }
    tree=delta.tree
    await payload(delta)
  }
  return {dir,tag:'v'+version,version,notes:described.notes,assets}
}

function gh(args,options){
  return execFileSync('gh',args,{encoding:'utf8',windowsHide:true,...options}).trim()
}

function publish({dir,tag,version,notes,assets},run){
  const api=(path,...args)=>run(['api',`repos/${repo}/${path}`,...args])
  // The public repository has its own history. Pin both reads and the tag to one main commit.
  const commit=api('git/ref/heads/main','--jq','.object.sha')
  if(!/^[0-9a-f]{40}$/.test(commit))throw Error('无法确定远程 main 提交')
  const source=file=>api(`contents/${file}?ref=${commit}`,'-H','Accept: application/vnd.github.raw+json')
  if(JSON.parse(source('package.json')).version!==version||source('src/release-notes.txt').replace(/\r\n?/g,'\n').trim()!==notes){
    throw Error(`远程 main 的版本或说明与 ${tag} 签名清单不一致`)
  }
  // GitHub uses an existing tag even when --target is supplied.
  const tags=JSON.parse(api(`git/matching-refs/tags/${tag}`))
  if(tags.some(item=>item.ref===`refs/tags/${tag}`))throw Error(`${tag} 标签已存在，拒绝重复发布`)
  return run(['release','create',tag,...assets,'--repo',repo,'--target',commit,'--title',`revar_forge ${tag}`,'--notes-file','-'],
    {cwd:dir,input:notes})
}

async function main(args,{root=resolve(__dirname,'../..'),key=require('../../backend/update-key.cjs'),run=gh}={}){
  if(args.length&&!(args.length===1&&args[0]==='--publish'))throw Error('用法：node tools/engine/stable-upload.cjs [--publish]')
  const plan=await releasePlan(root,key)
  const preview=[`${repo} · ${plan.tag}`,plan.notes,...plan.assets].join('\n')
  if(!args.length)return `离线预览（未发布）\n${preview}`
  return publish(plan,run)
}

if(require.main===module)main(process.argv.slice(2)).then(console.log,error=>{console.error(error.message);process.exitCode=1})
module.exports={main}
