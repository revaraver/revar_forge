'use strict'
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http')
const assert=require('node:assert/strict'),{once}=require('node:events')
async function test(){
  const packages=['director-hub-agent','google-flow-agent','local-comfyui']
  for(const id of packages)if(!fs.existsSync(path.resolve(__dirname,'../plugins',id)))return console.log(`Skipped MCP Studio integration: optional ${id} is not installed`)
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-services-')),data=path.join(base,'data'),work=path.join(base,'work')
  const env={...process.env}
  for(const k of Object.keys(env))if(/TOKEN|API_KEY|^(FORGE_|FLOW_|PI_|OMP_|ORBIT_|NODE_|ELECTRON_)|_PROXY$/i.test(k))delete env[k]
  Object.assign(env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,FORGE_DATA:data,FORGE_PRIVATE_ROOT:base})
  const listeners=[]
  let app,page,safe=false
  try{
    for(const key of ['FORGE_COMFY_PORT','FLOW_MCP_PORT','FORGE_DIRECTOR_PORT']){
      const server=http.createServer((req,res)=>res.end(JSON.stringify({name:'unrelated'})))
      listeners.push(server);server.listen(0,'127.0.0.1');await once(server,'listening');env[key]=String(server.address().port)
    }
    for(const server of listeners.slice(1))await new Promise(resolve=>server.close(resolve))
    app=await require('./smoke-launch.cjs')({entry:__filename,env})
    page=await app.firstWindow();page.setDefaultTimeout(14000)
    const errors=[];page.on('pageerror',e=>errors.push(e.message))
    assert.equal((await page.evaluate(()=>window.forge.call('info'))).dataDir,data);safe=true
    await app.evaluate(({dialog})=>{dialog.showMessageBox=async(_,opts)=>{if(!/网页服务/.test(opts.message))throw Error('unexpected dialog');return {response:1}}})
    const call=(method,params)=>page.evaluate(([method,params])=>window.forge.call(method,params),[method,params])
    fs.mkdirSync(work)
    const plugins={}
    for(const id of packages){
      const source=path.resolve(__dirname,'../plugins',id)
      const dir=path.join(data,'plugins',id)
      fs.cpSync(source,dir,{recursive:true,filter:file=>!file.endsWith('.local')})
      plugins[id]={path:dir,ai:true}
    }
    await call('scopeUpdate',{scope:'global',patch:{pluginDirs:{work},plugins}})
    const {projectId}=await call('projectEdit',{action:'create',name:'离线界面',cwd:work})
    const {id}=await call('createEmptyConversation',{cwd:work,projectId})
    await page.evaluate(id=>localStorage.setItem('forge.last',JSON.stringify(id)),id)
    await page.reload()
    const open=async()=>{
      await page.locator('.on-footer [title="设置"]').click()
      await page.getByRole('button',{name:'MCP 与服务',exact:true}).click()
    }
    await open()
    const row=name=>page.locator('.pf-services article').filter({hasText:name})
    const director=row('Director Hub'),flow=row('Google Flow Studio'),other=row('Local ComfyUI')
    const button=(row,name)=>row.getByRole('button',{name,exact:true})
    await other.getByText('未确认服务身份').waitFor()
    assert.equal(await button(other,'启动').count(),0)
    await assert.rejects(call('mcpService',{plugin:'local-comfyui',action:'stop'}),/不由 Forge/)
    await button(director,'启动').click()
    await button(director,'在 Forge 打开').waitFor()
    assert.equal(await director.locator('code').innerText(),`http://127.0.0.1:${env.FORGE_DIRECTOR_PORT}`)
    const snapshot=()=>call('mcpOverview',{id,cwd:work})
    const old=(await snapshot()).sites['director-hub-agent'].owner
    assert.ok(old)
    const changeWork=work=>call("scopeUpdate",{scope:"global",patch:{pluginDirs:{work}}})
    await changeWork(base)
    assert.equal((await snapshot()).sites["director-hub-agent"].mismatch,true)
    await assert.rejects(call("mcpService",{id,cwd:work,plugin:"director-hub-agent",owner:old,action:"restart"}),/工作目录或入口已变化/)
    await changeWork(work)
    await button(director,'重启').click()
    await require("./empty-chat-smoke.cjs").until("restart",async()=>{const s=(await snapshot()).sites["director-hub-agent"];return s.state==="ready"&&s.owner&&s.owner!==old&&!s.starting},12000)
    await assert.rejects(call('mcpService',{plugin:'director-hub-agent',action:'stop',owner:old}),/同一实例/)
    await button(director,'在 Forge 打开').click()
    await page.locator(`webview[src^="http://127.0.0.1:${env.FORGE_DIRECTOR_PORT}"]`).waitFor({state:'attached'})
    await open();await button(director,'停止').click();await button(director,'启动').waitFor()
    await button(flow,'启动').click();await button(flow,'浏览器打开').waitFor()
    await button(flow,'停止').click();await button(flow,'启动').waitFor()
    assert.deepEqual(await call('workers'),[])
    assert.deepEqual(errors,[])
    console.log('Isolated installed desktop: Flow, Director, Forge webview, restart, stale owner and unrelated service passed. No conversation started.')
  }catch(e){console.error(String(e.stack).slice(0,550));throw e
  }finally{
    if(safe&&!page.isClosed())await Promise.race([page.evaluate(()=>window.forge.call("shutdown")).catch(()=>{}),new Promise(r=>setTimeout(r,6000))])
    if(app)await Promise.race([app.close().catch(()=>{}),new Promise(r=>setTimeout(r,2500))])
    for(const server of listeners)server.close()
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:2,retryDelay:60})
  }
}
if(process.versions.electron)require('./smoke-host.cjs').start({standalone:true})
else test().then(()=>process.exit(0),e=>{console.error(String(e.stack).slice(0,850));process.exit(1)})
