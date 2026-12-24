'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const os=require('node:os')
const {join,dirname}=require('node:path')
const crypto=require('node:crypto')
const createUpdate=require('./client-update.cjs')
const {createDelta}=require('./update-delta.cjs')
const {digestTree}=require('./update-install.cjs')
const {checkRelease:checkTree}=require('./update-unpack.cjs')
const {checkRelease,signedBytes,deltaName,deltaIndex}=require('./update-fetch.cjs')

const current='0.3.0',version='0.3.1'
const releases='https://github.com/revaraver/revar_forge/releases'
const latest=`${releases}/latest/download/update.json`,download=`${releases}/download/v${version}/`
const indexes=[latest,download+'update.json',download+deltaIndex(current)]
const {privateKey,publicKey}=crypto.generateKeyPairSync('ed25519')
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex')
const sign=manifest=>({...manifest,signature:crypto.sign(null,signedBytes(manifest),privateKey).toString('base64')})

function release(version,asset){
  const pkg={name:'revar_forge',version,forgeChannel:'release'},revision='a'.repeat(40)
  const files={
    '.forge-standalone':revision,
    'package.json':JSON.stringify({...pkg,main:'desktop.cjs'}),
    'resources/app/package.json':JSON.stringify({...pkg,main:'launch.cjs'}),
    'dist-v2/index.html':`<script type="module" src="./assets/${asset}"></script>`,
    ['dist-v2/assets/'+asset]:`export default '${version}'`,
    'resources.pak':'shared resource'.repeat(4096),
    'desktop.cjs':'desktop','preload.cjs':'preload','panel-preload.cjs':'panel',
    'backend/locations.cjs':'locations','backend/engine.cjs':'engine','backend/client.cjs':'client','backend/daemon.cjs':'daemon',
    'resources/app/launch.cjs':'launch','revar_forge.exe':'exe','icudtl.dat':'icu','v8_context_snapshot.bin':'v8',
    'locales/en-US.pak':'locale','node_modules/diff/package.json':'{}','node_modules/diff/libcjs/index.js':'diff',
    'node_modules/node-pty/package.json':'{}','node_modules/node-pty/lib/index.js':'pty',
    'node_modules/node-pty/prebuilds/win32-x64/conpty.node':'conpty'
  }
  const engine=(name,value)=>sha(files['runtime/'+name]=value)
  files['runtime/lock.json']=JSON.stringify({revision,executable:'fomp.exe',
    sha256:engine('omp/fomp.exe','engine'),nodeSha256:engine('node/node.exe','node'),
    policySha256:engine('pinned.yml','policy'),extensionSha256:engine('forge-compaction.ts','extension')})
  return files
}
function writeTree(dir,files){
  for(const [name,value] of Object.entries(files)){
    const file=join(dir,name)
    fs.mkdirSync(dirname(file),{recursive:true})
    fs.writeFileSync(file,value)
  }
}
function temporary(t){
  const tmp=fs.mkdtempSync(join(os.tmpdir(),'forge-client-delta-'))
  t.after(()=>fs.promises.rm(tmp,{recursive:true,force:true,maxRetries:3}))
  return tmp
}

const oldFiles=release(current,'old.js'),newFiles=release(version,'new.js')
// Only the full-package path substitutes a portable file map for Windows ZIP extraction.
const fullBytes=Buffer.from(JSON.stringify(newFiles))
const full=sign({version,file:`revar_forge-v${version}-windows-x64.zip`,size:fullBytes.length,sha256:sha(fullBytes)})
let delta,deltaBytes
test.before(async t=>{
  const dir=temporary(t),base=join(dir,'base'),target=join(dir,'target'),dest=join(dir,deltaName(version,current))
  writeTree(base,oldFiles);writeTree(target,newFiles)
  await Promise.all([checkTree(base,current),checkTree(target,version)])
  await createDelta({base,target,dest})
  deltaBytes=fs.readFileSync(dest)
  delta=sign({version,from:current,file:deltaName(version,current),size:deltaBytes.length,sha256:sha(deltaBytes),
    fullSha256:full.sha256,tree:await digestTree(target)})
})

function transport(index){
  const requests=[]
  async function fetch(url){
    requests.push(url)
    if(url===latest)return Response.redirect(download+'update.json',302)
    if(url===download+'update.json')return Response.json(full)
    if(url===download+deltaIndex(current)&&index)return Response.json(index)
    if(url===download+delta.file)return new Response(deltaBytes)
    if(url===download+full.file)return new Response(fullBytes)
    return new Response(null,{status:404})
  }
  return {fetch,requests}
}
function fixture(t,index=delta){
  const tmp=temporary(t),root=join(tmp,'app'),dataDir=join(tmp,'revar_forge-data','data')
  writeTree(root,oldFiles);writeTree(dataDir,{draft:'keep'})
  const {fetch,requests}=transport(index),installs=[],stages=[]
  const up=createUpdate({root,dataDir,publicKey,fetch,notify:s=>stages.push(s.stage),install:async plan=>installs.push(plan),
    unpack:async({work,manifest})=>{
      const dir=join(work,'revar_forge')
      writeTree(dir,JSON.parse(fs.readFileSync(join(work,'package.zip'),'utf8')))
      await checkTree(dir,manifest.version)
    }})
  return {tmp,root,dataDir,up,requests,installs,stages}
}

