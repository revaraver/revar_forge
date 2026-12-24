'use strict'
const test=require('node:test'), assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {createHash}=require('node:crypto')
const {paths,privateRuntime,engineEnv,terminalEnv}=require('./engine.cjs')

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
  function bundle(value){
    manifest.extensionSha256=file('forge-compaction.ts',value)
    file('lock.json',JSON.stringify(manifest))
  }
  bundle('v1')
  return {root,app,dir,bundle}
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

test('私有启动清除系统选择，保留用户设置并仅更新受管压缩扩展',t=>{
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
