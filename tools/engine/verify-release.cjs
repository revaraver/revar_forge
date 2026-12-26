'use strict'
// Offline acceptance for a signed pair of Windows releases. Load the old
// verifier only after authenticating the old ZIP against our trusted key.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {spawn}=require('node:child_process')
const {once}=require('node:events')
const {Readable}=require('node:stream')
const assert=require('node:assert/strict')
const {join}=path
const releases=path.resolve(__dirname,'../../.forge-runtime-release')
const publicKey=require('../../backend/update-key.cjs')
const {verifyManifest,deltaIndex,compareVersions}=require('../../backend/update-fetch.cjs')
const {hashFile,digestTree}=require('../../backend/update-helper.cjs')
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'))
const signed=(dir,name)=>verifyManifest(read(join(dir,name)),publicKey)

async function unpack(tmp,dir,manifest,unpacker){
  const work=join(tmp,'v'+manifest.version),zip=join(work,'package.zip')
  fs.mkdirSync(work)
  fs.copyFileSync(join(dir,manifest.file),zip,fs.constants.COPYFILE_EXCL)
  assert.equal(await hashFile(zip),manifest.sha256)
  return unpacker.unpackRelease({work,manifest})
}

async function verifyPair(from,stage){
  const full=signed(stage,'update.json')
  const described=signed(stage,'update-v2.json')
  assert.equal(described.notes,fs.readFileSync(join(__dirname,'../../src/release-notes.txt'),'utf8').replace(/\r\n?/g,'\n').trim())
  assert.deepEqual({...described,notes:undefined,signature:full.signature},{...full,notes:undefined})
  assert(compareVersions(full.version,from)>0,'指定要检查的旧版本号，例如 0.3.1')
  const old=signed(releases,`update-v${from}.json`),delta=signed(stage,deltaIndex(from))
  assert.equal(old.version,from)
  assert.equal(delta.fullSha256,full.sha256)
  assert.equal(delta.version,full.version)
  assert.equal(delta.from,from)
  assert(delta.size<full.size)
  const tmp=fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(),'forge-release-check-')))
  try{
    const root=await unpack(tmp,releases,old,require('../../backend/update-unpack.cjs'))
    require(join(root,'backend/update-fetch.cjs')).verifyManifest(full,require(join(root,'backend/update-key.cjs')))
    const fresh=await unpack(tmp,stage,full,require(join(root,'backend/update-unpack.cjs')))
    const tree=await digestTree(fresh)
    assert.equal(tree,delta.tree)
    assert.deepEqual(read(join(fresh,'runtime/lock.json')).managedRoots,fs.readdirSync(fresh).sort(),'发行清单必须覆盖完整程序根目录')
    assert.deepEqual(read(join(fresh,'plugins/migrated-omp/resources.json')).skills,[])
    assert(!fs.readdirSync(fresh,{recursive:true}).some(name=>/\.(local|pem|sqlite|log|jsonl)$|(?:^|[\\/])(?:\.env|\.omp|revar_forge-data|APPEND_SYSTEM\.md|models\.yml)$/i.test(name)))
    console.log('旧版验签和解包通过',from,'→',full.version,full.size,'bytes')
    const storage=join(tmp,'private')
    const {dataDir,agent}=require(join(root,'backend/engine.cjs')).privateRuntime(root,{
      FORGE_PRIVATE_ROOT:storage,USERPROFILE:tmp,HOME:tmp
    })
    assert.equal(dataDir,join(storage,'data'))
    assert.equal(agent,join(storage,'home','.omp','agent'))
    // Set user choices after the old runtime has seeded its defaults.
    const prompt='请把能独立执行的任务并行安排。'
    const originals=[
      [join(agent,'APPEND_SYSTEM.md'),prompt],
      [join(agent,'config.yml'),'# 本机选项\ncompaction:\n  enabled: true\n'],
      [join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:true})],
      [join(dataDir,'draft'),'保留我的草稿']
    ]
    for(const [file,text] of originals)fs.writeFileSync(file,text)
    const repo='https://github.com/revaraver/revar_forge/releases'
    const base=`${repo}/download/v${full.version}/`
    const files=[compareVersions(from,'0.4.1')>=0?'update-v2.json':'update.json',deltaIndex(from),delta.file]
    let installed
    const helper=require(join(root,'backend/update-helper.cjs'))
    const update=require(join(root,'backend/client-update.cjs'))({root,dataDir,notify(){},
      list:async()=>[{version:full.version,full:false,deltas:[from]}],
      fetch:async url=>{
        if(url===`${repo}/latest/download/update.json`)return Response.redirect(base+'update.json',302)
        const name=files.shift()
        assert.equal(url,base+name,'不应下载完整包或访问其他地址')
        return new Response(Readable.toWeb(fs.createReadStream(join(stage,name))))
      },
      install:async plan=>{
        assert.equal(plan.digest,tree)
        assert.deepEqual(plan.manifest,delta)
        const prepared=helper.prepare(plan)
        assert.equal(prepared.version,from)
        plan.ids=prepared.ids
        // Exercise the real directory switch. A local, noninteractive Node
        // process verifies the new entry and signals readiness instead of
        // launching the user's desktop or starting a daemon from a temp path.
        const result=join(dataDir,'client-update-result.json')
        let child
        const previous=await helper.install(plan,{timeout:10000,start:(_exe,_args,opts)=>{
          // A rollback requests a restart without a token. Surface its cause.
          if(!opts.env.FORGE_UPDATE_TOKEN)throw Error(read(result).message)
          assert.equal(opts.env.FORGE_PRIVATE_ROOT,storage)
          child=spawn(process.execPath,['-e',`
            const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path')
            const loc=require('./backend/locations.cjs')
            assert.equal(require('./package.json').version,process.argv[1])
            assert.equal(loc.dataDir,process.argv[2])
            assert.equal(loc.agent,process.argv[3])
            assert(fs.existsSync(path.join(loc.agent,'extensions/settings-zh.ts')))
            assert(fs.existsSync(path.join(loc.agent,'settings-zh-dict.json')))
            assert.equal(require('yaml').parse('a: 1').a,1)
            require('./backend/update-helper.cjs').confirmStartup(loc.dataDir)
          `,full.version,dataDir,agent],{...opts,windowsHide:true,stdio:['ignore','ignore','inherit'],env:{...opts.env,HOME:tmp,USERPROFILE:tmp,APPDATA:tmp,LOCALAPPDATA:tmp}})
          return child
        }})
        const report=read(result)
        assert(previous&&report.ok,report.message)
        assert.equal(report.version,full.version)
        // The helper detaches after readiness. Also check the probe's final exit.
        if(child.exitCode===null&&child.signalCode===null){
          child.ref()
          await once(child,'exit')
        }
        assert.equal(child.exitCode,0,`新版启动检查失败 ${child.signalCode??child.exitCode}`)
        assert.equal(read(join(previous,'package.json')).version,from)
        installed=read(join(root,'package.json')).version
        if(compareVersions(installed,'0.3.7')>=0)assert.equal(require('./elevation-manifest.cjs').executionLevel(join(root,'revar_forge.exe')),compareVersions(installed,'0.3.9')>=0?'asInvoker':'requireAdministrator')
      }})
    const check=await update.run('check')
    assert.equal(check.current,from)
    assert.equal(check.version,full.version,check.message)
    assert.equal(check.delta,true,check.message)
    const download=await update.run('download')
    assert.equal(download.stage,'ready',download.message)
    await update.apply()
    assert.equal(installed,full.version)
    assert.equal(files.length,0)
    for(const [file,text] of originals)assert.equal(fs.readFileSync(file,'utf8'),text,`升级后原文件已改变 ${file}`)
    assert.equal(await hashFile(join(agent,'extensions/forge-compaction.ts')),read(join(fresh,'runtime/lock.json')).extensionSha256)
    // Resolve from the separate, extracted ZIP. Node can still cache modules from
    // the earlier installation path in this process after a directory switch.
    const share=require(join(fresh,'backend/profile-share.cjs'))
    const send=request=>share({agent,dataDir,request})
    const {token}=await send({action:'previewExport'})
    const sections=['APPEND_SYSTEM.md','fomp.compaction.enabled']
    const {text}=await send({action:'export',token,sections})
    const dest=require(join(fresh,'backend/engine.cjs')).privateRuntime(fresh,{FORGE_PRIVATE_ROOT:join(tmp,'destination'),USERPROFILE:tmp})
    const preview=await share({...dest,request:{action:'previewImport',text}})
    await share({...dest,request:{action:'import',token:preview.token,sections}})
    assert.equal(fs.readFileSync(join(dest.agent,'APPEND_SYSTEM.md'),'utf8'),prompt)
    assert.equal(require(join(fresh,'node_modules/yaml')).parse(fs.readFileSync(join(dest.agent,'config.yml'),'utf8')).compaction.enabled,true)
    console.log('差分下载、重建、校验、切换、数据保留和分享导入通过',delta.size,'bytes',tree)
  }finally{await fs.promises.rm(tmp,{recursive:true,force:true,maxRetries:12,retryDelay:150})}
}

async function verify(from,stage=releases){
  // A pending promise alone does not keep Node alive.
  function incomplete(){console.error('发行升级验证未完成，进程提前退出');process.exitCode=1}
  process.once('exit',incomplete)
  try{await verifyPair(from,stage)}finally{process.off('exit',incomplete)}
}
module.exports={verify}
if(require.main===module)verify(process.argv[2]).catch(error=>{console.error(error);process.exitCode=1})
