'use strict'
// node backend/command-registration-ui-smoke.cjs — packaged desktop IPC and files,
// with a private registry in memory. The command module cannot launch PowerShell.
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {fileURLToPath}=require('node:url')
const prefix='forge-command-ui-'
const builds={standalone:path.resolve(__dirname,'../.forge-runtime-standalone'),release:path.resolve(__dirname,'../.forge-runtime-release/revar_forge')}

function hiddenHost(){
  const host=require('./smoke-host.cjs'),{app,session}=require('electron')
  const {HOME,FORGE_PRIVATE_ROOT,FORGE_DATA,LOCALAPPDATA,FORGE_COMMAND_BUILD}=process.env
  const root=builds[FORGE_COMMAND_BUILD]
  assert(path.isAbsolute(HOME)&&path.basename(HOME).startsWith(prefix))
  assert.equal(FORGE_PRIVATE_ROOT,HOME);assert.equal(FORGE_DATA,path.join(HOME,'data'))
  assert.equal(LOCALAPPDATA,path.join(HOME,'local'))
  const desktop=path.join(FORGE_DATA,'desktop'),dist=path.join(root,'dist-v2')
  fs.mkdirSync(desktop,{recursive:true})
  app.setPath('userData',desktop);app.setPath('sessionData',desktop)
  app.commandLine.appendSwitch('disable-background-networking')
  app.commandLine.appendSwitch('disable-component-update')
  app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')
  app.once('ready',()=>{
    session.defaultSession.webRequest.onBeforeRequest(({url},reply)=>{
      const target=new URL(url)
      const file=target.protocol==='file:'&&!target.host&&path.relative(dist,fileURLToPath(target))
      const local=file&&!path.isAbsolute(file)&&!file.startsWith('..')
      reply({cancel:!local&&!['about:','data:','blob:'].includes(target.protocol)})
    })
  })
  const Module=require('node:module')
  const filename=require.resolve(path.join(root,'backend/command-registration.cjs'))
  const entry=new Module(filename,module),load=entry.require.bind(entry)
  entry.require=name=>/^(node:)?child_process$/.test(name)?{execFile(){assert.fail('禁止读写真实注册表')}}:load(name)
  entry.load(filename)
  const registration=entry.exports
  const audit=app.commandAudit={calls:[],writes:[],notifications:0}
  const registry={user:{kind:null,value:null},machine:path.join(HOME,'其他命令'),apps:[]}
  const system={env:{LOCALAPPDATA,USERPROFILE:HOME,Path:path.join(HOME,'.local/bin')},read:async()=>structuredClone(registry),
    write:async(before,after)=>{assert.deepEqual(before,registry.user);registry.user=after;audit.writes.push(after.value)},
    notify:async()=>{audit.notifications++}}
  entry.exports=options=>{
    assert.equal(options.root,root);assert.equal(options.dataDir,FORGE_DATA)
    audit.calls.push(options.action)
    return registration(options,system)
  }
  require.cache[filename]=entry
  host.start({[FORGE_COMMAND_BUILD]:true})
}

