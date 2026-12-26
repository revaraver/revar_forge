'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const {basename,join}=require('node:path')
const {generateKeyPairSync}=require('node:crypto')
const {canPublish,published,releasePlan,signRelease,publish}=require('./nightly-release.cjs')
const {commitNotes}=require('./nightly-notes.cjs')
const {verifyNightly}=require('../../backend/update-fetch.cjs')
const {historyName,verifyHistory,manifestNotes}=require('../../backend/update-history.cjs')
const {version:from}=require('../../package.json')
const {publicKey:key,privateKey}=generateKeyPairSync('ed25519')
const base={version:'0.5.0',sha256:'1'.repeat(64),size:5}
const commit='a'.repeat(40),next='b'.repeat(40)
const preview=n=>`0.5.1-nightly.${n}`
const old={version:preview(5),commit:'c'.repeat(40),baseSha256:base.sha256,baseSize:base.size,notes:'首个预览',previous:[]}
const last=signRelease(old,Buffer.from('five'),privateKey,key).current
const missing=async()=>new Response(null,{status:404})
const input={base,commit,key,last,fetch:missing,log:()=> '修复预览'}
const response=record=>async url=>{
  assert.equal(url.split('/').at(-1),historyName(record.version))
  return Response.json(record)
}

test('仅正式仓库 nightly 分支的手动触发允许发布',()=>{
  const manual={GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REF:'refs/heads/nightly',GITHUB_REPOSITORY:'revaraver/revar_forge'}
  assert.equal(canPublish(manual),true)
  for(const GITHUB_EVENT_NAME of ['push','pull_request','schedule',undefined])assert.equal(canPublish({...manual,GITHUB_EVENT_NAME}),false)
  for(const GITHUB_REF of ['refs/heads/main','refs/tags/nightly'])assert.equal(canPublish({...manual,GITHUB_REF}),false)
  assert.equal(canPublish({...manual,GITHUB_REPOSITORY:'fork/revar_forge'}),false)
})

test('撤下 .5 后无新提交不重发，新提交从 .6 开始，累计说明沿用 .5 的提交正文',async()=>{
  const tip='79da0d94931e92e7289e20a7d5e05042e25b979e'
  const state=published((command,path)=>{
    assert.equal(command,'api')
    if(path.endsWith('/latest'))return `v${from}`
    assert.match(path,/\/releases\?/)
    return ''
  })
  assert.deepEqual(state,{last:null,assets:[]})
  const request={...input,...state,fetch:()=>assert.fail('撤下的版本没有在线历史')}
  assert.equal(await releasePlan({...request,commit:tip}),null)
  const plan=await releasePlan({...request,log:(start,end)=>`${start}..${end}`})
  assert.equal(plan.version,preview(6))
  assert.equal(plan.notes,`${tip}..${commit}`)
  assert.deepEqual(plan.previous,[{version:preview(5),body:`${tip}^..${tip}`}])
  const {current,history}=signRelease(plan,Buffer.from('six'),privateKey,key)
  const seventh=await releasePlan({...request,commit:next,last:current,fetch:response(history)})
  assert.equal(seventh.version,preview(7))
  assert.deepEqual(seventh.previous,[{version:preview(6),body:plan.notes},...plan.previous])
})

test('首次迁移保留 .5，按整个提交范围生成 .6，重跑同一提交不再编号',async()=>{
  const log=(start,end)=>commitNotes(start,end,(_command,args)=>{
    assert.ok(args.includes(`${last.commit}..${commit}`))
    return '最后一笔\n\0中间提交\r\n\r\n详细说明\n\0更早的提交\n\0'
  })
  const plan=await releasePlan({...input,log})
  assert.equal(plan.version,preview(6))
  assert.equal(plan.notes,'最后一笔\n\n中间提交\n\n详细说明\n\n更早的提交')
  assert.deepEqual(plan.previous,[{version:preview(5),body:old.notes}])
  const {current,history}=signRelease(plan,Buffer.from('six'),privateKey,key)
  assert.equal(verifyNightly(current,key).notes,plan.notes)
  assert.equal(await releasePlan({...input,last:current}),null)
  const seventh=await releasePlan({...input,commit:next,last:current,fetch:response(history)})
  assert.equal(seventh.version,preview(7))
  assert.deepEqual(seventh.previous,[{version:preview(6),body:plan.notes},...plan.previous])
})

