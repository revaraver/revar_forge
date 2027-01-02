'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const crypto=require('node:crypto')
const createUpdate=require('./client-update.cjs')
const {packageName,BASE_FILE,baseBytes,nightlyBytes,deltaName,deltaIndex,signedBytes}=require('./update-fetch.cjs')
const releases='https://github.com/revaraver/revar_forge/releases',latest=`${releases}/latest/download/update.json`

function fixture(t,release=true,{current='0.3.0',forgeBase,version='0.3.1'}={}){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'forge-client-update-'))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const root=path.join(tmp,'app'),dataDir=path.join(tmp,'revar_forge-data','data')
  fs.mkdirSync(root);fs.mkdirSync(dataDir,{recursive:true})
  fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({version:current,forgeBase,forgeChannel:release?'release':undefined}))
  fs.writeFileSync(path.join(root,'.forge-standalone'),'engine')
  const original=path.join(dataDir,'draft')
  fs.writeFileSync(original,'keep')
  const {privateKey,publicKey}=crypto.generateKeyPairSync('ed25519')
  const zip=Buffer.from('portable release'),size=zip.length,file=packageName(version)
  const sha256=crypto.createHash('sha256').update(zip).digest('hex')
  const signature=crypto.sign(null,Buffer.from(JSON.stringify([version,file,size,sha256])),privateKey).toString('base64')
  const json=JSON.stringify({version,file,size,sha256,signature})
  const download=`${releases}/download/v${version}`
  const stages=[],revealed=[],installs=[]
  const options={root,dataDir,downloads:()=>tmp,notify:s=>stages.push(s.stage),reveal:f=>revealed.push(f),publicKey,
    list:async()=>[{version,full:true,deltas:[]}],
    fetch:async url=>{
      if(url===latest)return Response.redirect(`${download}/update.json`,302)
      if(url===`${download}/update.json`)return new Response(json)
      if(url===`${download}/delta-v0.3.0.json`)return new Response(null,{status:404})
      assert.equal(url,`${download}/${file}`)
      return new Response(zip)
    },unpack:async({work})=>{
      const dir=path.join(work,'revar_forge');fs.mkdirSync(dir)
      fs.copyFileSync(path.join(work,'package.zip'),path.join(dir,'version'));return dir
    },digest:async dir=>fs.readFileSync(path.join(dir,'version'),'utf8'),install:async data=>installs.push(data)}
  return {options,tmp,original,stages,revealed,installs,zip,file,download,privateKey}
}

test('开发版可下载并定位经过校验的正式包，不能替换自身',async t=>{
  const f=fixture(t,false),up=createUpdate(f.options)
  assert.equal((await up.run('check')).version,'0.3.1')
  assert.equal((await up.run('download')).stage,'saved')
  await up.run('reveal');up.close()
  assert.equal(path.basename(f.revealed[0]),f.file)
  assert.deepEqual(fs.readFileSync(f.revealed[0]),f.zip)
  await assert.rejects(up.apply(),/没有可安装/)
  assert.deepEqual(f.installs,[])
})

test('正式版仅交接已下载的快照，退出时保留给助手，数据目录不变',async t=>{
  const f=fixture(t),up=createUpdate(f.options)
  await assert.rejects(up.apply(),/没有可安装/)
  await up.run('check')
  assert.equal((await up.run('download')).stage,'ready')
  await assert.rejects(up.run('check'),/已有待安装/)
  await up.apply();up.close()
  const [args]=f.installs
  assert.equal(args.digest,'portable release');assert.equal(args.dataDir,f.options.dataDir)
  assert.deepEqual(fs.readFileSync(path.join(args.work,'package.zip')),f.zip)
  assert.equal(fs.readFileSync(f.original,'utf8'),'keep')
  await assert.rejects(up.apply(),/没有可安装/)
})

test('下载期间同步了本机改动，安装就绪时提示覆盖风险',async t=>{
  const {options}=fixture(t)
  const up=createUpdate({...options,unpack:args=>{
    markLocal(options)
    return options.unpack(args)
  }})
  t.after(()=>up.close())
  assert.equal((await up.run('check')).localBuild,false)
  const ready=await up.run('download')
  assert.equal(ready.stage,'ready')
  assert.equal(ready.localBuild,true)
})

