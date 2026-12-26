'use strict'
const test=require('node:test'), assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {createHash}=require('node:crypto')
const execFile=require('node:util').promisify(require('node:child_process').execFile)
const {paths,privateRuntime,engineEnv,terminalEnv}=require('./engine.cjs')
const {bundledDigests}=require('./bundled-extensions.cjs')
const defaults=['settings-zh-dict.json','extensions/settings-zh.ts','extensions/strata-native-video.ts']

test('系统兼容入口按用户目录、显式 agent、命名环境优先级解析路径',()=>{
  const home=os.tmpdir(),agent=path.join(home,'alternate')
  assert.equal(paths({},home).sessions,path.join(home,'.omp','agent','sessions'))
  const env={PI_CONFIG_DIR:'private',PI_CODING_AGENT_DIR:agent}
  assert.equal(paths(env,home).agent,agent)
  assert.equal(paths({...env,OMP_PROFILE:'default'},home).agent,agent)
  const named=paths({...env,OMP_PROFILE:'research'},home)
  assert.equal(named.agent,path.join(home,'private','profiles','research','agent'))
  assert.equal(named.logs,path.join(home,'private','profiles','research','logs'))
  assert.throws(()=>paths({...env,OMP_PROFILE:'../other'},home))
})

function fixture(t,storage){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forge-path-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const app=path.join(root,'app'),dir=path.join(app,'runtime')
  const file=(name,content)=>{
    const dest=path.join(dir,name)
    fs.mkdirSync(path.dirname(dest),{recursive:true})
    fs.writeFileSync(dest,content)
    return createHash('sha256').update(content).digest('hex')
  }
  const manifest={storage,sha256:file('omp/fomp.exe','fixture'),nodeSha256:file('node/node.exe','fixture'),policySha256:file('pinned.yml','{}')}
  const resources=path.join(app,'plugins','migrated-omp')
  function bundle(value){
    manifest.extensionSha256=file('forge-compaction.ts',value)
    manifest.bundledResources=bundledDigests(app)
    file('lock.json',JSON.stringify(manifest))
  }
  bundle('v1')
  return {root,app,dir,bundle,resources}
}

for(const withHome of [true,false]){
  test(`独立 FOMP 保留 Windows 用户目录和私有路径（HOME ${withHome?'已设置':'缺失'}）`,t=>{
    const {root,app,dir}=fixture(t,'sqlite-primary')
    const windows={USERPROFILE:path.join(root,'profile'),APPDATA:path.join(root,'roaming'),LOCALAPPDATA:path.join(root,'local')}
    if(withHome)windows.HOME=path.join(root,'shell-home')
    const storage=path.join(root,'portable'),config=path.join(storage,'home','.omp'),data=path.join(storage,'data')
    const env={...windows,FORGE_PRIVATE_ROOT:storage,PI_CONFIG_DIR:'wrong',OMP_PROFILE:'wrong',FORGE_DATA:'wrong'}
    const expected={root:config,agent:path.join(config,'agent'),logs:path.join(config,'logs'),sessions:path.join(data,'runtime','sessions')}
    // A second activation inherits the first one's environment.
    for(let i=0;i<2;i++){
      const runtime=privateRuntime(app,env)
      runtime.update(env)
      assert.equal(Object.hasOwn(env,'HOME'),withHome,'HOME 存在性不能改变')
      for(const [key,value] of Object.entries(windows))assert.equal(env[key],value,key)
      assert.equal(env.FORGE_LEGACY_OMP_AGENT,path.join(windows.USERPROFILE,'.omp','agent'))
      assert.equal(env.FORGE_AGY_ARCHIVE,path.join(windows.USERPROFILE,'.gemini','antigravity'))
      assert.equal(engineEnv(env).PI_CONFIG_FILES,path.join(dir,'pinned.yml'))
      assert.equal(engineEnv(env).PI_CODING_AGENT_DIR,expected.agent)
      assert.equal(env.FORGE_DATA,data)
      assert.deepEqual(paths(env,windows.USERPROFILE),expected)
      for(const [key,value] of Object.entries(expected))assert.equal(runtime[key],value,key)
    }
  })
}

test('旧模拟已将用户目录指向私有 home 时仍从归档定位外部 OMP',t=>{
  const {root,app}=fixture(t)
  const home=path.join(root,'revar_forge-data','home'),external=path.join(root,'external')
  const archive=path.join(external,'.gemini','antigravity')
  const env={HOME:home,USERPROFILE:home,FORGE_AGY_ARCHIVE:archive}
  privateRuntime(app,env).update(env)
  assert.equal(env.FORGE_AGY_ARCHIVE,archive)
  assert.equal(env.FORGE_LEGACY_OMP_AGENT,path.join(external,'.omp','agent'))
  assert.equal(engineEnv(env).PI_CODING_AGENT_DIR,path.join(home,'.omp','agent'))
})

