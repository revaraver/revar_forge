'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const os=require('node:os')
const {join,dirname}=require('node:path')
const crypto=require('node:crypto')
const createUpdate=require('./client-update.cjs')
const {createDelta,inventory,DIRECTORY}=require('./update-delta.cjs')
const {metadata,runtimePath}=require('./nightly-tree.cjs')
const {digestTree}=require('./update-install.cjs')
const {checkRelease:checkTree}=require('./update-unpack.cjs')
const {checkRelease,signedBytes,deltaName,deltaIndex,nightlyBytes,baseBytes,BASE_FILE,packageName}=require('./update-fetch.cjs')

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
    list:async()=>[{version,full:true,deltas:[current]}],
    unpack:async({work,manifest})=>{
      const dir=join(work,'revar_forge')
      writeTree(dir,JSON.parse(fs.readFileSync(join(work,'package.zip'),'utf8')))
      await checkTree(dir,manifest.version)
    }})
  return {tmp,root,dataDir,up,requests,installs,stages}
}

async function chain(t,{from='0.3.6',local=false,corrupt=false,elevated=true}={}){
  const tmp=temporary(t),root=join(tmp,'app'),dataDir=join(tmp,'private','data')
  const files=new Map(),trees=[],catalog=[],downloads=[],installs=[]
  const targets=['0.3.6','0.3.7','0.3.8']
  for(const [i,v] of targets.entries()){
    const dir=join(tmp,v),content=release(v,v+'.js')
    trees.push(dir);writeTree(dir,content)
    const archive=Buffer.from(JSON.stringify(content)),file=`revar_forge-v${v}-windows-x64.zip`
    const header=sign({version:v,file,size:archive.length,sha256:sha(archive)})
    files.set(v+'/update.json',header)
    catalog.push({version:v,full:i===0,deltas:i?[targets[i-1]]:[]})
    if(i===0){files.set(v+'/'+file,archive);continue}
    const base=targets[i-1],name=deltaName(v,base),dest=join(tmp,name)
    await createDelta({base:trees[i-1],target:dir,dest})
    const bytes=fs.readFileSync(dest)
    files.set(v+'/'+name,bytes)
    files.set(v+'/'+deltaIndex(base),sign({version:v,from:base,file:name,size:bytes.length,sha256:sha(bytes),
      fullSha256:header.sha256,tree:i===1&&corrupt?'0'.repeat(64):await digestTree(dir)}))
  }
  writeTree(root,release(from,from+'.js'));writeTree(dataDir,{draft:'keep'})
  if(local)fs.unlinkSync(join(root,'.forge-standalone'))
  let fail=false
  const up=createUpdate({root,dataDir,publicKey,notify(){},downloads:()=>tmp,permissions:async()=>({elevated}),
    list:async()=>catalog,install:async plan=>installs.push(plan),
    fetch:async url=>{
      if(url===latest)return Response.redirect(releases+'/download/v0.3.8/update.json',302)
      const name=url.slice((releases+'/download/v').length),value=files.get(name)
      if(!value)return new Response(null,{status:404})
      if(!Buffer.isBuffer(value))return Response.json(value)
      downloads.push(name)
      if(fail&&name.startsWith('0.3.8/')){fail=false;return new Response(null,{status:503})}
      return new Response(value)
    },unpack:async({work})=>writeTree(join(work,'revar_forge'),JSON.parse(fs.readFileSync(join(work,'package.zip'),'utf8')))})
  t.after(()=>up.close())
  return {up,downloads,installs,root,dataDir,interrupt(){fail=true},tree:await digestTree(trees[2])}
}

test('两段增量在临时目录连续重建，下载中断后只补末段，只交接一次',async t=>{
  const f=await chain(t)
  const state=await f.up.run('check')
  assert.deepEqual(state.route,['0.3.7','0.3.8'])
  f.interrupt()
  assert.match((await f.up.run('download')).message,/复用/)
  const ready=await f.up.run('download')
  assert.equal(ready.stage,'ready',ready.message)
  assert.equal(f.downloads.length,3)
  assert.equal(f.downloads[1],f.downloads[2])
  assert.equal(f.installs.length,0)
  await f.up.apply()
  assert.equal(f.installs.length,1)
  assert.equal(f.installs[0].digest,f.tree)
  assert.deepEqual(fs.readdirSync(f.installs[0].work).sort(),['package.zip','revar_forge'])
  assert.equal(JSON.parse(fs.readFileSync(join(f.root,'package.json'))).version,'0.3.6')
})

test('中间版本目录签名不符时停止，保留当前程序和数据',async t=>{
  const f=await chain(t,{corrupt:true})
  await f.up.run('check')
  assert.match((await f.up.run('download')).message,/0.3.7.*签名/)
  await assert.rejects(f.up.apply(),/没有可安装/)
  assert.equal(fs.readFileSync(join(f.dataDir,'draft'),'utf8'),'keep')
})

test('降级只从已发布完整包向上叠加，不复用新版安装，保留用户数据',async t=>{
  const f=await chain(t,{from:'0.3.9'})
  await f.up.run('versions')
  assert.match((await f.up.run('select','0.3.7')).message,/分叉/)
  const state=await f.up.run('select','0.3.8')
  assert.equal(state.downgrade,true)
  assert.deepEqual(state.route,['0.3.6','0.3.7','0.3.8'])
  const ready=await f.up.run('download')
  assert.equal(ready.stage,'ready',ready.message)
  await f.up.apply()
  assert.equal(f.installs[0].digest,f.tree)
  assert.equal(f.installs[0].downgrade,true)
  assert.equal(fs.readFileSync(join(f.dataDir,'draft'),'utf8'),'keep')
})