test('交接失败仍可撤销，撤销仅移除当次下载目录',async t=>{
  const f=fixture(t),up=createUpdate({...f.options,install:async()=>{throw Error('locked')}})
  await up.run('check');await up.run('download')
  await assert.rejects(up.apply(),/locked/)
  assert.equal((await up.run('status')).message,'locked')
  assert.equal((await up.run('discard')).stage,'available')
  assert.deepEqual(fs.readdirSync(f.tmp).sort(),['app','revar_forge-data'])
  assert.equal(fs.readFileSync(f.original,'utf8'),'keep')
})

test('Nightly 同时查询两路，禁止重复检查，取消时中止两路且不残留可安装状态',async t=>{
  const {options}=fixture(t),pending=new Map(),started=Promise.withResolvers()
  const up=createUpdate({...options,fetch:(url,{signal})=>new Promise((resolve,reject)=>{
    pending.set(url,signal)
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
    if(pending.size===2)started.resolve()
  })})
  t.after(()=>up.close())
  await up.run('channel','nightly')
  const checking=up.run('check')
  await started.promise
  assertChecks([...pending.keys()])
  await assert.rejects(up.run('check'),/进行/)
  await up.run('cancel')
  const cancelled=await checking
  assert.equal(cancelled.stage,'idle');assert.equal(cancelled.message,'已取消')
  for(const signal of pending.values())assert.equal(signal.aborted,true)
  await assert.rejects(up.run('download'),/请先检查/)
})

test('直接下载完整包仍按版本目录显示累计改动，重复打开复用，切换通道清除',async t=>{
  const version='0.5.3', current='0.5.1'
  const {options,privateKey,download,file}=fixture(t,true,{current,version})
  const {historyName,historyBytes}=require('./update-history.cjs')
  const signed=(m,bytes)=>({...m,signature:crypto.sign(null,bytes(m),privateKey).toString('base64')})
  const full=signed({version,file,size:20,sha256:'a'.repeat(64),notes:'修复搜索'},signedBytes)
  const entries=[{version,body:full.notes},{version:'0.5.2',body:'改进窗口布局'},{version:current,body:'已安装'}]
  const history=signed({version,sha256:full.sha256,entries},historyBytes)
  let reads=0
  const up=createUpdate({...options,list:async()=>entries.map(({version})=>({version,full:true,deltas:[]})),
    fetch:async url=>{
      if(url===download+'/update-v2.json')return Response.json(full)
      if(url===download+'/'+historyName(version)){reads++;return Response.json(history)}
      return options.fetch(url)
    }})
  t.after(()=>up.close())
  assert.deepEqual((await up.run('check')).route,[version])
  assert.equal(reads,0)
  const notes=await Promise.all([up.run('notes'),up.run('notes')])
  for(const n of notes)assert.deepEqual(n.entries,entries.slice(0,2))
  assert.equal(reads,1)
  await up.run('channel','nightly')
  assert.equal(await up.run('notes'),null)
})

function markLocal({root}){
  fs.mkdirSync(path.join(root,'runtime'))
  fs.writeFileSync(path.join(root,'runtime/lock.json'),JSON.stringify({localBuild:true}))
}