test('私有启动清除系统选择，保留用户设置并校验受管压缩扩展',t=>{
  const {root,app,dir,bundle}=fixture(t)
  const systemHome=path.join(root,'external')
  const env={USERPROFILE:systemHome,Path:'windows',OMP_PROFILE:'wrong',PI_CONFIG_FILES:'wrong',PI_CODING_AGENT_DIR:'wrong',FORGE_DATA:'wrong',FORGE_OMP:'wrong',FORGE_JOB_PIPE:'stale'}
  assert.throws(()=>privateRuntime(app,{...env,FORGE_PRIVATE_ROOT:path.join(app,'data')}),/之外/)
  const runtime=privateRuntime(app,env)
  runtime.update(env)
  assert.equal(engineEnv(env).OMP_PROFILE,undefined);assert.equal(env.FORGE_JOB_PIPE,undefined)
  assert.equal(env.Path,'windows')
  assert.equal(terminalEnv(env).OMP_PROFILE,'wrong')
  assert.equal(terminalEnv(env).FORGE_DATA,undefined)
  assert.equal(terminalEnv(env).FORGE_CONFIG_ROOT,undefined)
  assert.equal(engineEnv(env).PI_NATIVES_DIR,path.join(runtime.root,'natives'))
  assert.equal(env.FORGE_OMP,path.join(dir,'omp','fomp.exe'))
  assert.equal(engineEnv(env).PI_CONFIG_FILES,path.join(dir,'pinned.yml'))
  assert.equal(env.FORGE_LEGACY_OMP_AGENT,path.join(systemHome,'.omp','agent'))
  assert.equal(privateRuntime(app,env).legacyAgent,runtime.legacyAgent)
  const config=path.join(root,'revar_forge-data','home','.omp'),agent=path.join(config,'agent')
  const logs=path.join(config,'logs'),sessions=path.join(agent,'sessions')
  assert.equal(paths(env,systemHome).agent,agent)
  const ext=path.join(agent,'extensions','forge-compaction.ts')
  const existing=[
    [path.join(runtime.dataDir,'desktop-options.json'),'{"tray":true}'],
    [path.join(agent,'config.yml'),'setupVersion: 3\n'],
    [path.join(logs,'previous.log'),'previous log\n'],
    [path.join(sessions,'existing.jsonl'),'{"type":"session"}\n']
  ]
  for(const [file,content] of existing){
    fs.mkdirSync(path.dirname(file),{recursive:true})
    fs.writeFileSync(file,content)
  }
  bundle('v2');privateRuntime(app,env)
  assert.equal(fs.readFileSync(ext,'utf8'),'v2')
  for(const [file,content] of existing)assert.equal(fs.readFileSync(file,'utf8'),content,file)
  fs.writeFileSync(ext,'custom');bundle('v3')
  assert.throws(()=>privateRuntime(app,env),/校验失败/)
  assert.equal(fs.readFileSync(ext,'utf8'),'custom')
  assert.equal(env.USERPROFILE,systemHome)
  assert.equal(Object.hasOwn(env,'HOME'),false)
  assert.deepEqual(paths(env,systemHome),{root:config,agent,logs,sessions})
})

test('源码缺少插件目录以及发布包仅有空目录时，锁清单为空且只安装压缩扩展',t=>{
  const {root,app,bundle}=fixture(t)
  const env={USERPROFILE:path.join(root,'用户'),FORGE_PRIVATE_ROOT:path.join(root,'便携 数据')}
  for(const version of ['v1','v2']){
    if(version==='v2'){
      fs.mkdirSync(path.join(app,'plugins'))
      bundle(version)
    }
    assert.deepEqual(bundledDigests(app),{})
    const {agent,dataDir}=privateRuntime(app,env)
    assert.deepEqual(fs.readdirSync(path.join(agent,'extensions')),['forge-compaction.ts'])
    assert.equal(fs.readFileSync(path.join(agent,'extensions/forge-compaction.ts'),'utf8'),version)
    assert(!fs.existsSync(path.join(dataDir,'bundled-omp.json')))
    assert(!fs.existsSync(path.join(agent,'migrated-omp-manifest.json')))
    assert(!fs.existsSync(path.join(agent,'settings-zh-dict.json')))
  }
})