test('普通权限禁止直接安装要求管理员权限的旧版，开发版可独立另存',async t=>{
  for(const local of [false,true]){
    const f=await chain(t,{from:'0.3.9',local,elevated:false})
    await f.up.run('versions');await f.up.run('select','0.3.8')
    const result=await f.up.run('download')
    if(local)assert.equal(result.stage,'saved',result.message)
    else{assert.match(result.message,/管理员权限/);assert.equal(f.downloads.length,0)}
    await assert.rejects(f.up.apply(),/没有可安装/)
  }
})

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

test('跨多次 Nightly 从正式基线重建，手动安装后可复用缓存还原原版',async t=>{
  const tmp=temporary(t),root=join(tmp,'app'),dataDir=join(tmp,'data'),empty=join(tmp,'empty')
  const stable=join(tmp,'stable'),target=join(tmp,'target'),from='0.4.0',version='0.4.1-nightly.32'
  const files=release(from,'stable.js'),lock=JSON.parse(files['runtime/lock.json'])
  const managedRoots=[...new Set(Object.keys(files).map(name=>name.split('/')[0]))].sort()
  files['runtime/lock.json']=JSON.stringify({...lock,managedRoots,bundledResources:{}})
  const business=Object.fromEntries(Object.entries(files).filter(([name])=>!runtimePath(name)))
  writeTree(root,files);writeTree(stable,business);fs.mkdirSync(empty);fs.mkdirSync(dataDir)
  const original=await digestTree(root),runtime=[]
  for(const [name,entry] of await inventory(root)){
    if(runtimePath(name))runtime.push(entry.size===DIRECTORY?{name,size:null}:{name,size:entry.size,sha256:sha(files[name])})
  }
  writeTree(stable,{[metadata]:JSON.stringify({from,inputs:'a'.repeat(64),files:runtime})})
  const baseFile=join(tmp,BASE_FILE),file=`revar_forge-v${version}-windows-x64.delta`
  await createDelta({base:empty,target:stable,dest:baseFile})
  fs.unlinkSync(join(stable,metadata))
  function nightly(v){
    return {'package.json':JSON.stringify({...JSON.parse(files['package.json']),version:v,forgeBase:from}),
      'resources/app/package.json':JSON.stringify({...JSON.parse(files['resources/app/package.json']),version:v}),
      'desktop.cjs':`desktop ${v}`}
  }
  writeTree(root,nightly('0.4.1-nightly.2'));writeTree(target,{...business,...nightly(version)})
  await createDelta({base:stable,target,dest:join(tmp,file)})
  const base=fs.readFileSync(baseFile),bytes=fs.readFileSync(join(tmp,file)),key=crypto.generateKeyPairSync('ed25519')
  const m={version,from,file,sha256:sha(bytes),size:bytes.length,baseSize:base.length,baseSha256:sha(base),commit:'a'.repeat(40),notes:'独立补丁'}
  m.signature=crypto.sign(null,nightlyBytes(m),key.privateKey).toString('base64')
  const restore={version:from,file:BASE_FILE,sha256:sha(base),size:base.length}
  restore.signature=crypto.sign(null,baseBytes(restore),privateKey).toString('base64')
  const archive=Buffer.from(JSON.stringify(files)),full=sign({version:from,file:packageName(from),sha256:sha(archive),size:archive.length})
  const prefix=`${releases}/download/`,published=`${prefix}v${from}/`,url=prefix+'nightly/'
  const assets=new Map([[url+'nightly-v2.json',m],[url+file,bytes],[published+'update.json',full],
    [published+'nightly-base.json',restore],[published+BASE_FILE,base]])
  const installs=[],requests=[]
  const options={dataDir,publicKey,nightlyKey:key.publicKey,notify(){},install:async plan=>installs.push(plan),fetch:async address=>{
    requests.push(address)
    if(address===latest)return Response.redirect(published+'update.json',302)
    const asset=assets.get(address)
    return Buffer.isBuffer(asset)?new Response(asset):Response.json(asset)
  }}
  const up=createUpdate({...options,root})
  await up.run('channel','nightly');await up.run('check')
  const ready=await up.run('download')
  assert.equal(ready.stage,'ready',ready.message);assert.deepEqual(installs,[])
  await up.apply();up.close()
  const updated=join(installs[0].work,'revar_forge')
  assert.equal(fs.readFileSync(join(updated,'desktop.cjs'),'utf8'),`desktop ${version}`)
  assert.equal(installs[0].nightlyKey,key.publicKey);assert.deepEqual(installs[0].steps,[m])
  const back=createUpdate({...options,root:updated})
  await back.run('channel','stable')
  assert.equal((await back.run('check')).restore,true)
  const restored=await back.run('download')
  assert.equal(restored.stage,'ready',restored.message);assert.equal(installs.length,1)
  await back.apply();back.close()
  assert.equal(installs[1].digest,original);assert.equal(installs[1].downgrade,true)
  assert.deepEqual(requests,[url+'nightly-v2.json',published+BASE_FILE,url+file,latest,published+'update.json',published+'nightly-base.json'])
})
