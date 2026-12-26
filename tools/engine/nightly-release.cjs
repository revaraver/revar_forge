'use strict'
// The publishing job runs this file from main without installing dependencies.
const fs=require('node:fs')
const {join}=require('node:path')
const {execFileSync}=require('node:child_process')
const {sign,createHash}=require('node:crypto')
const {nightlyBase,nightlyBytes,verifyNightly,fetchNightlyBase,downloadRelease,compareVersions}=require('../../backend/update-fetch.cjs')
const publicKey=require('../../backend/update-key.cjs')
const formatNotes=require('./nightly-notes.cjs')
const {version:from}=require('../../package.json')
const {GITHUB_RUN_NUMBER:run,GITHUB_SHA:commit,GITHUB_REPOSITORY:repo}=process.env
const [major,minor,patch]=from.split('.')
const version=`${major}.${minor}.${Number(patch)+1}-nightly.${run}`
const file=`revar_forge-v${version}-windows-x64.delta`
const dir='nightly-output',dest=join(dir,file)
const gh=(...args)=>execFileSync('gh',args,{encoding:'utf8',windowsHide:true}).trim()
const api=(path,...args)=>JSON.parse(gh('api',`repos/${repo}/${path}`,...args))
const head=()=>api('git/ref/heads/nightly').object.sha

async function build(base){
  fs.mkdirSync(dir)
  const input=join(dir,'stable.bin')
  await downloadRelease({manifest:base,publicKey,dest:input})
  execFileSync(process.execPath,[join(__dirname,'nightly.cjs'),'build',input,version,dest],{stdio:'inherit',windowsHide:true})
  console.log(`v${from} → ${version} (${fs.statSync(dest).size} bytes)`)
}

function publish(base,key){
  if(repo!=='revaraver/revar_forge'||process.env.GITHUB_REF!=='refs/heads/nightly'||!['push','workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME))throw Error('仅允许正式仓库的 nightly 分支发布')
  if(head()!==commit)return console.log('已有更新的提交，保留当前发布。')
  if(fs.readdirSync(dir).join(',')!==file)throw Error('构建产物与正式版基线不一致')
  const stat=fs.lstatSync(dest)
  if(!stat.isFile()||stat.size>64*1024*1024)throw Error('业务补丁异常或过大')
  const content=fs.readFileSync(dest)
  if(content.toString('ascii',0,8)!=='RFDELTA1')throw Error('无效业务补丁')
  const fields={version,from,file,size:content.length,sha256:createHash('sha256').update(content).digest('hex'),
    baseSha256:base.sha256,baseSize:base.size,commit}
  const signed=verifyNightly({...fields,signature:sign(null,nightlyBytes(fields),key).toString('base64')})
  const title=`Nightly v${version}`,notes=join(dir,'notes.md'),index=join(dir,'nightly.json')
  // The REST commit response also includes patches, which can exceed execFileSync's buffer.
  const changes=formatNotes(api(`git/commits/${commit}`).message)
  const described={...fields,notes:changes}
  const current=verifyNightly({...described,signature:sign(null,nightlyBytes(described),key).toString('base64')})
  const modern=join(dir,'nightly-v2.json')
  fs.writeFileSync(modern,JSON.stringify(current,null,2)+'\n')
  fs.writeFileSync(notes,`基于 [Stable v${from}](https://github.com/${repo}/releases/tag/v${from}) 的独立增量。\n\n${changes}\n\n提交 [${commit.slice(0,10)}](https://github.com/${repo}/commit/${commit}) · [累计改动](https://github.com/${repo}/compare/v${from}...${commit})\n\n请先备份数据。打开「设置 → 关于」，在「更新通道」选择 Nightly，然后点击「检查更新」。无需安装之前的预览版。\n`)
  fs.writeFileSync(index,JSON.stringify(signed,null,2)+'\n')
  const releases=api('releases?per_page=100','--jq',
    'map({tag_name,draft,prerelease,name,assets: [.assets[] | {name}]})')
  if(releases.find(r=>!r.draft&&!r.prerelease)?.tag_name!==`v${from}`)throw Error('请先将最新正式版合入 nightly')
  const previous=releases.find(r=>r.tag_name==='nightly')
  const opts=['--repo',repo,'--title',title,'--notes-file',notes,'--prerelease','--latest=false']
  if(!previous){
    gh('release','create','nightly',dest,index,modern,'--target',commit,...opts)
  }else{
    if(!previous.prerelease||previous.draft)throw Error('预发行标签被占用')
    const last=previous.name?.match(/^Nightly v(.+)$/)?.[1]
    if(!nightlyBase(last)||compareVersions(version,last)<0)throw Error('禁止回退 Nightly 发布版本')
    if(last===version&&[file,'nightly.json','nightly-v2.json'].every(name=>previous.assets.some(a=>a.name===name)))return console.log('本次构建已经发布')
    gh('release','upload','nightly',dest,'--repo',repo,'--clobber')
    // Advance the pointer only after the new uniquely named payload is available.
    gh('release','upload','nightly',index,modern,'--repo',repo,'--clobber')
    api('git/refs/tags/nightly','-X','PATCH','-f',`sha=${commit}`,'-F','force=true')
    gh('release','edit','nightly',...opts)
    for(const asset of previous.assets){
      const v=asset.name.match(/^revar_forge-v([\d.]+-nightly\.\d+)-windows-x64\.delta$/)?.[1]
      if(nightlyBase(v)&&v!==version&&v!==last)gh('release','delete-asset','nightly',asset.name,'--repo',repo,'--yes')
    }
  }
  console.log(`${title} · ${commit} · ${signed.size} bytes`)
}

async function main(){
  const key=process.env.NIGHTLY_SIGNING_KEY
  delete process.env.NIGHTLY_SIGNING_KEY
  if(nightlyBase(version)!==from||!/^[a-f0-9]{40}$/.test(commit||''))throw Error('无效的 Actions 版本号或提交')
  const base=await fetchNightlyBase({version:from,publicKey})
  if(process.argv[2]==='build')return build(base)
  if(process.argv[2]==='publish')return publish(base,key)
  throw Error('需要指定 build 或 publish')
}
main().catch(error=>{console.error(error.message);process.exitCode=1})
