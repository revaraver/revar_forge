'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const crypto=require('node:crypto')
const createUpdate=require('./client-update.cjs')

function fixture(t,release=true){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'forge-client-update-'))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const root=path.join(tmp,'app'),dataDir=path.join(tmp,'revar_forge-data','data')
  fs.mkdirSync(root);fs.mkdirSync(dataDir,{recursive:true})
  fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({version:'0.3.0',forgeChannel:release?'release':undefined}))
  fs.writeFileSync(path.join(root,'.forge-standalone'),'engine')
  const original=path.join(dataDir,'draft')
  fs.writeFileSync(original,'keep')
  const {privateKey,publicKey}=crypto.generateKeyPairSync('ed25519')
  const zip=Buffer.from('portable release'),size=zip.length,version='0.3.1',file='revar_forge-v0.3.1-windows-x64.zip'
  const sha256=crypto.createHash('sha256').update(zip).digest('hex')
  const signature=crypto.sign(null,Buffer.from(JSON.stringify([version,file,size,sha256])),privateKey).toString('base64')
  const json=JSON.stringify({version,file,size,sha256,signature})
  const releases='https://github.com/revaraver/revar_forge/releases',download=`${releases}/download/v${version}`
  const stages=[],revealed=[],installs=[]
  const options={root,dataDir,downloads:()=>tmp,notify:s=>stages.push(s.stage),reveal:f=>revealed.push(f),publicKey,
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
  return {options,tmp,original,stages,revealed,installs,zip,file}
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
