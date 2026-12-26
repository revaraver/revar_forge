'use strict'
// The publishing job runs this file from main without installing dependencies.
const fs=require('node:fs')
const {join}=require('node:path')
const {execFileSync}=require('node:child_process')
const {sign,createHash}=require('node:crypto')
const {nightlyBase,nightlyBytes,verifyNightly,fetchNightly,fetchHistory,fetchNightlyBase,downloadRelease,compareVersions}=require('../../backend/update-fetch.cjs')
const {historyName,historyBytes,verifyHistory,LAST_LEGACY_NIGHTLY,manifestNotes}=require('../../backend/update-history.cjs')
const publicKey=require('../../backend/update-key.cjs')
const nightlyKey=require('../../backend/nightly-key.cjs')
const {commitNotes}=require('./nightly-notes.cjs')
const {version:from}=require('../../package.json')
const repo='revaraver/revar_forge',dir='nightly-output'
const pointer='nightly-v2.json',backup='nightly-v2.previous.json'
// Keep the withdrawn preview's number and commit, never a release or an asset for it.
const withdrawn={version:LAST_LEGACY_NIGHTLY,from:nightlyBase(LAST_LEGACY_NIGHTLY),commit:'79da0d94931e92e7289e20a7d5e05042e25b979e'}
const filename=version=>`revar_forge-v${version}-windows-x64.delta`
const gh=(...args)=>execFileSync('gh',args,{encoding:'utf8',windowsHide:true}).trim()
const head=()=>gh('api',`repos/${repo}/git/ref/heads/nightly`,'--jq','.object.sha')

function canPublish({GITHUB_EVENT_NAME,GITHUB_REF,GITHUB_REPOSITORY}){
  return GITHUB_EVENT_NAME==='workflow_dispatch'&&GITHUB_REF==='refs/heads/nightly'&&GITHUB_REPOSITORY===repo
}

// Read the release assets by name, never the mutable title, tag SHA or Actions run number.
function published(run=gh,key=nightlyKey){
  const releases=`repos/${repo}/releases`
  if(run('api',`${releases}/latest`,'--jq','.tag_name')!==`v${from}`)throw Error('请先将最新正式版合入 nightly')
  const row=run('api',`${releases}?per_page=100`,'--paginate','--jq',
    '.[] | select(.tag_name=="nightly") | {draft,prerelease,assets:[.assets[] | select(.state=="uploaded") | .name]}')
  if(!row)return {last:null,assets:[]}
  const {draft,prerelease,assets}=JSON.parse(row)
  if(draft||!prerelease)throw Error('预发行标签被占用')
  // --clobber deletes before uploading. A failed switch may leave only the saved signed pointer.
  const name=assets.includes(pointer)?pointer:backup
  if(!assets.includes(name))throw Error('已发布的 Nightly 缺少签名清单，拒绝重新编号')
  const last=verifyNightly(JSON.parse(run('release','download','nightly','--repo',repo,'--pattern',name,'--output','-')),key)
  if(!last.notes)throw Error('Nightly 清单缺少更新说明')
  return {last,assets}
}

function changesSince(start,commit){
  // An empty range is normal at a new Stable tag or after a branch rewind.
  if(!execFileSync('git',['rev-list','-1',`${start}..${commit}`,'--'],{windowsHide:true}).length)return null
  return commitNotes(start,commit)
}

async function releasePlan({base,commit,last,prBase,fetch,key=nightlyKey,log=changesSince}){
  if(!/^[a-f0-9]{40}$/.test(commit)||prBase&&!/^[a-f0-9]{40}$/.test(prBase))throw Error('无效的 Actions 提交')
  const prior=last??withdrawn,same=prior.from===base.version
  if(!prBase&&compareVersions(prior.from,base.version)>0)throw Error('禁止回退 Nightly 正式基线')
  const start=prBase||(same?prior.commit:`refs/tags/v${base.version}`)
  if(start===commit)return null
  const notes=log(start,commit)
  if(notes===null)return null
  const [major,minor,patch]=base.version.split('.')
  const number=same?Number(prior.version.split('-nightly.')[1])+1:1
  const version=`${major}.${minor}.${Number(patch)+1}-nightly.${number}`
  if(nightlyBase(version)!==base.version)throw Error('无效的 Nightly 版本号')
  let previous=[]
  if(same&&!last){
    // The old client showed just the message of the tip commit. Carry it in the new history only.
    previous=[{version:prior.version,body:log(`${prior.commit}^`,prior.commit)}]
  }else if(same){
    if(last.baseSha256!==base.sha256||last.baseSize!==base.size)throw Error('已发布的 Nightly 基线与正式版不一致')
    const index=await fetchHistory({version:last.version,fetch})
    if(index===null){
      // The first public preview predates signed histories. Never truncate a later series on 404.
      if(last.version!==LAST_LEGACY_NIGHTLY)throw Error('缺少上一版签名历史')
      previous=[{version:last.version,body:last.notes}]
    }else{
      const {entries}=verifyHistory(index,key,last)
      if(manifestNotes(entries[0].body)!==last.notes)throw Error('上一版历史与清单说明不一致')
      previous=entries.map(({version,body})=>({version,body}))
    }
  }
  return {version,commit,baseSha256:base.sha256,baseSize:base.size,notes,previous}
}

