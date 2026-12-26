'use strict'
// node backend/permission-ui-smoke.cjs [--installed] — optional FORGE_PERMISSION_SCREENSHOT.
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {fileURLToPath}=require('node:url')
const installedRoot=path.resolve(__dirname,'../revar_forge')

function hiddenHost(){
  const host=require('./smoke-host.cjs'),{app}=require('electron')
  const {HOME,FORGE_DATA,FORGE_PRIVATE_ROOT,LOCALAPPDATA,FORGE_SMOKE_RELEASE}=process.env
  assert(path.isAbsolute(HOME)&&path.basename(HOME).startsWith('forge-permission-ui-'))
  assert.equal(FORGE_PRIVATE_ROOT,HOME)
  assert.equal(LOCALAPPDATA,path.join(HOME,'local'))
  process.chdir(HOME)
  const desktop=path.join(FORGE_DATA,'desktop')
  fs.mkdirSync(desktop,{recursive:true})
  app.setPath('home',HOME);app.setPath('userData',desktop);app.setPath('sessionData',desktop)
  app.relaunch=()=>assert.fail('权限测试不能重新启动桌面端')
  const release=FORGE_SMOKE_RELEASE==='1'
  if(release){
    // Welcome and General inspect command registration. Keep both off the user's registry.
    const commands=require.resolve(path.join(installedRoot,'backend/command-registration.cjs')),registration=require(commands)
    require.cache[commands].exports=options=>{
      assert.equal(options.action,'status')
      return registration(options,{env:{LOCALAPPDATA,USERPROFILE:HOME},read:async()=>({user:{kind:null,value:null},machine:'',apps:[]})})
    }
  }
  host.start({release,releaseRoot:installedRoot})
}

async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-permission-ui-'))
  let app,page,safe=false
  try{
    const env=require('./standalone-ui-smoke.cjs').standaloneEnv(base)
    const installed=process.argv.includes('--installed')
    if(installed)env.FORGE_SMOKE_RELEASE='1'
    else Object.assign(env,{FORGE_NODE:process.execPath,FORGE_OMP:path.join(base,'no-omp.exe')})
    Object.assign(env,{FORGE_LEGACY_OMP_AGENT:path.join(base,'.omp','agent'),
      FLOW_MCP_PORT:'0',FORGE_COMFY_PORT:'0',FORGE_DIRECTOR_PORT:'0'})
    app=await require('./smoke-launch.cjs')({entry:__filename,env})
    page=await app.firstWindow({timeout:15000})
    page.setDefaultTimeout(10000)
    const call=method=>page.evaluate(m=>window.forge.call(m),method)
    const info=await call('info')
    assert.equal(info.dataDir,env.FORGE_DATA)
    safe=true
    assert.equal(info.home,base)
    assert.equal(info.standalone,installed)
    if(installed){
      assert.equal(info.privateAgent,path.join(base,'home','.omp','agent'))
      assert.equal(fileURLToPath(page.url()),path.join(installedRoot,'dist-v2','index.html'))
    }
    // Exercise the desktop plan through confirmation, always cancelling before shutdown.
    await app.evaluate(({dialog})=>{
      globalThis.permissionPrompts=[]
      dialog.showMessageBox=async(...args)=>{
        const {buttons}=args.at(-1)
        globalThis.permissionPrompts.push(buttons)
        return {response:0}
      }
    })
    const prompts=()=>app.evaluate(()=>globalThis.permissionPrompts)
    const actual=await call('processPermissions')
    assert.equal(actual.desktop.pid,await app.evaluate(()=>process.pid))
    assert.equal(actual.broker.pid,JSON.parse(fs.readFileSync(path.join(env.FORGE_DATA,'broker.json'),'utf8')).pid)
    const optionsFile=path.join(env.FORGE_DATA,'desktop-options.json')
    const savedOptions=()=>fs.existsSync(optionsFile)?fs.readFileSync(optionsFile,'utf8'):null
    const initialOptions=savedOptions()
    assert.equal((await call('desktopOptions')).administrator,false)
    await page.locator('.on-footer').getByRole('button',{name:'设置',exact:true}).click()
    const panel=page.getByRole('dialog',{name:'工作台设置'})
    const select=panel.getByRole('combobox',{name:'启动权限'})
    const restart=panel.getByRole('button',{name:'完整重启',exact:true})
    await select.waitFor()
    async function checkActual(){
      for(const [name,status] of [['桌面端权限',actual.desktop],['后台权限',actual.broker]]){
        assert.equal(typeof status.elevated,'boolean')
        const row=panel.locator('.pf-row').filter({hasText:name})
        await row.getByText(`PID ${status.pid}`,{exact:true}).waitFor()
        await row.locator('.pf-permission').filter({hasText:status.elevated?'管理员权限':'普通权限'}).waitFor()
      }
    }
    await checkActual()
    if(process.env.FORGE_PERMISSION_SCREENSHOT){
      await panel.getByRole('heading',{name:'运行权限',exact:true}).evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}))
      await panel.screenshot({path:process.env.FORGE_PERMISSION_SCREENSHOT,animations:'disabled'})
    }
    if(actual.desktop.uacDisabled===true){
      assert(await select.isDisabled())
      assert.equal(await select.inputValue(),'system')
      assert.equal(await select.locator('option:checked').textContent(),'跟随系统')
      await panel.getByText('用户账户控制（UAC）已关闭').first().waitFor()
      assert.equal(await restart.count(),0)
      assert.equal((await call('desktopOptions')).administrator,false)
      assert.equal(savedOptions(),initialOptions)
      assert.deepEqual(await prompts(),[])
      assert.equal(await call('desktopPlan'),null)
      assert.deepEqual(await call('processPermissions'),actual)
      console.log('UAC 已关闭，启动权限不可切换，未显示完整重启，偏好与实际进程权限保持不变')
      return
    }
    assert.equal(await select.inputValue(),'ordinary')
    async function choose(administrator){
      const value=administrator?'administrator':'ordinary'
      await select.selectOption(value)
      await panel.locator(`select:enabled option[value="${value}"]:checked`).waitFor({state:'attached'})
      assert.equal((await call('desktopOptions')).administrator,administrator)
      assert.equal(JSON.parse(savedOptions()).administrator,administrator)
      await checkActual()
    }
    await choose(true)
    assert.deepEqual(await prompts(),[])
    await restart.click()
    await panel.locator('button:enabled').filter({hasText:'完整重启'}).waitFor()
    assert.deepEqual(await prompts(),[['取消','完整重启']])
    assert.equal(await call('desktopPlan'),null)
    assert.equal(await select.inputValue(),'administrator')
    await choose(false)
    assert.deepEqual(await prompts(),[['取消','完整重启']])
    assert.deepEqual(await call('processPermissions'),actual)
    console.log('启动权限保存、实际进程权限与取消完整重启通过')
  }finally{
    if(safe&&!page.isClosed())await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    if(app)await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:150})
  }
}
if(process.versions.electron)hiddenHost()
else test().catch(error=>{console.error(error);process.exitCode=1})