test('正式版签名说明随清单到达，目录限流仍可显示增量目标的说明，拒绝替换正文',async t=>{
  const version='0.4.1',from='0.4.0',f=fixture(t,true,{version,current:from})
  const requests=[],notes='安装说明\n第二行𠀀'
  const signed=m=>({...m,signature:crypto.sign(null,signedBytes(m),f.privateKey).toString('base64')})
  const full=signed({version,file:f.file,size:f.zip.length,sha256:'a'.repeat(64),notes})
  const delta=signed({version,from,file:deltaName(version,from),size:1,sha256:'b'.repeat(64),tree:'c'.repeat(64),fullSha256:full.sha256})
  const restore={version:from,file:BASE_FILE,size:4,sha256:'d'.repeat(64)}
  restore.signature=crypto.sign(null,baseBytes(restore),f.privateKey).toString('base64')
  const up=createUpdate({...f.options,list:async()=>{throw Error('HTTP 403')},fetch:async url=>{
    requests.push(url)
    if(url===f.download+'/update-v2.json')return Response.json(full)
    if(url===f.download+'/'+deltaIndex(from))return Response.json(delta)
    if(url===f.download.replace(`v${version}`,`v${from}`)+'/nightly-base.json')return Response.json(restore)
    return f.options.fetch(url)
  }})
  assert.equal((await up.run('check')).delta,true)
  assert.deepEqual(await up.run('notes'),{version,body:notes,signed:true})
  assert.equal(requests.length,3)
  markLocal(f.options)
  assert.deepEqual((await up.run('check')).route,[from,version])
  restore.size++
  assert.match((await up.run('check')).message,/签名/)
  await assert.rejects(up.run('download'),/请先检查/)
  full.notes='篡改'
  assert.match((await up.run('check')).message,/签名/)
  assert.equal(await up.run('notes'),null)
  up.close()
})

const from='0.4.0',version='0.4.1-nightly.12',prior='0.4.1-nightly.2'
const nightlyURL=`${releases}/download/nightly/`,index=nightlyURL+'nightly-v2.json'
const base=Buffer.from('business source'),baseSha256=crypto.createHash('sha256').update(base).digest('hex')
function assertChecks(requests,...assets){
  assert.deepEqual(requests.toSorted(),[latest,index,...assets].sort())
}
function nightlyFixture(t,{current=from,forgeBase,release=true,stable=from}={}){
  const f=fixture(t,release,{current,forgeBase,version:stable}),requests=[]
  const key=crypto.generateKeyPairSync('ed25519')
  const m={version,from,file:`revar_forge-v${version}-windows-x64.delta`,size:128,sha256:'1'.repeat(64),
    baseSize:base.length,baseSha256,commit:'a'.repeat(40),notes:'实验功能'}
  m.signature=crypto.sign(null,nightlyBytes(m),key.privateKey).toString('base64')
  const restore={version:from,file:BASE_FILE,size:base.length,sha256:baseSha256}
  restore.signature=crypto.sign(null,baseBytes(restore),f.privateKey).toString('base64')
  const baseURL=`${releases}/download/v${from}`
  const responses=new Map([[index,m],[`${baseURL}/nightly-base.json`,restore],[`${baseURL}/${BASE_FILE}`,base]])
  if(stable!==from){
    const full={version:stable,file:f.file,size:f.zip.length,sha256:crypto.createHash('sha256').update(f.zip).digest('hex'),notes:'正式发布'}
    full.signature=crypto.sign(null,signedBytes(full),f.privateKey).toString('base64')
    responses.set(`${f.download}/update-v2.json`,full)
  }
  const options={...f.options,nightlyKey:key.publicKey,fetch:async(url,opts)=>{
    requests.push(url)
    if(!responses.has(url))return f.options.fetch(url,opts)
    const value=responses.get(url)
    if(value instanceof Response)return value
    if(value===null)return new Response(null,{status:404})
    return Buffer.isBuffer(value)?new Response(value):Response.json(value)
  }}
  const up=createUpdate(options)
  t.after(()=>up.close())
  return {...f,options,up,m,responses,requests}
}

test('切换通道清除已暂存版本，保留用户数据并在重启后沿用选择',async t=>{
  const f=fixture(t),up=createUpdate(f.options)
  assert.equal((await up.run('status')).channel,'stable')
  await up.run('check');await up.run('download')
  await assert.rejects(up.run('channel','preview'),/通道/)
  assert.equal(up.target().version,'0.3.1')
  const idle=await up.run('channel','nightly')
  assert.equal(idle.stage,'idle');assert.equal(idle.version,undefined)
  assert.equal(up.target(),null)
  await assert.rejects(up.apply(),/没有可安装/)
  await assert.rejects(up.run('download'),/请先检查/)
  assert.deepEqual(fs.readdirSync(f.tmp).sort(),['app','revar_forge-data'])
  assert.equal(fs.readFileSync(f.original,'utf8'),'keep')
  up.close()
  const restarted=createUpdate(f.options)
  assert.equal((await restarted.run('status')).channel,'nightly')
  await restarted.run('channel','stable');restarted.close()
  assert.equal((await createUpdate(f.options).run('status')).channel,'stable')
})