test('更换正式基线从 .1 开始，旧版本说明不带入新系列，PR 从合并基点取说明',async()=>{
  const fresh={...base,version:'0.5.1'}
  const plan=await releasePlan({...input,base:fresh,log:start=>start})
  assert.equal(plan.version,'0.5.2-nightly.1')
  assert.equal(plan.notes,'refs/tags/v0.5.1')
  assert.deepEqual(plan.previous,[])
  assert.deepEqual(await releasePlan({...input,base:fresh,last:null,log:start=>start}),plan)
  assert.equal(await releasePlan({...input,base:fresh,last:null,log:()=>null}),null)
  const pr=await releasePlan({...input,prBase:next,log:start=>start})
  assert.equal(pr.notes,next)
  await assert.rejects(releasePlan({...input,base:{...base,version:'0.4.9'}}),/回退/)
  await assert.rejects(releasePlan({...input,base:{...base,size:7}}),/基线/)
})

test('长提交保留全文和靠后的改动，短清单标记按 UTF-8 字节启用，续发仍使用完整说明',async()=>{
  const text='𠀀'.repeat(3500)
  const log=()=>commitNotes(last.commit,commit,()=>`${text}\n\0不能漏掉\n\0`)
  const plan=await releasePlan({...input,log})
  const {current,history}=signRelease(plan,Buffer.from('long'),privateKey,key)
  assert.equal(current.notes,'𠀀'.repeat(2800)+'\n…（完整说明见累计更新）')
  assert.equal(manifestNotes('a'.repeat(12286)),'a'.repeat(12286))
  assert.equal(verifyHistory(history,key,current).entries[0].body,text+'\n\n不能漏掉')
  const later=await releasePlan({...input,commit:next,last:current,fetch:response(history)})
  assert.equal(later.previous[0].body,plan.notes)
})

test('签名历史缺失、被篡改或来自另一份补丁时拒绝续发',async()=>{
  const plan=await releasePlan(input)
  const {current,history}=signRelease(plan,Buffer.from('six'),privateKey,key)
  const request={...input,commit:next,last:current}
  await assert.rejects(releasePlan(request),/缺少上一版签名历史/)
  const other=signRelease(plan,Buffer.from('different'),privateKey,key)
  await assert.rejects(releasePlan({...request,fetch:response(other.history)}),/目标版本/)
  history.entries[1].body='篡改'
  await assert.rejects(releasePlan({...request,fetch:response(history)}),/签名/)
})

test('先上传补丁和签名历史，切换失败后可从旧签名续发同一版本，拒绝未签名的回退',async t=>{
  const folder=fs.mkdtempSync(join(tmpdir(),'forge-nightly-publish-'))
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
  const pointer='nightly-v2.json',assets=new Map([[pointer,JSON.stringify(last)]])
  const run=(command,action,...args)=>{
    if(command==='api'&&action.endsWith('/latest'))return 'v'+from
    if(command==='api'&&action.includes('releases?'))return JSON.stringify({draft:false,prerelease:true,assets:[...assets.keys()]})
    if(action==='download')return assets.get(args[args.indexOf('--pattern')+1])
    if(action==='upload'){
      const path=args[1],name=basename(path)
      if(name==='nightly.json'||name===pointer){
        const manifest=verifyNightly(JSON.parse(fs.readFileSync(path,'utf8')),key)
        assert.ok(assets.has(manifest.file))
        verifyHistory(JSON.parse(assets.get(historyName(manifest.version))),key,manifest)
      }
      if(name===pointer){
        assets.delete(pointer)
        throw Error('上传中断')
      }
      assets.set(name,fs.readFileSync(path,'utf8'))
    }
  }
  const state=published(run,key),plan=await releasePlan({...input,last:state.last})
  const options={plan,...state,key:privateKey,verifyKey:key,folder,run}
  const path=join(folder,'plan.json')
  fs.writeFileSync(path,JSON.stringify({...plan,notes:'不一致'}))
  assert.throws(()=>publish(options),/发布计划不一致/)
  fs.writeFileSync(path,JSON.stringify(plan))
  fs.writeFileSync(join(folder,`revar_forge-v${plan.version}-windows-x64.delta`),'RFDELTA1payload')
  assert.throws(()=>publish(options),/上传中断/)
  const recovered=published(run,key)
  assert.deepEqual(await releasePlan({...input,last:recovered.last}),plan)
  assets.set(pointer,JSON.stringify({...last,notes:'伪造'}))
  assert.throws(()=>published(run,key),/签名/)
})
