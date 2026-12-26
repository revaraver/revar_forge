'use strict'
// node backend/magpie-settings-ui-smoke.cjs [--installed] — built desktop, private home and plugin files.
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {fileURLToPath}=require('node:url')
const prefix='forge-magpie-ui-'
const root=process.versions.electron?process.env.FORGE_UPDATE_SMOKE_ROOT:path.resolve(__dirname,process.argv.includes('--installed')?'../revar_forge':'../.forge-runtime-release/revar_forge')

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
  host.start({release:true,releaseRoot:root})
}

async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),prefix))
  let app,page,safe=false
  try{
    const env=require('./standalone-ui-smoke.cjs').standaloneEnv(base)
    Object.assign(env,{FORGE_LEGACY_OMP_AGENT:path.join(base,'.omp','agent'),FLOW_MCP_PORT:'0',FORGE_COMFY_PORT:'0',FORGE_DIRECTOR_PORT:'0'})
    const config=path.join(base,'.config','magpie','plugins.json'),agentDir=path.join(base,'home','.omp','agent')
    env.FORGE_UPDATE_SMOKE_ROOT=root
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
    const selection=agent.getByRole('heading',{name:'选择模型'})
    const managed=agent.getByText('已启用 · 当前内置版',{exact:true})
    const settings=()=>JSON.parse(fs.readFileSync(config,'utf8'))
    await panel.getByText('未检测到 Magpie',{exact:true}).waitFor()
    assert((await panel.innerText()).includes(config));assert(!fs.existsSync(config))
    assert.equal(await button(panel,'安装 Forge Agent').count(),0)
    const builtIn=await panel.getByRole('article',{name:'提示词与视频兼容'}).innerText()
    assert.match(builtIn,/无需安装插件[\s\S]*第三方 Responses.*模型名.*GPT-6\.2.*提示词/)
    assert.match(builtIn,/Astra.*视频.*画面和声音.*上游支持/)
    assert.match(builtIn,/动态路由组.*实际.*外部插件.*magpie-model-compat/)

    fs.mkdirSync(path.dirname(config),{recursive:true})
    fs.writeFileSync(config,'{"plugins":')
    await refresh()
    await panel.getByRole('alert').waitFor()
    assert.equal(fs.readFileSync(config,'utf8'),'{"plugins":')
    const left={token:'private-fixture-value'}
    fs.writeFileSync(config,JSON.stringify({plugins:[],left}))
    await refresh()
    await agent.getByText('未登记',{exact:true}).waitFor()
    assert.equal(await compat.count(),0)
    assert.equal(await panel.getByRole('alert').count(),0)
    assert((await agent.innerText()).includes(agentDir))
    assert.deepEqual(settings(),{plugins:[],left})
    await button(agent,'安装 Forge Agent').click()
    await managed.waitFor()
    await selection.waitFor()
    assert.match(await agent.innerText(),/Agents[\s\S]*revar_forge[\s\S]*刷新/)
    assert.equal(await agent.getByRole('button').count(),0)
    const installed=settings()
    assert.deepEqual(installed.left,left)
    assert.equal(installed.plugins.length,1)
    async function checkAgent(spec){
      assert.equal(path.dirname(path.dirname(spec)),path.join(base,'magpie-plugins'))
      assert.equal(path.basename(spec),'forge.agent.mjs')
      assert(fs.statSync(spec).isFile())
      assert((await agent.innerText()).includes(spec))
    }
    await checkAgent(installed.plugins[0].spec)

    const spec=path.join(base,'magpie-plugins','v1.2.3-a1b2c3','forge-adapter')
    fs.mkdirSync(spec,{recursive:true})
    fs.writeFileSync(path.join(spec,'package.json'),JSON.stringify({name:'forge-adapter',version:'1.2.3',main:'./initialize.mjs',magpie:{agent:'./forge.agent.mjs'}}))
    for(const file of ['initialize.mjs','forge.agent.mjs'])fs.writeFileSync(path.join(spec,file),'throw Error("do not execute")')
    const other={spec:path.join(base,'magpie-model-compat')}
    const raw=JSON.stringify({plugins:[{spec,off:true},other],left})
    fs.writeFileSync(config,raw)
    await refresh()
    await agent.getByText('已停用',{exact:true}).waitFor()
    await compat.getByText('文件异常',{exact:true}).waitFor()
    assert.match(await compat.getByRole('alert').innerText(),/恢复插件文件/)
    assert.match(await agent.innerText(),/1\.2\.3/)
    assert((await agent.innerText()).includes(spec))
    assert(!(await panel.innerText()).includes(left.token))
    assert.equal(await selection.count(),0)
    assert.equal(fs.readFileSync(config,'utf8'),raw)
    await button(agent,'更新为内置版').click()
    await agent.getByText('已停用 · 当前内置版',{exact:true}).waitFor()
    assert.equal(await selection.count(),0)
    const updated=settings().plugins
    const migrated=updated.find(item=>item.spec!==other.spec)
    assert.equal(migrated.off,true)
    await checkAgent(migrated.spec)
    assert.deepEqual(updated.find(item=>item.spec===other.spec),other)

    const enabled=JSON.stringify({plugins:[{spec}],left})
    fs.writeFileSync(config,enabled)
    await button(dialog,'常规').click()
    await button(dialog,'Magpie').click()
    await agent.getByText('已启用',{exact:true}).waitFor()
    assert.equal(await compat.count(),0)
    await button(agent,'更新为内置版').waitFor()
    await selection.waitFor()
    assert.equal(fs.readFileSync(config,'utf8'),enabled)

    fs.rmSync(spec,{recursive:true})
    await refresh()
    await agent.getByText('文件异常',{exact:true}).waitFor()
    assert((await agent.innerText()).includes(spec))
    assert.equal(await selection.count(),0)
    assert.equal(fs.readFileSync(config,'utf8'),enabled)
    await button(agent,'修复 Forge Agent').click()
    await managed.waitFor()
    await selection.waitFor()
    assert.match(await agent.innerText(),/Agents[\s\S]*revar_forge[\s\S]*刷新/)
    assert.equal(await panel.getByRole('alert').count(),0)
    assert.equal(await agent.getByRole('button').count(),0)
    const repaired=settings()
    assert.deepEqual(repaired.left,left)
    assert.equal(repaired.plugins.length,1)
    await checkAgent(repaired.plugins[0].spec)
    await button(dialog,'常规').click()
    await button(dialog,'Magpie').click()
    await managed.waitFor()
    await selection.waitFor()
    assert.deepEqual(await page.evaluate(()=>window.forge.call('workers')),[])
    assert.deepEqual(errors,[])
    console.log('Magpie 私有配置、内置兼容说明、适配器安装、停用保留和旧路径修复通过，未启动对话')
  }finally{
    if(safe&&!page.isClosed())await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    try{await app?.close()}finally{await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:150})}
  }
}
if(process.versions.electron)hiddenHost()
else if(require.main===module)test().then(()=>process.exit(0),error=>{console.error(error);process.exit(1)})
