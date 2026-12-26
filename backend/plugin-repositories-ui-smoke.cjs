'use strict'
// node backend/plugin-repositories-ui-smoke.cjs — release desktop, temporary profile and local repositories only.
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {fileURLToPath}=require('node:url')
const prefix='forge-repositories-ui-',root=path.resolve(__dirname,'../.forge-runtime-release/revar_forge')

function hiddenHost(){
  const host=require('./smoke-host.cjs'),{app,session}=require('electron')
  const {HOME,FORGE_PRIVATE_ROOT,FORGE_DATA}=process.env
  assert(path.isAbsolute(HOME)&&path.basename(HOME).startsWith(prefix))
  assert.equal(FORGE_PRIVATE_ROOT,HOME);assert.equal(FORGE_DATA,path.join(HOME,'data'))
  process.chdir(HOME)
  const desktop=path.join(FORGE_DATA,'desktop')
  fs.mkdirSync(desktop,{recursive:true})
  app.setPath('home',HOME);app.setPath('userData',desktop);app.setPath('sessionData',desktop)
  app.commandLine.appendSwitch('disable-background-networking')
  app.commandLine.appendSwitch('disable-component-update')
  app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')
  app.once('ready',()=>{
    session.defaultSession.webRequest.onBeforeRequest(({url},reply)=>{
      const target=new URL(url)
      const file=target.protocol==='file:'&&!target.host&&path.relative(path.join(root,'dist-v2'),fileURLToPath(target))
      const local=file&&!path.isAbsolute(file)&&!file.startsWith('..')
      reply({cancel:!local&&!['about:','data:','blob:'].includes(target.protocol)})
    })
  })
  host.start({release:true})
}

async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),prefix))
  let app,page,safe=false
  try{
    const env=require('./standalone-ui-smoke.cjs').standaloneEnv(base)
    Object.assign(env,{FORGE_LEGACY_OMP_AGENT:path.join(base,'.omp','agent'),FLOW_MCP_PORT:'0',FORGE_COMFY_PORT:'0',FORGE_DIRECTOR_PORT:'0'})
    const data=env.FORGE_DATA,repo=path.join(data,'本机 仓库'),name='repository-sample'
    const source=path.join(repo,'plugins',name),target=path.join(data,'plugins',name)
    const manifest=path.join(source,'plugin.json')
    fs.mkdirSync(source,{recursive:true})
    // A configured GitHub source without a local cache must still be removable offline.
    const github='https://github.com/example/offline-plugins'
    fs.writeFileSync(path.join(data,'plugin-repositories.json'),JSON.stringify({repositories:[github]}))
    const save=version=>fs.writeFileSync(manifest,JSON.stringify({name,displayName:'离线示例',version}))
    save('1.0.0')
    app=await require('./smoke-launch.cjs')({entry:__filename,env})
    page=await app.firstWindow({timeout:15000});page.setDefaultTimeout(12000)
    const errors=[];page.on('pageerror',error=>errors.push(error.message))
    const call=(method,params)=>page.evaluate(([method,params])=>window.forge.call(method,params),[method,params])
    const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
    const selection=async()=>(await call('scopeGet',{})).global.plugins?.[name]
    await page.locator('.forge-plugin-manage').waitFor()
    assert.equal(fileURLToPath(page.url()),path.join(root,'dist-v2/index.html'))
    const info=await call('info')
    assert.equal(info.standalone,true);assert.equal(info.home,base);assert.equal(info.dataDir,data);safe=true
    await app.evaluate(({dialog},repo)=>{
      dialog.showOpenDialog=async(_,options)=>{
        if(options.properties.join()!=='openDirectory')throw Error('需要选择本机仓库目录')
        return {canceled:false,filePaths:[repo]}
      }
    },repo)
    await page.locator('.forge-plugin-manage').click()
    const manager=page.getByRole('region',{name:'插件管理',exact:true})
    const panel=manager.getByRole('region',{name:'插件仓库',exact:true})
    const open=()=>button(manager,'插件仓库').click()
    const row=panel.getByRole('article').filter({hasText:'离线示例'})
    const pending=manager.locator('.op-import')
    await open()
    const remote=panel.getByRole('article').filter({hasText:github})
    await remote.getByRole('alert').waitFor()
    await button(remote,'移除').click()
    await panel.getByText(/尚未添加插件仓库/).waitFor()
    await button(panel,'添加本机目录').click()
    await row.getByText(/v1\.0\.0/).waitFor()
    save('1.1.0')
    await button(row,'刷新').click()
    await row.getByText(/v1\.1\.0/).waitFor()
    await button(row,'导入').click()
    await pending.getByText(source,{exact:true}).waitFor()
    await button(pending,'取消').click()
    assert.equal(await selection(),undefined)
    assert(!fs.existsSync(target))

    await open()
    await button(row,'导入').click()
    await button(pending,'引用原目录').click()
    await manager.locator('.op-details').getByText(source,{exact:true}).waitFor()
    assert.deepEqual(await selection(),{path:source,ai:false,panel:false})
    assert(!fs.existsSync(target))
    await open()
    await button(row,'导入').click()
    await button(pending,'安装独立副本').click()
    await manager.locator('.op-details').getByText(target,{exact:true}).waitFor()
    assert.deepEqual(await selection(),{path:target,ai:false,panel:false})
    await open()
    await button(row,'移除').click()
    await panel.getByText(/尚未添加插件仓库/).waitFor()
    assert.deepEqual((await call('pluginRepositories',{action:'list'})).repositories,[])
    assert.equal(fs.readFileSync(path.join(target,'plugin.json'),'utf8'),fs.readFileSync(manifest,'utf8'))
    assert.deepEqual(await selection(),{path:target,ai:false,panel:false})

    const address=panel.getByRole('textbox',{name:'仓库地址或路径'})
    await address.fill(path.relative(data,repo))
    await button(panel,'添加仓库').click()
    await row.getByText(/v1\.1\.0/).waitFor()
    await button(row,'导入').click()
    await pending.getByText(/已有同名副本/).waitFor()
    assert(await button(pending,'安装独立副本').isDisabled())
    await button(pending,'取消').click()
    assert.deepEqual(await call('workers'),[])
    assert.deepEqual(errors,[])
    console.log('Release plugin repositories: offline GitHub record, local picker, refresh, cancel, reference, install without grants, removal and relative path passed.')
  }finally{
    if(safe&&!page.isClosed())await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    if(app)await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:150})
  }
}
if(process.versions.electron)hiddenHost()
else test().then(()=>process.exit(0),error=>{console.error(error.stack);process.exit(1)})
