'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const crypto=require('node:crypto')
const createUpdate=require('./client-update.cjs')
const {packageName,BASE_FILE,baseBytes,nightlyBytes,deltaName,deltaIndex,signedBytes}=require('./update-fetch.cjs')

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
  const releases='https://github.com/revaraver/revar_forge/releases',download=`${releases}/download/v${version}`
  const stages=[],revealed=[],installs=[]
  const options={root,dataDir,downloads:()=>tmp,notify:s=>stages.push(s.stage),reveal:f=>revealed.push(f),publicKey,
    list:async()=>[{version,full:true,deltas:[]}],
    fetch:async url=>{
      if(url===`${releases}/latest/download/update.json`)return Response.redirect(`${download}/update.json`,302)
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

test('交接失败仍可撤销，撤销仅移除当次下载目录',async t=>{
  const f=fixture(t),up=createUpdate({...f.options,install:async()=>{throw Error('locked')}})
  await up.run('check');await up.run('download')
  await assert.rejects(up.apply(),/locked/)
  assert.equal((await up.run('status')).message,'locked')
  assert.equal((await up.run('discard')).stage,'available')
  assert.deepEqual(fs.readdirSync(f.tmp).sort(),['app','revar_forge-data'])
  assert.equal(fs.readFileSync(f.original,'utf8'),'keep')
})

test('禁止并行检查，取消检查后不残留可安装状态',async t=>{
  const f=fixture(t),up=createUpdate({...f.options,fetch:(_,opts)=>new Promise((resolve,reject)=>opts.signal.addEventListener('abort',()=>reject(opts.signal.reason)))})
  const checking=up.run('check')
  await assert.rejects(up.run('check'),/进行/)
  await up.run('cancel')
  assert.equal((await checking).message,'已取消')
  await assert.rejects(up.run('download'),/请先检查/)
})

const notesURL='https://api.github.com/repos/revaraver/revar_forge/releases/tags/v0.3.1'
function withNotes(t,respond){
  const {options,installs}=fixture(t),requests=[]
  const up=createUpdate({...options,fetch:(url,opts)=>{
    if(!url.startsWith('https://api.github.com/'))return options.fetch(url,opts)
    requests.push({url,opts})
    return respond(opts)
  }})
  return {up,requests,installs}
}

test('更新说明仅按已验签版本获取一次，保留换行，按码点截断，不进入交接清单',async t=>{
  const body='中\r\n\u202e'+ '文'.repeat(3997)+'𠀀尾'
  const {up,requests,installs}=withNotes(t,()=>Response.json({tag_name:'v0.3.1',body}))
  assert.equal(await up.run('notes'),null)
  await up.run('check')
  assert.deepEqual(requests,[])
  const notes=await up.run('notes')
  assert.deepEqual(notes,{version:'0.3.1',body:'中\n'+'文'.repeat(3997)+'𠀀',truncated:true})
  assert.deepEqual(await up.run('notes'),notes)
  assert.equal(requests.length,1)
  const [{url,opts}]=requests
  assert.equal(url,notesURL)
  assert.equal(opts.credentials,'omit');assert.equal(opts.redirect,'manual')
  assert.equal((await up.run('download')).stage,'ready')
  await up.apply();up.close()
  assert.deepEqual(Object.keys(installs[0].manifest).sort(),['file','sha256','signature','size','version'])
})

test('跳转、错误版本、超长响应与限流均不影响下载',async t=>{
  const responses=[Response.redirect('https://example.com/'),Response.json({tag_name:'v0.3.0',body:'错版'}),
    Response.json({tag_name:'v0.3.1',body:'x'.repeat(512*1024)}),new Response(null,{status:429})]
  const {up,requests}=withNotes(t,()=>responses.shift())
  for(let i=0;i<4;i++){
    assert.equal((await up.run('check')).stage,'available')
    assert.equal(await up.run('notes'),null)
  }
  assert.equal(requests.length,4)
  assert.equal((await up.run('download')).stage,'ready')
  up.close()
})

test('获取说明不占用下载，关闭时中断未完成的说明请求',async t=>{
  const {up,requests}=withNotes(t,()=>new Promise(()=>{}))
  await up.run('check')
  const pending=up.run('notes')
  assert.equal((await up.run('download')).stage,'ready')
  assert.equal(requests[0].opts.signal.aborted,false)
  up.close()
  assert.equal(requests[0].opts.signal.aborted,true)
  assert.equal(await pending,null)
})

const from='0.4.0',version='0.4.1-nightly.12',prior='0.4.1-nightly.2'
const nightlyURL='https://github.com/revaraver/revar_forge/releases/download/nightly/',index=nightlyURL+'nightly.json'
const tag='https://api.github.com/repos/revaraver/revar_forge/releases/tags/nightly'
const base=Buffer.from('business source'),baseSha256=crypto.createHash('sha256').update(base).digest('hex')
function nightlyFixture(t,{current=from,forgeBase,release=true}={}){
  const f=fixture(t,release,{current,forgeBase,version:from}),requests=[]
  const key=crypto.generateKeyPairSync('ed25519')
  const m={version,from,file:`revar_forge-v${version}-windows-x64.delta`,size:128,sha256:'1'.repeat(64),
    baseSize:base.length,baseSha256,commit:'a'.repeat(40)}
  m.signature=crypto.sign(null,nightlyBytes(m),key.privateKey).toString('base64')
  const restore={version:from,file:BASE_FILE,size:base.length,sha256:baseSha256}
  restore.signature=crypto.sign(null,baseBytes(restore),f.privateKey).toString('base64')
  const notes={tag_name:'nightly',prerelease:true,name:`Nightly v${version}`,body:'实验功能'}
  const responses=new Map([[index,m],[tag,notes],[`${f.download}/nightly-base.json`,restore],[`${f.download}/${BASE_FILE}`,base]])
  const options={...f.options,nightlyKey:key.publicKey,fetch:async(url,opts)=>{
    requests.push(url)
    if(!responses.has(url))return f.options.fetch(url,opts)
    const value=responses.get(url)
    if(value===null)return new Response(null,{status:404})
    return Buffer.isBuffer(value)?new Response(value):Response.json(value)
  }}
  const up=createUpdate(options)
  t.after(()=>up.close())
  return {...f,options,up,m,notes,responses,requests}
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
  const {up,requests,m,notes,options}=nightlyFixture(t)
  await up.run('channel','nightly')
  const offer=await up.run('check')
  assert.deepEqual(requests,[index]);assert.deepEqual(offer.route,[version])
  assert.equal(offer.size,m.size+base.length);assert.equal(offer.baseCached,false)
  assert.equal(offer.base,from);assert.equal(offer.commit,m.commit)
  assert.equal(offer.hasFull,false)
  await assert.rejects(up.run('downloadFull'),/完整包/)
  assert.deepEqual(await up.run('notes'),{version,body:notes.body,truncated:false})
  assert.deepEqual(requests,[index,tag])
  notes.name=`Nightly v${prior}`
  fs.writeFileSync(path.join(options.dataDir,`nightly-base-${baseSha256}.delta`),base)
  const cached=await up.run('check')
  assert.equal(cached.baseCached,true);assert.equal(cached.size,m.size)
  assert.equal(await up.run('notes'),null)
  await up.run('channel','stable')
  assert.equal(await up.run('notes'),null)
})

test('同基线 Nightly 无需中间版本，失败重试扣除已下载的基线',async t=>{
  const {up,m,requests,download,responses}=nightlyFixture(t,{current:prior,forgeBase:from})
  await up.run('channel','nightly')
  const state=await up.run('check')
  assert.equal(state.current,prior);assert.equal(state.currentBase,from)
  assert.deepEqual(state.route,[version]);assert.equal(state.downgrade,false)
  responses.set(nightlyURL+m.file,null)
  const failed=await up.run('download')
  assert.equal(failed.stage,'available');assert.equal(failed.baseCached,true);assert.equal(failed.size,m.size)
  await up.run('download')
  assert.deepEqual(requests,[index,`${download}/${BASE_FILE}`,nightlyURL+m.file,nightlyURL+m.file])
  assert.equal(up.target(),null)
})

test('首次开发版另存和跨基线 Nightly 都从正式完整包开始，不复用当前目录',async t=>{
  for(const config of [{release:false},{current:'0.3.10-nightly.8',forgeBase:'0.3.9'}]){
    const {up,m,requests,download,zip}=nightlyFixture(t,config)
    await up.run('channel','nightly')
    const offer=await up.run('check')
    assert.equal(offer.stage,'available',offer.message)
    assert.deepEqual(offer.route,[from,version]);assert.equal(offer.baseFull,true)
    assert.equal(offer.size,zip.length+base.length+m.size);assert.equal(offer.hasFull,false)
    assert.deepEqual(requests,[index,`${download}/update.json`])
  }
})

test('空清单、被篡改的清单和已安装版本不会产生可执行的 Nightly 下载',async t=>{
  const {up,responses,m}=nightlyFixture(t,{current:version,forgeBase:from})
  await up.run('channel','nightly')
  assert.equal((await up.run('check')).stage,'current')
  m.baseSize++
  assert.match((await up.run('check')).message,/签名/)
  responses.set(index,null)
  assert.match((await up.run('check')).message,/没有已发布/)
  await assert.rejects(up.run('download'),/请先检查/)
})

test('Nightly 默认检查能返回同基线正式版，缓存还原失败需手动选择完整包',async t=>{
  const {up,requests,download,zip,installs}=nightlyFixture(t,{current:prior,forgeBase:from})
  const offer=await up.run('check')
  assert.equal(offer.channel,'stable');assert.equal(offer.downgrade,true)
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

test('跨基线转入 Stable 或 Nightly 先比较还原与完整包成本，未验签原基线时禁用本机增量',async t=>{
  const {options,responses,download,privateKey,zip,m}=nightlyFixture(t,{current:'0.3.10-nightly.8',forgeBase:'0.3.9'})
  const old='0.3.9',row={version:from,full:false,deltas:[old]}
  const delta={version:from,from:old,file:deltaName(from,old),size:3,sha256:'4'.repeat(64),tree:'5'.repeat(64),
    fullSha256:crypto.createHash('sha256').update(zip).digest('hex')}
  delta.signature=crypto.sign(null,signedBytes(delta),privateKey).toString('base64')
  responses.set(`${download}/${deltaIndex(old)}`,delta)
  const baseURL=download.replace(`v${from}`,`v${old}`)+'/nightly-base.json'
  responses.set(baseURL,null)
  const up=createUpdate({...options,list:async()=>[row]})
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
  await up.run('channel','nightly')
  const nightly=await up.run('check')
  assert.deepEqual(nightly.route,[old,from,version]);assert.equal(nightly.viaBase,true)
  assert.equal(nightly.size,stable.size+m.size+m.baseSize);assert.equal(nightly.hasFull,false)
  up.close()
})
