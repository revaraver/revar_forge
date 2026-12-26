'use strict'
// node backend/permission-ui-smoke.cjs — hidden source desktop with a private broker.
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')

async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-permission-ui-'))
  let app,page,safe=false
  try{
    const env=require('./standalone-ui-smoke.cjs').standaloneEnv(base)
    Object.assign(env,{FORGE_NODE:process.execPath,FORGE_OMP:path.join(base,'no-omp.exe'),
      FLOW_MCP_PORT:'0',FORGE_COMFY_PORT:'0',FORGE_DIRECTOR_PORT:'0'})
    app=await require('./smoke-launch.cjs')({env})
    page=await app.firstWindow({timeout:15000})
    page.setDefaultTimeout(10000)
    const call=method=>page.evaluate(m=>window.forge.call(m),method)
    assert.equal((await call('info')).dataDir,env.FORGE_DATA)
    safe=true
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
    await page.locator('.on-footer').getByRole('button',{name:'设置',exact:true}).click()
    const panel=page.getByRole('dialog',{name:'工作台设置'})
    const select=panel.getByRole('combobox',{name:'启动权限'})
    const restart=panel.getByRole('button',{name:'完整重启',exact:true})
    assert.equal(await select.inputValue(),'ordinary')
    assert.equal((await call('desktopOptions')).administrator,false)
    async function checkActual(){
      for(const [name,status] of [['桌面端权限',actual.desktop],['后台权限',actual.broker]]){
        assert.equal(typeof status.elevated,'boolean')
        const row=panel.locator('.pf-row').filter({hasText:name})
        await row.getByText(`PID ${status.pid}`,{exact:true}).waitFor()
        await row.locator('.pf-permission').filter({hasText:status.elevated?'管理员权限':'普通权限'}).waitFor()
      }
    }
    await checkActual()
    async function choose(administrator){
      const value=administrator?'administrator':'ordinary'
      await select.selectOption(value)
      await panel.locator(`select:enabled option[value="${value}"]:checked`).waitFor({state:'attached'})
      assert.equal((await call('desktopOptions')).administrator,administrator)
      assert.equal(JSON.parse(fs.readFileSync(path.join(env.FORGE_DATA,'desktop-options.json'),'utf8')).administrator,administrator)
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
test().catch(error=>{console.error(error);process.exitCode=1})