test('正式基线只需最新 Nightly 与首次基线缓存，滚动标签说明必须对应签名版本',async t=>{
  const {up,requests,m,options}=nightlyFixture(t)
  await up.run('channel','nightly')
  const offer=await up.run('check')
  assert.deepEqual(offer.route,[version])
  assert.equal(offer.size,m.size+base.length);assert.equal(offer.baseCached,false)
  assert.equal(offer.base,from);assert.equal(offer.commit,m.commit)
  assert.equal(offer.hasFull,false)
  await assert.rejects(up.run('downloadFull'),/完整包/)
  assert.deepEqual(await up.run('notes'),{version,body:m.notes,signed:true})
  assertChecks(requests)
  fs.writeFileSync(path.join(options.dataDir,`nightly-base-${baseSha256}.delta`),base)
  const cached=await up.run('check')
  assert.equal(cached.baseCached,true);assert.equal(cached.size,m.size)
  assert.deepEqual(await up.run('notes'),{version,body:m.notes,signed:true})
  m.notes='新标签的正文'
  assert.match((await up.run('check')).message,/签名/)
  assert.equal(await up.run('notes'),null)
  await up.run('channel','stable')
  assert.equal(await up.run('notes'),null)
})

test('本机改过的 Stable 不重装同版，转入同基线 Nightly 不额外还原',async t=>{
  const {up,options,requests}=nightlyFixture(t)
  assert.equal((await up.run('status')).localBuild,false)
  markLocal(options)
  assert.equal((await up.run('status')).localBuild,true)
  assert.equal((await up.run('check')).stage,'current')
  await up.run('versions')
  assert.match((await up.run('select',from)).message,/重新选择/)
  await up.run('channel','nightly')
  requests.length=0
  const offer=await up.run('check')
  assert.equal(offer.localBuild,true)
  assert.deepEqual(offer.route,[version])
  assertChecks(requests)
})

test('同基线 Nightly 无需中间版本，失败重试扣除已下载的基线',async t=>{
  const {up,m,requests,download,responses}=nightlyFixture(t,{current:prior,forgeBase:from})
  await up.run('channel','nightly')
  const state=await up.run('check')
  assert.equal(state.current,prior);assert.equal(state.currentBase,from)
  assert.deepEqual(state.route,[version]);assert.equal(state.downgrade,false)
  assertChecks(requests)
  requests.length=0
  responses.set(nightlyURL+m.file,null)
  const failed=await up.run('download')
  assert.equal(failed.stage,'available');assert.equal(failed.baseCached,true);assert.equal(failed.size,m.size)
  await up.run('download')
  assert.deepEqual(requests,[`${download}/${BASE_FILE}`,nightlyURL+m.file,nightlyURL+m.file])
  assert.equal(up.target(),null)
})

test('首次开发版另存和跨基线 Nightly 都从正式完整包开始，不复用当前目录',async t=>{
  for(const config of [{release:false},{current:'0.3.10-nightly.8',forgeBase:'0.3.9'}]){
    const {up,m,requests,download,zip,responses}=nightlyFixture(t,config)
    if(config.forgeBase)responses.set(latest,Response.redirect(`${releases}/download/v0.3.11/update.json`,302))
    await up.run('channel','nightly')
    const offer=await up.run('check')
    assert.equal(offer.stage,'available',offer.message)
    assert.deepEqual(offer.route,[from,version]);assert.equal(offer.baseFull,true)
    assert.equal(offer.size,zip.length+base.length+m.size);assert.equal(offer.hasFull,false)
    assertChecks(requests,`${download}/update.json`)
  }
})

