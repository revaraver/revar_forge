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