function expectFull(state){
  assert.equal(state.stage,'available',state.message)
  assert.equal(state.delta,false)
  assert.equal(state.size,full.size)
}

test('增量下载只取差分，交接后保留目标程序树，不改动现有程序和用户数据',async t=>{
  const {root,dataDir,up,requests,installs}=fixture(t)
  const offer=await up.run('check')
  assert.equal(offer.stage,'available',offer.message)
  assert.equal(offer.delta,true);assert.equal(offer.size,deltaBytes.length);assert.equal(offer.fullSize,fullBytes.length)
  assert.deepEqual(requests,indexes)
  const ready=await up.run('download')
  assert.equal(ready.stage,'ready',ready.message)
  assert.deepEqual(installs,[])
  await up.apply();up.close()
  assert.deepEqual(requests,[...indexes,download+delta.file])
  assert.equal(installs.length,1)
  const [plan]=installs,stage=join(plan.work,'revar_forge')
  assert.equal(plan.root,root);assert.equal(plan.dataDir,dataDir)
  assert.deepEqual(plan.manifest,delta)
  assert.deepEqual(fs.readFileSync(join(plan.work,'package.zip')),deltaBytes)
  assert.equal(plan.digest,delta.tree);assert.equal(await digestTree(stage),delta.tree)
  assert.deepEqual(fs.readdirSync(join(stage,'dist-v2/assets')),['new.js'])
  assert.equal(fs.readFileSync(join(stage,'dist-v2/assets/new.js'),'utf8'),newFiles['dist-v2/assets/new.js'])
  assert.deepEqual(fs.readdirSync(join(root,'dist-v2/assets')),['old.js'])
  assert.deepEqual(fs.readdirSync(dataDir),['draft'])
  assert.equal(fs.readFileSync(join(dataDir,'draft'),'utf8'),'keep')
})

for(const [label,change,reason] of [
  ['签名后被篡改',m=>({...m,tree:'0'.repeat(64)}),/签名/],
  ['签给其他源版本',m=>sign({...m,from:'0.2.9',file:deltaName(version,'0.2.9')}),/不匹配/],
  ['绑定其他完整包',m=>sign({...m,fullSha256:'0'.repeat(64)}),/不匹配/]
])test(`增量清单${label}时仅提示完整包，不发起下载`,async t=>{
  const {up,requests}=fixture(t,change(delta))
  const state=await up.run('check')
  expectFull(state)
  assert.match(state.message,reason);assert.match(state.message,/完整包/)
  assert.deepEqual(requests,indexes)
})

for(const missing of [false,true])test(`${missing?'本机缺失复用文件':'签名中的目标目录摘要错误'}时清理重建目录，等待用户选择完整包`,async t=>{
  const {tmp,root,up,requests,stages}=fixture(t,missing?delta:sign({...delta,tree:'0'.repeat(64)}))
  assert.equal((await up.run('check')).delta,true)
  if(missing)fs.unlinkSync(join(root,'resources.pak'))
  const state=await up.run('download')
  expectFull(state)
  assert.match(state.message,/完整包/)
  if(!missing)assert.match(state.message,/重建.*签名/)
  assert.deepEqual(requests,[...indexes,download+delta.file])
  assert.equal(stages.includes('ready'),false)
  await assert.rejects(up.apply(),/没有可安装/)
  assert.deepEqual(fs.readdirSync(tmp).sort(),['app','revar_forge-data'])
})

test('已有可用差分时显式选择完整包，只下载并交接完整包',async t=>{
  const {up,requests,installs}=fixture(t)
  assert.equal((await up.run('check')).delta,true)
  const ready=await up.run('downloadFull')
  assert.equal(ready.stage,'ready',ready.message);assert.equal(ready.delta,false)
  await up.apply();up.close()
  assert.deepEqual(requests,[...indexes,download+full.file])
  assert.deepEqual(installs[0].manifest,full)
  assert.equal(installs[0].digest,delta.tree)
})

test('增量索引返回 404 时正常提供完整包，无错误提示且不自动下载',async t=>{
  const {up,requests}=fixture(t,null)
  const state=await up.run('check')
  expectFull(state)
  assert.equal(state.message,undefined)
  assert.deepEqual(requests,indexes)
})

test('旧客户端只读取 update.json，仍能按原有四字段顺序验签',async()=>{
  const {fetch,requests}=transport(delta)
  const manifest=await checkRelease({current,publicKey,fetch})
  assert.deepEqual(requests,[latest,download+'update.json'])
  assert.deepEqual(Object.keys(manifest).sort(),['file','sha256','signature','size','version'])
  const bytes=Buffer.from(JSON.stringify([version,full.file,fullBytes.length,sha(fullBytes)]))
  assert.ok(crypto.verify(null,bytes,publicKey,Buffer.from(manifest.signature,'base64')))
})