test('Nightly 选择同版本号无后缀的正式版，安装交接后保留 Nightly 订阅',async t=>{
  const stable='0.4.1'
  const {up,requests,download,installs,options}=nightlyFixture(t,{current:prior,forgeBase:from,stable})
  await up.run('channel','nightly')
  const offer=await up.run('check')
  assert.equal(offer.stage,'available',offer.message)
  assert.equal(offer.channel,'nightly');assert.equal(offer.version,stable)
  assert.equal(offer.commit,undefined);assert.equal(offer.downgrade,false)
  assertChecks(requests,`${download}/update-v2.json`)
  assert.deepEqual(await up.run('notes'),{version:stable,body:'正式发布',signed:true})
  const ready=await up.run('download')
  assert.equal(ready.stage,'ready',ready.message);assert.equal(ready.channel,'nightly')
  await up.apply()
  assert.equal(installs[0].manifest.file,packageName(stable))
  const restarted=createUpdate(options)
  assert.equal((await restarted.run('status')).channel,'nightly')
  restarted.close()
})

test('Nightly 不回退到较旧的正式版或夜版，也不请求较旧的正式清单',async t=>{
  const {up,requests}=nightlyFixture(t,{current:'0.4.2-nightly.1',forgeBase:'0.4.1',stable:'0.4.1'})
  await up.run('channel','nightly')
  assert.equal((await up.run('check')).stage,'current')
  assertChecks(requests)
  await assert.rejects(up.run('download'),/请先检查/)
})

test('夜版指针 404 仍可更新到更高正式版，没有新版时正常结束',async t=>{
  const stable='0.6.0'
  const {up,responses}=nightlyFixture(t,{current:version,forgeBase:from,stable})
  await up.run('channel','nightly')
  responses.set(index,null)
  const offer=await up.run('check')
  assert.equal(offer.stage,'available',offer.message);assert.equal(offer.version,stable)
  assert.ok(!offer.warning)
  responses.set(latest,Response.redirect(`${releases}/download/v${from}/update.json`,302))
  const current=await up.run('check')
  assert.equal(current.stage,'current');assert.ok(!current.warning)
  await assert.rejects(up.run('download'),/请先检查/)
})

test('正式版查询失败或较高正式版验签失败时，仅提供已验签的新版 Nightly 并提示原因',async t=>{
  const {up,responses,m,download}=nightlyFixture(t,{stable:'0.4.1'})
  await up.run('channel','nightly')
  async function checkFallback(cause){
    const offer=await up.run('check')
    assert.equal(offer.stage,'available',offer.message);assert.match(offer.warning,cause)
    assert.equal(offer.version,version);assert.equal(offer.commit,m.commit)
    assert.equal(offer.hasFull,false)
  }
  responses.get(`${download}/update-v2.json`).notes='篡改'
  await checkFallback(/签名/)
  responses.set(latest,new Response(null,{status:503}))
  await checkFallback(/503/)
})

test('夜版验签失败只提供有效正式版，两路失败时撤销先前的更新',async t=>{
  const stable='0.4.1'
  const {up,responses,m}=nightlyFixture(t,{stable})
  await up.run('channel','nightly')
  m.baseSize++
  const offer=await up.run('check')
  assert.equal(offer.stage,'available',offer.message);assert.match(offer.warning,/签名/)
  assert.equal(offer.version,stable);assert.equal(offer.commit,undefined)
  responses.set(latest,new Response(null,{status:503}))
  const failed=await up.run('check')
  assert.equal(failed.stage,'idle');assert.equal(failed.version,undefined)
  assert.match(failed.message,/签名/);assert.match(failed.message,/503/)
  await assert.rejects(up.run('download'),/请先检查/)
})

test('已安装最新 Nightly 时，正式版检查失败不能报告已是最新',async t=>{
  const {up,responses}=nightlyFixture(t,{current:version,forgeBase:from})
  await up.run('channel','nightly')
  assert.equal((await up.run('check')).stage,'current')
  responses.set(latest,new Response(null,{status:503}))
  const failed=await up.run('check')
  assert.equal(failed.stage,'idle');assert.match(failed.message,/503/)
  await assert.rejects(up.run('download'),/请先检查/)
})

