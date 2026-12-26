'use strict'
// node backend/process-permissions-ui-smoke.cjs — source desktop, dist-v2 and a private daemon.
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')

async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-permissions-'))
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
    const {pid}=JSON.parse(fs.readFileSync(path.join(env.FORGE_DATA,'broker.json'),'utf8'))
    await page.locator('.on-footer').getByRole('button',{name:'设置',exact:true}).click()
    const panel=page.getByRole('dialog',{name:'工作台设置'})
    await panel.getByRole('button',{name:'运行状态',exact:true}).click()
    const {desktop,broker}=await call('processPermissions')
    assert.equal(desktop.pid,await app.evaluate(()=>process.pid))
    assert.equal(broker.pid,pid)
    assert.notEqual(desktop.pid,broker.pid)
    for(const [name,status] of [['桌面端权限',desktop],['后台权限',broker]]){
      assert.equal(typeof status.elevated,'boolean',`${name}查询失败`)
      const row=panel.locator('.pf-row').filter({hasText:name})
      await row.getByText(`PID ${status.pid}`,{exact:true}).waitFor()
      await row.getByText(status.elevated?'管理员权限':'普通权限',{exact:true}).waitFor()
      console.log(await row.innerText())
    }
    assert.deepEqual(await call('workers'),[])
  }finally{
    if(safe&&!page.isClosed())await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    if(app)await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:150})
  }
}
test().catch(error=>{console.error(error);process.exitCode=1})
