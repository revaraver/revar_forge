'use strict'
// Offline acceptance for a signed pair of Windows releases. Load the old
// verifier only after authenticating the old ZIP against our trusted key.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {spawn}=require('node:child_process')
const {Readable}=require('node:stream')
const assert=require('node:assert/strict')
const {join}=path
const releases=path.resolve(__dirname,'../../.forge-runtime-release')
const publicKey=require('../../backend/update-key.cjs')
const {verifyManifest,deltaIndex,compareVersions}=require('../../backend/update-fetch.cjs')
const {hashFile,digestTree}=require('../../backend/update-helper.cjs')
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'))
const signed=name=>verifyManifest(read(join(releases,name)),publicKey)

async function unpack(tmp,manifest,unpacker){
  const work=join(tmp,'v'+manifest.version),zip=join(work,'package.zip')
  fs.mkdirSync(work)
  fs.copyFileSync(join(releases,manifest.file),zip,fs.constants.COPYFILE_EXCL)
  assert.equal(await hashFile(zip),manifest.sha256)
  return unpacker.unpackRelease({work,manifest})
}

async function verify(from){
  const full=signed('update.json')
  assert(compareVersions(full.version,from)>0,'指定要检查的旧版本号，例如 0.3.1')
  const old=signed(`update-v${from}.json`),delta=signed(deltaIndex(from))
  assert.equal(old.version,from)
  assert.equal(delta.fullSha256,full.sha256)
  assert.equal(delta.version,full.version)
  assert.equal(delta.from,from)
  assert(delta.size<full.size)
  const tmp=fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(),'forge-release-check-')))
  try{
    const root=await unpack(tmp,old,require('../../backend/update-unpack.cjs'))
    require(join(root,'backend/update-fetch.cjs')).verifyManifest(full,require(join(root,'backend/update-key.cjs')))
    const fresh=await unpack(tmp,full,require(join(root,'backend/update-unpack.cjs')))
    const tree=await digestTree(fresh)
    assert.equal(tree,delta.tree)
    assert.deepEqual(read(join(fresh,'plugins/migrated-omp/resources.json')).skills,[])
    assert(!fs.readdirSync(fresh,{recursive:true}).some(name=>/\.(local|pem|sqlite|log|jsonl)$|(?:^|[\\/])(?:\.env|\.omp|revar_forge-data|APPEND_SYSTEM\.md|models\.yml)$/i.test(name)))
    console.log('旧版验签和解包通过',from,'→',full.version,full.size,'bytes')
    const {dataDir,agent}=require(join(root,'backend/engine.cjs')).privateRuntime(root,{
      FORGE_PRIVATE_ROOT:join(tmp,'private'),USERPROFILE:tmp,HOME:tmp
    })
    const prompt='请把能独立执行的任务并行安排。'
    fs.writeFileSync(join(agent,'APPEND_SYSTEM.md'),prompt)
    fs.writeFileSync(join(agent,'config.yml'),'# 本机选项\ncompaction:\n  enabled: true\n')
    fs.writeFileSync(join(dataDir,'draft'),'保留我的草稿')
    const repo='https://github.com/revaraver/revar_forge/releases'
    const base=`${repo}/download/v${full.version}/`
    const files=['update.json',deltaIndex(from),delta.file]
    let installed
    const update=require(join(fresh,'backend/client-update.cjs'))({root,dataDir,notify(){},
      fetch:async url=>{
        if(url===`${repo}/latest/download/update.json`)return Response.redirect(base+'update.json',302)
        const name=files.shift()
        assert.equal(url,base+name,'不应下载完整包或访问其他地址')
        return new Response(Readable.toWeb(fs.createReadStream(join(releases,name))))
      },
      install:async plan=>{
        assert.equal(plan.digest,tree)
        const helper=require(join(fresh,'backend/update-helper.cjs'))
        plan.ids=helper.prepare(plan).ids
        // Exercise the real directory switch. A local, noninteractive Node
        // process verifies the new entry and signals readiness instead of
        // launching the user's desktop or starting a daemon from a temp path.
        const previous=await helper.install(plan,{timeout:10000,start:(_exe,_args,opts)=>{
          assert(opts.env.FORGE_UPDATE_TOKEN)
          return spawn(process.execPath,['-e',`
            const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path')
            const loc=require('./backend/locations.cjs')
            assert.equal(require('./package.json').version,process.argv[1])
            assert(fs.existsSync(path.join(loc.agent,'extensions/settings-zh.ts')))
            assert(fs.existsSync(path.join(loc.agent,'settings-zh-dict.json')))
            assert.equal(require('yaml').parse('a: 1').a,1)
            require('./backend/update-helper.cjs').confirmStartup(loc.dataDir)
          `,full.version],{...opts,stdio:['ignore','ignore','inherit'],env:{...opts.env,HOME:tmp,USERPROFILE:tmp,APPDATA:tmp,LOCALAPPDATA:tmp}})
        }})
        assert(previous,'安装应保留旧程序')
        assert.equal(read(join(previous,'package.json')).version,from)
        installed=read(join(root,'package.json')).version
      }})
    const check=await update.run('check')
    assert.equal(check.delta,true,check.message)
    const download=await update.run('download')
    assert.equal(download.stage,'ready',download.message)
    await update.apply()
    assert.equal(installed,full.version)
    assert.equal(files.length,0)
    assert.equal(fs.readFileSync(join(dataDir,'draft'),'utf8'),'保留我的草稿')
    assert.equal(fs.readFileSync(join(agent,'APPEND_SYSTEM.md'),'utf8'),prompt)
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
verify(process.argv[2]).catch(error=>{console.error(error);process.exitCode=1})
