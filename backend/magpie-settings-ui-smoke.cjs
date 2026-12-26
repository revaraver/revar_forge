'use strict'
// node backend/magpie-settings-ui-smoke.cjs — built desktop, private home and plugin files.
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {fileURLToPath}=require('node:url')
const prefix='forge-magpie-ui-',root=path.resolve(__dirname,'../.forge-runtime-standalone')
const json=file=>JSON.parse(fs.readFileSync(file,'utf8'))

function hiddenHost(){
  const host=require('./smoke-host.cjs'),{app,session}=require('electron')
  const {HOME,FORGE_PRIVATE_ROOT,FORGE_DATA,LOCALAPPDATA,APPDATA}=process.env
  assert(path.isAbsolute(HOME)&&path.basename(HOME).startsWith(prefix))
  assert.equal(FORGE_PRIVATE_ROOT,HOME);assert.equal(FORGE_DATA,path.join(HOME,'data'))
  assert.equal(LOCALAPPDATA,path.join(HOME,'local'));assert.equal(APPDATA,path.join(HOME,'roaming'))
  process.chdir(HOME)
  const desktop=path.join(FORGE_DATA,'desktop'),dist=path.join(root,'dist-v2')
  fs.mkdirSync(desktop,{recursive:true})
  app.setPath('home',HOME);app.setPath('userData',desktop);app.setPath('sessionData',desktop)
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
  // Welcome and General both inspect command registration. Keep them off the user's registry.
  const commands=require.resolve(path.join(root,'backend/command-registration.cjs')),registration=require(commands)
  require.cache[commands].exports=options=>{
    assert.equal(options.action,'status')
    return registration(options,{env:{LOCALAPPDATA,USERPROFILE:HOME},read:async()=>({user:{kind:null,value:null},machine:'',apps:[]})})
  }
  const filename=require.resolve(path.join(root,'backend/magpie-setup.cjs')),setup=require(filename)
  require.cache[filename].exports=options=>{
    assert.equal(options.root,root);assert.equal(options.storage,HOME);assert.equal(options.home,HOME)
    return setup(options,async()=>null)
  }
  host.start({standalone:true})
}

async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),prefix))
  let app,page,safe=false
  try{
    const env=require('./standalone-ui-smoke.cjs').standaloneEnv(base)
    Object.assign(env,{FORGE_LEGACY_OMP_AGENT:path.join(base,'.omp','agent'),FLOW_MCP_PORT:'0',FORGE_COMFY_PORT:'0',FORGE_DIRECTOR_PORT:'0'})
    const config=path.join(base,'.config','magpie','plugins.json'),agentDir=path.join(base,'home','.omp','agent')
    const version=name=>json(path.join(root,'resources','magpie',name,'package.json')).version
    const agentVersion=version('forge-adapter'),compatVersion=version('magpie-model-compat')
    app=await require('./smoke-launch.cjs')({entry:__filename,env})
    page=await app.firstWindow({timeout:15000});page.setDefaultTimeout(10000)
    const errors=[]
    page.on('pageerror',error=>errors.push(error.message))
    const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
    await button(page.locator('.on-footer'),'设置').waitFor()
    assert.equal(fileURLToPath(page.url()),path.join(root,'dist-v2/index.html'))
    const info=await page.evaluate(()=>window.forge.call('info'))
    assert.equal(info.standalone,true);assert.equal(info.home,base);assert.equal(info.dataDir,env.FORGE_DATA);safe=true
    await button(page.locator('.on-footer'),'设置').click()
    const dialog=page.getByRole('dialog',{name:'工作台设置'})
    await button(dialog,'Magpie').click()
    const panel=dialog.getByRole('region',{name:'Magpie 外部应用'})
    const agent=panel.getByRole('article',{name:'Forge Agent'}),compat=panel.getByRole('article',{name:'模型兼容插件'})
    const refresh=()=>button(panel,'刷新状态').click()
    await panel.getByText('未检测到 Magpie',{exact:true}).waitFor()
    assert((await panel.innerText()).includes(config));assert(!fs.existsSync(config))
    assert.equal(await button(panel,'接入 Forge Agent').count(),0)

    fs.mkdirSync(path.dirname(config),{recursive:true})
    fs.writeFileSync(config,'{"plugins":')
    await refresh()
    await panel.getByRole('alert').waitFor()
    assert.equal(fs.readFileSync(config,'utf8'),'{"plugins":')
    const left={token:'private-fixture-value'}
    fs.writeFileSync(config,JSON.stringify({plugins:[],left}))
    await refresh()
    await button(agent,'接入 Forge Agent').waitFor()
    assert.equal(await panel.getByRole('alert').count(),0)
    assert((await agent.innerText()).includes(agentDir))
    assert((await agent.innerText()).includes(agentVersion));assert((await compat.innerText()).includes(compatVersion))
    assert.match(await compat.innerText(),/上游.*远程网关.*无需重复安装/)
    await button(agent,'接入 Forge Agent').click()
    await agent.getByText('已启用',{exact:true}).waitFor()
    const first=json(config)
    assert.equal(first.plugins.length,1);assert.deepEqual(first.left,left)
    assert((await agent.innerText()).includes(first.plugins[0].spec))
    await button(compat,'安装兼容插件').click()
    await compat.getByText('已启用',{exact:true}).waitFor()
    const both=json(config)
    assert.equal(both.plugins.length,2);assert.deepEqual(both.left,left)
    assert.match(await panel.innerText(),/重载插件[\s\S]*Agents[\s\S]*revar_forge[\s\S]*刷新/)
    assert(!(await panel.innerText()).includes(left.token))
    for(const plugin of both.plugins)plugin.off=true
    fs.writeFileSync(config,JSON.stringify(both))
    await refresh()
    await button(agent,'启用 Forge Agent').waitFor()
    await button(compat,'启用兼容插件').waitFor()
    await button(panel,'同时启用两个插件').click()
    for(const item of [agent,compat])await item.getByText('已启用',{exact:true}).waitFor()
    const saved=json(config)
    assert.equal(saved.plugins.length,2);assert(saved.plugins.every(plugin=>!plugin.off));assert.deepEqual(saved.left,left)
    await button(dialog,'常规').click()
    await button(dialog,'Magpie').click()
    for(const item of [agent,compat])await item.getByText('已启用',{exact:true}).waitFor()
    assert.deepEqual(await page.evaluate(()=>window.forge.call('workers')),[])
    assert.deepEqual(errors,[])
    console.log('Magpie 私有配置检测、错误恢复、独立安装与合并启用通过，未启动对话')
  }finally{
    if(safe&&!page.isClosed())await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    try{await app?.close()}finally{await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:150})}
  }
}
if(process.versions.electron)hiddenHost()
else if(require.main===module)test().then(()=>process.exit(0),error=>{console.error(error);process.exit(1)})
