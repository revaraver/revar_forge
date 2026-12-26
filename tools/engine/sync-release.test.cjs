'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const {createHash}=require('node:crypto')
const {releaseTarget,syncFiles}=require('./sync-release.cjs')
const pack=require('./release.cjs')

function put(root,name,text){
  const file=path.join(root,name)
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,text)
  return file
}
const read=(root,name)=>fs.readFileSync(path.join(root,name),'utf8')
const hash=text=>createHash('sha256').update(text).digest('hex')
const hashes={policySha256:hash('policy'),extensionSha256:hash('extension')}
function fixture(t,version){
  const root=fs.mkdtempSync(path.join(__dirname,'.sync-test-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const output=path.join(root,'revar_forge'),stage=path.join(root,'stage')
  const pkg=JSON.stringify({name:'revar_forge',forgeChannel:'release',forgeNotes:'已发布的说明',...version})
  const lock={revision:'engine',managedRoots:['backend','runtime','plugins'],bundledResources:{old:true},
    sha256:hash('engine'),nodeSha256:hash('node'),policySha256:hash('old'),extensionSha256:hash('old')}
  put(output,'.forge-standalone','engine')
  put(output,'package.json',pkg)
  put(output,'runtime/lock.json',JSON.stringify(lock))
  put(stage,'runtime/pinned.yml','policy')
  put(stage,'runtime/forge-compaction.ts','extension')
  return {root,output,stage,pkg,lock}
}

for(const version of [{version:'0.4.0'},{version:'0.4.1-nightly.7',forgeBase:'0.4.0'}]){
  test(`本机同步 ${version.version} 仅更新业务文件及策略和压缩扩展散列`,t=>{
    const {root,output,stage,pkg,lock}=fixture(t,version)
    put(root,'package.json',JSON.stringify({version:'1.0.0'}))
    put(root,'backend/new-feature.cjs','new')
    put(root,'backend/private.bak.cjs','private')
    pack.application(root,stage,pack.copier(root,stage),true)
    put(stage,'dist-v2/index.html','new entry')
    put(stage,'dist-v2/assets/new.js','new asset')
    put(output,'dist-v2/assets/old.js','open window')
    put(output,'plugins/local/index.mjs','local plugin')
    put(output,'my-file','user')
    const fixed=['resources/app/package.json','revar_forge.exe','runtime/omp/fomp.exe','runtime/node/node.exe',
      'node_modules/yaml/index.js','version','locales/en-US.pak']
    for(const name of fixed){put(output,name,'installed');put(stage,name,'source')}
    const same=put(output,'preload.cjs','unchanged')
    fs.utimesSync(same,1,1)
    put(stage,'preload.cjs','unchanged')
    syncFiles(releaseTarget(root,['--sync-release']),stage,hashes)
    assert.equal(read(output,'package.json'),pkg)
    for(const name of fixed)assert.equal(read(output,name),'installed',name)
    assert.equal(fs.statSync(same).mtimeMs,1000)
    assert.equal(read(output,'plugins/local/index.mjs'),'local plugin')
    assert.equal(read(output,'my-file'),'user')
    assert.equal(read(output,'dist-v2/assets/old.js'),'open window')
    assert.equal(read(output,'dist-v2/assets/new.js'),'new asset')
    assert.equal(read(output,'dist-v2/index.html'),'new entry')
    assert.equal(read(output,'backend/new-feature.cjs'),'new')
    assert.equal(fs.existsSync(path.join(output,'backend/private.bak.cjs')),false)
    const updated=JSON.parse(read(output,'runtime/lock.json'))
    assert.deepEqual(updated,{...lock,...hashes,...(!version.forgeBase&&{localBuild:true})})
    assert.equal(updated.policySha256,hash(read(output,'runtime/pinned.yml')))
    assert.equal(updated.extensionSha256,hash(read(output,'runtime/forge-compaction.ts')))
  })
}

test('完全相同的 Stable 不改锁，单独更新脚本也标记为本机构建',t=>{
  const {stage,output,lock}=fixture(t,{version:'0.5.0'})
  const original=JSON.stringify({...lock,...hashes})
  put(output,'runtime/lock.json',original)
  put(output,'runtime/pinned.yml','policy')
  put(output,'runtime/forge-compaction.ts','extension')
  put(output,'desktop.cjs','before')
  put(stage,'desktop.cjs','before')
  syncFiles(output,stage,hashes)
  assert.equal(read(output,'runtime/lock.json'),original)
  put(stage,'desktop.cjs','edited')
  syncFiles(output,stage,hashes)
  assert.deepEqual(JSON.parse(read(output,'runtime/lock.json')),{...lock,...hashes,localBuild:true})
})

test('拒绝混用参数、开发版和指向程序目录之外的联接，已有文件保持原状',t=>{
  const {root,output,stage}=fixture(t,{version:'0.4.0'})
  for(const option of ['--release','--sync','--candidate','--test-ui'])
    assert.throws(()=>releaseTarget(root,['--sync-release',option]),/单独/)
  put(output,'package.json','{"name":"revar_forge"}')
  assert.throws(()=>releaseTarget(root,['--sync-release']),/正式版/)
  const external=path.join(root,'outside')
  put(external,'launch.cjs','private')
  put(output,'desktop.cjs','installed')
  put(stage,'desktop.cjs','source')
  put(stage,'resources/app/launch.cjs','source')
  fs.mkdirSync(path.join(output,'resources'))
  fs.symlinkSync(external,path.join(output,'resources/app'),'junction')
  assert.throws(()=>syncFiles(output,stage,hashes),/目录联接/)
  assert.equal(read(external,'launch.cjs'),'private')
  assert.equal(read(output,'desktop.cjs'),'installed')
})

test('开发独立版同步仍写入自己的 package、依赖及引擎锁',t=>{
  const {stage,output}=fixture(t,{version:'0.4.0'})
  put(stage,'package.json','{"version":"1.0.0"}')
  put(stage,'runtime/lock.json','{"revision":"development"}')
  put(stage,'node_modules/yaml/index.js','library')
  syncFiles(output,stage)
  assert.deepEqual(JSON.parse(read(output,'package.json')),{version:'1.0.0'})
  assert.equal(read(output,'node_modules/yaml/index.js'),'library')
  assert.deepEqual(JSON.parse(read(output,'runtime/lock.json')),{revision:'development'})
})