async function build(base,plan){
  fs.mkdirSync(dir)
  const input=join(dir,'stable.bin'),dest=join(dir,filename(plan.version)),planFile=join(dir,'plan.json')
  fs.writeFileSync(planFile,JSON.stringify(plan))
  await downloadRelease({manifest:base,publicKey,dest:input})
  execFileSync(process.execPath,[join(__dirname,'nightly.cjs'),'build',input,planFile,dest],{stdio:'inherit',windowsHide:true})
  console.log(`v${from} → ${plan.version} (${fs.statSync(dest).size} bytes)`)
  fs.appendFileSync(process.env.GITHUB_OUTPUT,'built=true\n')
}

function signRelease(plan,content,key,verifyKey=nightlyKey){
  const {version,baseSha256,baseSize,commit,notes,previous}=plan
  const sha256=createHash('sha256').update(content).digest('hex')
  const fields={version,from:nightlyBase(version),file:filename(version),size:content.length,sha256,baseSha256,baseSize,commit}
  const signed=(data,encode)=>({...data,signature:sign(null,encode(data),key).toString('base64')})
  const legacy=verifyNightly(signed(fields,nightlyBytes),verifyKey)
  const current=verifyNightly(signed({...fields,notes:manifestNotes(notes)},nightlyBytes),verifyKey)
  const entries=[{version,body:notes},...previous]
  const history=verifyHistory(signed({version,sha256,entries},historyBytes),verifyKey,current)
  return {legacy,current,history}
}

function publish({plan,last,assets,key,verifyKey,folder=dir,run=gh}){
  if(compareVersions(plan.version,withdrawn.version)<=0)throw Error('禁止重新发布已撤下的 Nightly 版本')
  const {version,commit}=plan,file=filename(version),dest=join(folder,file)
  // Recompute the plan on trusted main, including every message and the exact signed base.
  const built=join(folder,'plan.json'),expected=JSON.stringify(plan),info=fs.lstatSync(built)
  if(!info.isFile()||info.size!==Buffer.byteLength(expected)||fs.readFileSync(built,'utf8')!==expected)throw Error('构建与签名的发布计划不一致')
  const stat=fs.lstatSync(dest)
  if(!stat.isFile()||stat.size>64*1024*1024)throw Error('业务补丁异常或过大')
  const content=fs.readFileSync(dest)
  if(content.toString('ascii',0,8)!=='RFDELTA1')throw Error('无效业务补丁')
  const {legacy,current,history}=signRelease(plan,content,key,verifyKey)
  const text=JSON.stringify(history)
  if(Buffer.byteLength(text)>8*1024*1024)throw Error('Nightly 签名历史超过 8 MiB，无法发布')
  const write=(name,data)=>{
    const path=join(folder,name)
    fs.writeFileSync(path,data,{flag:'wx'})
    return path
  }
  const record=write(historyName(version),text),index=write('nightly.json',JSON.stringify(legacy)),modern=write(pointer,JSON.stringify(current))
  const title=`Nightly v${version}`
  const notes=write('notes.md',`基于 [Stable v${current.from}](https://github.com/${repo}/releases/tag/v${current.from}) 的独立增量。\n\n${current.notes}\n\n提交 [${commit.slice(0,10)}](https://github.com/${repo}/commit/${commit}) · [累计改动](https://github.com/${repo}/compare/v${current.from}...${commit})\n\n请先备份数据。打开「设置 → 关于」，在「更新通道」选择 Nightly，然后点击「检查更新」。无需安装之前的预览版。\n`)
  const opts=['--repo',repo,'--title',title,'--notes-file',notes,'--prerelease','--latest=false']
  if(!last){
    // gh creates a draft and publishes it only after all the assets are available.
    run('release','create','nightly',dest,record,index,modern,'--target',commit,...opts)
  }else{
    const upload=path=>run('release','upload','nightly',path,'--repo',repo,'--clobber')
    upload(dest)
    upload(record)
    if(assets.includes(pointer))upload(write(backup,JSON.stringify(last)))
    for(const name of assets){
      const v=name.match(/^revar_forge-v([\d.]+-nightly\.\d+)-windows-x64\.delta$/)?.[1] || name.match(/^history-v([\d.]+-nightly\.\d+)\.json$/)?.[1]
      if(nightlyBase(v)&&v!==version&&v!==last.version)run('release','delete-asset','nightly',name,'--repo',repo,'--yes')
    }
    run('api',`repos/${repo}/git/refs/tags/nightly`,'-X','PATCH','-f',`sha=${commit}`,'-F','force=true')
    run('release','edit','nightly',...opts)
    upload(index)
    // This signed pointer is the commit point. Nothing after it may consume a failed number.
    upload(modern)
  }
  console.log(`${title} · ${commit} · ${current.size} bytes`)
}

async function main(action){
  const {GITHUB_SHA:commit,PR_BASE_SHA,NIGHTLY_SIGNING_KEY:key}=process.env
  delete process.env.NIGHTLY_SIGNING_KEY
  const official=canPublish(process.env)
  if(action!=='build'&&action!=='publish')throw Error('需要指定 build 或 publish')
  if(action==='publish'&&!official)throw Error('仅允许在正式仓库的 nightly 分支手动发布')
  if(official&&head()!==commit)return console.log('已有更新的提交，保留当前发布。')
  const state=official?published():{last:await fetchNightly()}
  const base=await fetchNightlyBase({version:from,publicKey})
  const plan=await releasePlan({base,commit,last:state.last,prBase:PR_BASE_SHA})
  if(!plan)return console.log('没有新提交，跳过 Nightly 构建和发布。')
  if(action==='build')return build(base,plan)
  return publish({plan,...state,key})
}
if(require.main===module)main(process.argv[2]).catch(error=>{console.error(error.message);process.exitCode=1})
module.exports={canPublish,published,releasePlan,signRelease,publish}
