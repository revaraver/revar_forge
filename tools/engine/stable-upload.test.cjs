'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {join}=require('node:path')
const {createHash,generateKeyPairSync,sign}=require('node:crypto')
const {BASE_FILE,baseBytes,signedBytes,packageName,deltaName,deltaIndex}=require('../../backend/update-fetch.cjs')
const {catalogBytes}=require('../../backend/update-catalog.cjs')
const {main}=require('./stable-upload.cjs')
const {historyName,historyBytes,verifyHistory}=require('../../backend/update-history.cjs')
const {releaseHistory}=require('./publish.cjs')

const {privateKey,publicKey}=generateKeyPairSync('ed25519')
const sha256=text=>createHash('sha256').update(text).digest('hex')
const notes='本次更新\n\n• 新增功能'
function fixture(t,rows=[{version:'0.5.0',full:true,deltas:[]}]){
  const root=fs.mkdtempSync(join(__dirname,'.upload-test-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const dir=join(root,'.forge-runtime-release')
  fs.mkdirSync(dir)
  const {version,deltas}=rows[0]
  fs.writeFileSync(join(root,'package.json'),JSON.stringify({version}))
  const put=(name,text)=>fs.writeFileSync(join(dir,name),text)
  function index(name,fields,bytes=signedBytes){
    const signature=sign(null,bytes(fields),privateKey).toString('base64')
    put(name,JSON.stringify({...fields,signature}))
  }
  function payload(file,data){
    put(file,data)
    return {file,version,size:Buffer.byteLength(data),sha256:sha256(data)}
  }
  const full=payload(packageName(version),'full release')
  index('update.json',full)
  index('update-v2.json',{...full,notes})
  index('versions.json',{version,rows},catalogBytes)
  index('nightly-base.json',payload(BASE_FILE,'base'),baseBytes)
  if(rows.length>1)index(historyName(version),{version,sha256:full.sha256,
    entries:rows.slice(0,-1).map(({version},i)=>({version,body:i?`发布 ${version}`:notes}))},historyBytes)
  for(const from of deltas){
    index(deltaIndex(from),{...payload(deltaName(version,from),'diff'),from,tree:sha256('tree'),fullSha256:full.sha256})
  }
  const invoke=(args=[],run=()=>assert.fail('离线预览或验证失败时不应调用 gh'))=>main(args,{root,key:publicKey,run})
  return {invoke,put,index,full,dir}
}
const common=['update.json','update-v2.json','versions.json','nightly-base.json',BASE_FILE]

test('从完整基线开始累积签名说明，重打同版不重复，拒绝被替换的上一版',async t=>{
  const rows=[{version:'0.5.1',full:true,deltas:['0.5.0']},{version:'0.5.0',full:true,deltas:[]}]
  const {dir,put,index,full,invoke}=fixture(t,rows)
  const signer=bytes=>sign(null,bytes,privateKey).toString('base64')
  const first=releaseHistory(dir,rows.slice(1),{...full,notes},publicKey,signer)
  put(historyName(full.version),first)
  index('update-v0.5.1.json',full)
  const second={version:'0.5.2',sha256:sha256('next'),notes:'第二版的改动'}
  const build=()=>releaseHistory(dir,rows,second,publicKey,signer)
  const text=build()
  put(historyName(second.version),text)
  assert.equal(build(),text)
  assert.deepEqual(verifyHistory(JSON.parse(text),publicKey,second).entries,[
    {version:'0.5.2',body:second.notes},{version:'0.5.1',body:notes}])
  put(historyName(full.version),first.replace('新增功能','被改写'))
  assert.throws(build,/签名验证失败/)
  await assert.rejects(invoke(),/签名验证失败/)
})

test('新基线只预览本版完整包及公开索引，不访问 GitHub',async t=>{
  const {invoke,put}=fixture(t)
  for(const name of ['private.zip','versions-v0.5.0.json','update-v0.5.0.json',deltaIndex('0.4.0'),deltaName('0.5.0','0.4.0')])put(name,'private')
  const preview=await invoke()
  assert.ok(preview.includes(notes))
  assert.deepEqual(preview.split('\n').slice(-6),[...common,packageName('0.5.0')])
  assert.doesNotMatch(preview,/private|0\.4\.0|(?:versions|update)-v0/)
  await assert.rejects(invoke(['--publish','--force']),/用法/)
})

test('仅增量发布按签名目录首行选择补丁，绑定远程 main 的同版提交及签名说明',async t=>{
  const {invoke,put}=fixture(t,[{version:'0.5.2',full:false,deltas:['0.5.1']},
    {version:'0.5.1',full:true,deltas:['0.5.0']},{version:'0.5.0',full:true,deltas:[]}])
  put(deltaIndex('0.5.0'),'旧补丁清单')
  const commit='a'.repeat(40),repo='revaraver/revar_forge'
  const replies=new Map([
    ['git/ref/heads/main',commit],
    [`contents/package.json?ref=${commit}`,'{"version":"0.5.2"}'],
    [`contents/src/release-notes.txt?ref=${commit}`,notes.replaceAll('\n','\r\n')+'\r\n'],
    ['git/matching-refs/tags/v0.5.2','[{"ref":"refs/tags/v0.5.20"}]']
  ])
  const run=(args,options)=>{
    if(args[0]==='api')return replies.get(args[1].slice(`repos/${repo}/`.length))
    assert.deepEqual(args,['release','create','v0.5.2',...common,historyName('0.5.2'),deltaIndex('0.5.1'),deltaName('0.5.2','0.5.1'),
      '--repo',repo,'--target',commit,'--title','revar_forge v0.5.2','--notes-file','-'])
    assert.equal(options.input,notes)
    return 'created'
  }
  assert.equal(await invoke(['--publish'],run),'created')
  replies.set('git/matching-refs/tags/v0.5.2','[{"ref":"refs/tags/v0.5.2"}]')
  await assert.rejects(invoke(['--publish'],run),/标签已存在/)
  replies.set(`contents/src/release-notes.txt?ref=${commit}`,'其他说明')
  await assert.rejects(invoke(['--publish'],run),/远程 main/)
})

test('阻止不同签名批次混用、说明篡改和相同大小的资产替换',async t=>{
  const {invoke,index,put,full}=fixture(t,[{version:'0.5.1',full:true,deltas:['0.5.0']},{version:'0.5.0',full:true,deltas:[]}])
  const publish=()=>invoke(['--publish'])
  put(full.file,'full replacE')
  await assert.rejects(publish(),/文件与签名清单/)
  put(full.file,'full release')
  put(deltaName(full.version,'0.5.0'),'oops')
  await assert.rejects(publish(),/文件与签名清单/)
  index('update-v2.json',{...full,notes,sha256:sha256('another')})
  await assert.rejects(publish(),/完整包清单/)
  put('update-v2.json',JSON.stringify({...full,notes:'修改说明',signature:sign(null,signedBytes({...full,notes}),privateKey).toString('base64')}))
  await assert.rejects(publish(),/签名验证失败/)
})