test('旧版受管文件、用户改动和迁移记录保持原样，残留的本机迁移资源不会自动安装',t=>{
  const {root,app,bundle,resources}=fixture(t)
  const storage=path.join(root,'storage'),data=path.join(storage,'data'),agent=path.join(storage,'home/.omp/agent')
  const legacy=path.join(root,'original/.omp/agent')
  const env={FORGE_PRIVATE_ROOT:storage,FORGE_LEGACY_OMP_AGENT:legacy}
  for(const dir of [data,path.join(agent,'extensions'),path.join(legacy,'extensions'),path.join(legacy,'skills/private')])fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(legacy,'extensions/strata-native-video.ts'),'external')
  fs.writeFileSync(path.join(legacy,'skills/private/SKILL.md'),'private')
  fs.writeFileSync(path.join(legacy,'auth.json'),'credential')
  const digest=text=>createHash('sha256').update(text).digest('hex')
  fs.writeFileSync(path.join(data,'compaction.sha256'),digest('previous'))
  fs.writeFileSync(path.join(agent,'extensions/forge-compaction.ts'),'previous')
  const prior=Object.fromEntries(defaults.map(name=>[name,digest('previous '+name)]))
  const preserved=[
    [path.join(data,'bundled-omp.json'),JSON.stringify(prior)],
    [path.join(agent,'migrated-omp-manifest.json'),JSON.stringify({tool:'migrated-omp',version:1,entries:[]})],
    [path.join(agent,'extensions/settings-zh.ts'),'previous extensions/settings-zh.ts'],
    [path.join(agent,'extensions/krill-gemini-prompt.ts'),'opted in'],
    [path.join(agent,'settings-zh-dict.json'),'my dictionary'],
  ]
  const when=new Date('2020-01-01T00:00:00Z')
  for(const [file,value] of preserved){fs.writeFileSync(file,value);fs.utimesSync(file,when,when)}
  // A development sync can leave an old migration kit alongside an empty lock.
  fs.mkdirSync(path.join(resources,'extensions'),{recursive:true})
  fs.writeFileSync(path.join(resources,'resources.json'),JSON.stringify({files:[defaults[0]],extensions:defaults.slice(1).map(name=>path.basename(name)),
    protectedExtensions:['forge-compaction.ts'],optInExtensions:['krill-gemini-prompt.ts']}))
  for(const name of defaults)fs.writeFileSync(path.join(resources,name),'new '+name)
  assert.deepEqual(bundledDigests(app),Object.fromEntries(defaults.map(name=>[name,digest('new '+name)])))
  for(const version of ['v1','v2']){
    if(version==='v2')bundle(version)
    privateRuntime(app,env)
    assert.equal(fs.readFileSync(path.join(agent,'extensions/forge-compaction.ts'),'utf8'),version)
    for(const [file,value] of preserved){
      assert.equal(fs.readFileSync(file,'utf8'),value,file)
      assert.equal(fs.statSync(file).mtimeMs,when.getTime(),file)
    }
    for(const name of ['extensions/strata-native-video.ts','skills','auth.json'])assert(!fs.existsSync(path.join(agent,name)))
  }
})

test('扩展目录不能经联接重定向，压缩源码受损时拒绝启动并保留原文件',t=>{
  const {root,app,dir}=fixture(t)
  const storage=path.join(root,'temp'),agent=path.join(storage,'home/.omp/agent'),outside=path.join(root,'outside')
  fs.mkdirSync(agent,{recursive:true});fs.mkdirSync(outside)
  fs.symlinkSync(outside,path.join(agent,'extensions'),'junction')
  const activate=()=>privateRuntime(app,{FORGE_PRIVATE_ROOT:storage})
  assert.throws(activate,/不能是链接/)
  assert.deepEqual(fs.readdirSync(outside),[])
  fs.unlinkSync(path.join(agent,'extensions'))
  activate()
  fs.writeFileSync(path.join(dir,'forge-compaction.ts'),'changed after packaging')
  assert.throws(activate,/固定版本校验失败/)
  assert.equal(fs.readFileSync(path.join(agent,'extensions/forge-compaction.ts'),'utf8'),'v1')
})

test('多个独立入口并发首次初始化及升级时，共用完整的压缩扩展和受管摘要',async t=>{
  const {app,root,bundle}=fixture(t)
  const agent=path.join(root,'revar_forge-data/home/.omp/agent')
  for(const version of ['v1','v2']){
    if(version==='v2')bundle(version)
    const run=()=>execFile(process.execPath,['-e','require(process.argv[1]).privateRuntime(process.argv[2],{})',require.resolve('./engine.cjs'),app],{windowsHide:true})
    for(const result of await Promise.allSettled(Array.from({length:4},run)))if(result.status==='rejected')throw result.reason
    assert.equal(fs.readFileSync(path.join(agent,'extensions/forge-compaction.ts'),'utf8'),version)
    assert.deepEqual(fs.readdirSync(path.join(agent,'extensions')),['forge-compaction.ts'])
    assert.equal(fs.readFileSync(path.join(root,'revar_forge-data/data/compaction.sha256'),'utf8'),createHash('sha256').update(version).digest('hex'))
  }
})