test('Stable 订阅只检查正式版，已装 Nightly 可返回同基线，缓存还原失败需手动选择完整包',async t=>{
  const {up,requests,download,zip,installs}=nightlyFixture(t,{current:prior,forgeBase:from})
  const offer=await up.run('check')
  assert.equal(offer.channel,'stable');assert.equal(offer.downgrade,true)
  assert.ok(!requests.includes(index))
  assert.equal(offer.version,from);assert.equal(offer.restore,true);assert.equal(offer.hasFull,true)
  assert.equal(offer.size,base.length);assert.equal(offer.fullSize,zip.length)
  const failed=await up.run('download')
  assert.equal(failed.stage,'available');assert.equal(failed.restore,false)
  assert.match(failed.message,/可改用完整包/)
  assert.equal(requests.at(-1),`${download}/${BASE_FILE}`)
  assert.equal((await up.run('download')).stage,'ready')
  assert.deepEqual(installs,[])
  await up.apply()
  assert.equal(installs[0].manifest.file,packageName(from));assert.equal(installs[0].downgrade,true)
})

test('版本管理切回 Stable，无正式基线资产时可直接选完整包降级',async t=>{
  const {up,responses,download,options}=nightlyFixture(t,{current:prior,forgeBase:from})
  responses.set(`${download}/nightly-base.json`,null)
  await up.run('channel','nightly');await up.run('versions')
  const offer=await up.run('select',from)
  assert.equal(offer.channel,'stable');assert.equal(offer.downgrade,true)
  assert.equal(offer.baseFull,true);assert.equal(offer.hasFull,true);assert.equal(offer.restore,false)
  assert.match(offer.message,/可下载完整包/)
  assert.equal((await createUpdate(options).run('status')).channel,'stable')
})

for(const local of [false,true])test(`${local?'本机改过的 Stable':'Nightly'} 跨基线更新比较还原与完整包成本，未验签原基线时禁用本机增量`,async t=>{
  const {options,responses,requests,download,privateKey,zip,m}=nightlyFixture(t,local?{current:'0.3.9'}:{current:'0.3.10-nightly.8',forgeBase:'0.3.9'})
  const old='0.3.9',row={version:from,full:false,deltas:[old]}
  const delta={version:from,from:old,file:deltaName(from,old),size:3,sha256:'4'.repeat(64),tree:'5'.repeat(64),
    fullSha256:crypto.createHash('sha256').update(zip).digest('hex')}
  delta.signature=crypto.sign(null,signedBytes(delta),privateKey).toString('base64')
  responses.set(`${download}/${deltaIndex(old)}`,delta)
  const baseURL=download.replace(`v${from}`,`v${old}`)+'/nightly-base.json'
  responses.set(baseURL,null)
  const up=createUpdate({...options,list:async()=>[row]})
  if(local){
    row.full=true
    assert.deepEqual((await up.run('check')).route,[from])
    markLocal(options)
    const fallback=await up.run('download')
    assert.equal(fallback.localBuild,true)
    assert.equal(requests.at(-1),baseURL)
    assert.equal(fallback.baseFull,true)
    assert.match(fallback.message,/可改用完整包/)
    row.full=false
  }
  const state=await up.run('check')
  assert.match(state.message,/没有可用于安装/)
  assert.equal(state.stage,'idle')
  await assert.rejects(up.run('download'),/请先检查/)
  row.full=true
  assert.equal((await up.run('check')).baseFull,true)
  function publish(size){
    const record={version:old,file:BASE_FILE,size,sha256:'6'.repeat(64)}
    record.signature=crypto.sign(null,baseBytes(record),privateKey).toString('base64')
    responses.set(baseURL,record)
  }
  publish(zip.length)
  assert.equal((await up.run('check')).baseFull,true)
  publish(4)
  const stable=await up.run('check')
  assert.deepEqual(stable.route,[old,from]);assert.equal(stable.viaBase,true)
  assert.equal(stable.size,4+delta.size);assert.equal(stable.hasFull,true)
  await up.run('versions')
  assert.deepEqual((await up.run('select',from)).route,[old,from])
  await up.run('channel','nightly')
  const nightly=await up.run('check')
  assert.deepEqual(nightly.route,[old,from,version]);assert.equal(nightly.viaBase,true)
  assert.equal(nightly.size,stable.size+m.size+m.baseSize);assert.equal(nightly.hasFull,false)
  up.close()
})
