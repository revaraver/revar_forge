'use strict'
// Only disposable data moves. Keep all executable paths stable across runs.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict')
const {execFileSync}=require('node:child_process')
async function main(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-portable-'))
  const pkg=path.resolve(__dirname,'../.forge-runtime-standalone'),data=path.join(base,'data')
  const config=path.join(base,'home','.omp'),agent=path.join(config,'agent')
  const windows={USERPROFILE:base,APPDATA:path.join(base,'roaming'),LOCALAPPDATA:path.join(base,'local')}
  const env={...process.env}
  for(const key of Object.keys(env))if(/API_KEY|TOKEN|^FORGE_|^ORBIT_|^PI_|^OMP_|^ELECTRON_|^NODE_|^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA)$|_PROXY$/i.test(key))delete env[key]
  Object.assign(env,windows,{FORGE_PRIVATE_ROOT:base,HOME:path.join(base,'shell-home'),
    Path:[path.join(env.SystemRoot,'System32'),env.SystemRoot].join(';'),FORGE_DATA:data,OMP_PROFILE:'other',PI_CONFIG_FILES:path.join(base,'invalid.yml'),
    FORGE_OMP:path.join(base,'missing-omp.exe'),FORGE_NODE:path.join(base,'missing-node.exe'),ANTIGRAVITY_GEMINI_DIR:path.join(base,'.gemini')})
  try{
    fs.mkdirSync(env.HOME)
    const opts={cwd:pkg,windowsHide:true,env,encoding:'utf8',timeout:35000,stdio:['ignore','pipe','pipe']}
    const cli=(args,cmd='rf.cmd')=>execFileSync(process.env.ComSpec,['/d','/c',cmd,...args],opts).trim()
    assert.match(cli(['--version']),/19\.6\.0/)
    const compaction=path.join(agent,'extensions','forge-compaction.ts')
    const checkExtensions=()=>{
      assert.deepEqual(fs.readdirSync(path.dirname(compaction)),['forge-compaction.ts'])
      assert.deepEqual(fs.readFileSync(compaction),fs.readFileSync(path.join(pkg,'runtime','forge-compaction.ts')))
      assert(!fs.existsSync(path.join(agent,'settings-zh-dict.json')))
      assert(!fs.existsSync(path.join(data,'bundled-omp.json')))
    }
    checkExtensions()
    fs.unlinkSync(compaction)
    assert.equal(cli(['config','path','--json'],'fomp.cmd'),agent)
    checkExtensions()
    assert(!fs.existsSync(path.join(pkg,'runtime','omp','omp.exe')))
    const effective=JSON.parse(cli(['config','list','--json']))
    for(const k of ['update.auto','startup.checkUpdate'])assert.equal(effective[k].value,false)
    assert.equal(effective['skills.enableAgentsUser'].value,false)
    assert.equal(effective['skills.enableAgentsProject'].value,true)
    const globalConfig=path.join(agent,'config.yml')
    const prior=fs.existsSync(globalConfig)?fs.readFileSync(globalConfig):null
    try {
      fs.writeFileSync(globalConfig,'disabledProviders: [test-disable, another-provider]\n')
      const settings=JSON.parse(cli(['config','list','--json']))
      assert.deepEqual(settings.disabledProviders.value,['test-disable','another-provider'])
      assert.equal(settings['skills.enableAgentsUser'].value,false)
    } finally {
      if(prior)fs.writeFileSync(globalConfig,prior)
      else fs.rmSync(globalConfig,{force:true})
    }
    const node=path.join(pkg,'runtime','node','node.exe')
    const probe=`
      require('node-pty');require('diff');require('./backend/locations.cjs')
      const {HOME,USERPROFILE,APPDATA,LOCALAPPDATA,PI_CONFIG_DIR,PI_CONFIG_FILES}=require('./backend/engine.cjs').engineEnv()
      const dirs=require('./backend/engine.cjs').paths()
      // FOMP 19.6.0 uses path.join for its config root, including the logs directory.
      const config=require('node:path').join(require('node:os').homedir(),PI_CONFIG_DIR||'.omp')
      process.stdout.write(JSON.stringify({windows:{HOME,USERPROFILE,APPDATA,LOCALAPPDATA},dirs,config,policy:PI_CONFIG_FILES}))
    `
    const {HOME,...withoutHome}=env
    for(const [childEnv,expected] of [[env,{...windows,HOME}],[withoutHome,windows]]){
      const actual=JSON.parse(execFileSync(node,['-e',probe],{...opts,env:childEnv}))
      assert.deepEqual(actual.windows,expected)
      assert.equal(actual.config,config)
      assert.equal(actual.policy,path.join(pkg,'runtime','pinned.yml'))
      assert.deepEqual(actual.dirs,{root:config,agent,logs:path.join(config,'logs'),sessions:path.join(data,'runtime','sessions')})
    }
    if(path.isAbsolute(path.relative(base,pkg))){
      const storage=fs.mkdtempSync(path.resolve(pkg,'../.forge-runtime-check-'))
      try{
        const cross={...env,FORGE_PRIVATE_ROOT:storage}
        const actual=JSON.parse(execFileSync(node,['-e',probe],{...opts,env:cross}))
        const target=path.join(storage,'home','.omp')
        assert.equal(fs.realpathSync.native(actual.config),target)
        assert.deepEqual(actual.windows,{...windows,HOME})
        const run=()=>execFileSync(node,['fomp.cjs','config','list','--json'],{...opts,env:cross})
        assert.equal(JSON.parse(run())['update.auto'].value,false)
        assert(fs.existsSync(path.join(target,'agent','agent.db')))
        assert(fs.existsSync(path.join(target,'natives')))
        fs.unlinkSync(actual.config)
        fs.mkdirSync(actual.config)
        const conflict= require('node:child_process').spawnSync(node,['-e',probe],{...opts,env:cross})
        assert.notEqual(conflict.status,0)
        assert.match(conflict.stderr,/目录联接/)
        assert(fs.statSync(actual.config).isDirectory())
        console.log('Cross-volume FOMP config, native modules and junction collision protection OK')
      }finally{ await fs.promises.rm(storage,{recursive:true,force:true,maxRetries:10,retryDelay:200}) }
    }
    console.log('Fixed-path native CLI: version, Windows environment, private paths, no auto-update, native dependencies OK')
    const result=execFileSync(node,[path.join(__dirname,'private-engine-smoke.cjs')],{...opts,timeout:90000})
    assert.match(result,/Native rpc-ui advisor reviewed, steered and persisted one note/)
    console.log(result.trim())
    console.log('Fixed-path daemon: loopback, private journal and resume OK')
    const fake=path.join(base,'invalid-package')
    const dir=path.join(fake,'runtime','omp')
    fs.mkdirSync(dir,{recursive:true})
    fs.copyFileSync(path.join(pkg,'runtime','lock.json'),path.join(fake,'runtime','lock.json'))
    const load=()=>require('./engine.cjs').privateRuntime(fake,env)
    assert.throws(load,/ENOENT/)
    fs.writeFileSync(path.join(dir,'fomp.exe'),'damaged fixture, never executed')
    assert.throws(load,/固定版本校验失败/)
    assert.equal(fs.existsSync(path.join(base,'.omp')),false)
    assert.equal(fs.existsSync(path.join(env.HOME,'.omp')),false)
    console.log('Corrupt/missing private OMP rejected without fallback')
  }finally{
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:15,retryDelay:200})
  }
}
main().catch(e=>{console.error(String(e.stack).slice(0,1300));process.exitCode=1})