async function check(channel){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),prefix)),root=builds[channel]
  let app,page,safe=false
  try{
    const env=require('./standalone-ui-smoke.cjs').standaloneEnv(base)
    Object.assign(env,{FORGE_COMMAND_BUILD:channel,FORGE_LEGACY_OMP_AGENT:path.join(base,'.omp','agent'),
      FLOW_MCP_PORT:'0',FORGE_COMFY_PORT:'0',FORGE_DIRECTOR_PORT:'0'})
    app=await require('./smoke-launch.cjs')({entry:__filename,env})
    page=await app.firstWindow({timeout:15000});page.setDefaultTimeout(10000)
    const errors=[]
    page.on('pageerror',error=>errors.push(error.message))
    const section=scope=>scope.getByRole('region',{name:'命令行快捷命令'})
    const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
    const audit=()=>app.evaluate(({app})=>app.commandAudit)
    const welcome=section(page.locator('.welcome'))
    await button(welcome,'注册命令').waitFor()
    assert.equal(fileURLToPath(page.url()),path.join(root,'dist-v2/index.html'))
    const info=await page.evaluate(()=>window.forge.call('info'))
    assert.equal(info.dataDir,env.FORGE_DATA);assert.equal(info.home,base);safe=true
    const initial=await audit()
    assert(initial.calls.includes('status')&&initial.calls.every(action=>action==='status'))
    assert.deepEqual(initial.writes,[])
    assert(await button(page.locator('.welcome'),'打开文件夹').isEnabled())
    const bin=path.join(env.LOCALAPPDATA,'revar_forge','commands')
    assert(!fs.existsSync(bin))
    if(channel==='standalone'){
      await button(welcome,'暂不注册').click()
      await welcome.waitFor({state:'hidden'})
      assert.deepEqual((await audit()).writes,[])
    }else{
      await button(welcome,'注册命令').click()
      await button(welcome,'注销命令').waitFor()
    }
    await button(page.locator('.on-footer'),'设置').click()
    const panel=page.getByRole('dialog',{name:'工作台设置'})
    await button(panel,'常规').click()
    const settings=section(panel)
    const legacy=path.join(base,'.local/bin'),old=path.join(base,'旧包')
    const script=`@echo off\r\nsetlocal\r\n"${path.join(old,'runtime/node/node.exe')}" "${path.join(old,'fomp.cjs')}" %*\r\nexit /b %errorlevel%\r\n`
    let backup
    if(channel==='standalone'){
      await button(settings,'注册命令').waitFor()
      const other=path.join(base,'其他命令','rf.cmd')
      fs.mkdirSync(path.dirname(other));fs.writeFileSync(other,'private')
      await button(settings,'刷新命令状态').click()
      await settings.getByRole('status').filter({hasText:'同名冲突'}).waitFor()
      assert((await settings.innerText()).includes(other))
      assert.equal(await button(settings,'注册命令').count(),0)
      assert.equal(await button(settings,'强制重新注册').count(),0)
      assert((await settings.innerText()).includes('系统 PATH'))
      assert.deepEqual((await audit()).writes,[])
      assert.equal(fs.readFileSync(other,'utf8'),'private')
      fs.unlinkSync(other)
      fs.mkdirSync(legacy,{recursive:true})
      for(const name of ['rf','fomp'])fs.writeFileSync(path.join(legacy,name+'.cmd'),script)
      await button(settings,'刷新命令状态').click()
      await button(settings,'强制重新注册').click()
      assert((await settings.innerText()).includes(old))
      await button(settings,'取消').click()
      assert.deepEqual((await audit()).writes,[])
      await button(settings,'强制重新注册').click()
      await button(settings,'确认重新注册').click()
      await settings.getByRole('status').filter({hasText:'已注册'}).waitFor()
      backup=await settings.locator('.command-backup code').innerText()
      assert.equal(path.dirname(backup),legacy)
      for(const name of ['rf','fomp']){
        assert.equal(fs.readFileSync(path.join(backup,name+'.cmd'),'utf8'),script)
        assert.match(fs.readFileSync(path.join(legacy,name+'.cmd'),'utf8'),/%LOCALAPPDATA%/)
      }
    }
    await button(settings,'注销命令').waitFor()
    assert.deepEqual((await audit()).writes,[bin])
    for(const name of ['rf','fomp'])assert(fs.existsSync(path.join(bin,name+'.cmd')))
    await button(settings,'注销命令').click()
    await button(settings,'注册命令').waitFor()
    const final=await audit()
    if(backup){
      assert.equal(final.calls.filter(action=>action==='force').length,1)
      assert.deepEqual(fs.readdirSync(legacy),[path.basename(backup)])
      assert((await settings.innerText()).includes(backup))
    }
    assert.deepEqual(final.writes,[bin,null]);assert.equal(final.notifications,2)
    assert.deepEqual(fs.readdirSync(bin),[])
    assert.deepEqual(await page.evaluate(()=>window.forge.call('workers')),[])
    assert.deepEqual(errors,[])
    console.log(channel,'欢迎提示与常规设置、可选命令注册和安全注销通过；未调用系统注册表')
  }finally{
    if(safe&&!page.isClosed())await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    try{await app?.close()}finally{await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:150})}
  }
}
async function test(){for(const channel of Object.keys(builds))await check(channel)}
if(process.versions.electron)hiddenHost()
else if(require.main===module)test().then(()=>process.exit(0),error=>{console.error(error);process.exit(1)})
