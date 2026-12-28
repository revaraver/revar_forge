'use strict'
const path=require('node:path'),fs=require('node:fs'),os=require('node:os')
const assert=require('node:assert/strict')
const hash='d'.repeat(64)
const reason='上次切换未完成，已跳过相同的更新文件。'
if(process.versions.electron){
  const host=require('./smoke-host.cjs')
  const root=path.join(process.env.HOME,'shell')
  const {pending}=require('../tools/engine/sync-shell.cjs')
  const run=require('node:vm').compileFunction(`return (${pending.toString()})(hash)`,['require','__dirname','hash'])
  const privateRoot=process.env.FORGE_PRIVATE_ROOT
  process.env.FORGE_PRIVATE_ROOT=path.join(root,'../revar_forge-data')
  try{assert.equal(run(name=>name==='electron'?{app:{isPackaged:true}}:require(name),path.join(root,'resources/app'),hash),false)}
  finally{process.env.FORGE_PRIVATE_ROOT=privateRoot}
  host.start(process.env.FORGE_UPDATE_SMOKE_ROOT?{release:true,releaseRoot:process.env.FORGE_UPDATE_SMOKE_ROOT}:{standalone:true})
}else test().catch(error=>{console.error(error);process.exitCode=1})

async function test(){
  const {privateProfile,openDaemon}=require('./empty-chat-smoke.cjs'),launch=require('./smoke-launch.cjs')
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-shell-ui-'))
  const data=path.join(base,'data'),root=path.join(base,'shell'),exe=path.join(root,'revar_forge.exe')
  let daemon,app
  try{
    Object.assign(process.env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base})
    privateProfile(base,path.join(base,'project'),data,1)
    fs.mkdirSync(root)
    fs.writeFileSync(path.join(data,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off',motion:'reduce'}))
    daemon=await openDaemon(data,()=>{})
    for(const mode of ['normal','fallback','restart','ready']){
      if(mode==='fallback')fs.writeFileSync(exe+'.attempt-'+hash,reason)
      if(mode==='ready')fs.writeFileSync(exe+'.previous-'+hash,'old')
      app=await launch({entry:__filename})
      const page=await app.firstWindow(),banner=page.locator('.shell-fallback')
      page.setDefaultTimeout(10000)
      await page.locator('.window-bar').waitFor()
      await page.waitForFunction(()=>document.querySelector('.layout')&&document.querySelector('.center .busy-dots')===null)
      if(mode==='fallback'||mode==='restart'){
        await banner.waitFor()
        const text=await banner.innerText()
        assert.ok(text.includes(reason)&&text.includes('当前为兜底启动')&&text.includes(path.join(root,'startup-error.log')))
        const bounds=await banner.boundingBox(),layout=await page.locator('.layout').boundingBox()
        assert.ok(bounds.height>0&&bounds.y+bounds.height<=layout.y+1)
        await banner.getByText('知道了').click()
        await banner.waitFor({state:'detached'})
      }else{
        if(mode==='ready')assert.ok(fs.existsSync(exe+'.previous-'+hash+'.ready'))
        assert.equal(await banner.count(),0)
      }
      await app.close();app=null
      console.log(mode,'OK')
    }
  }finally{
    try{await app?.close()}finally{try{await daemon?.close()}finally{process.chdir(original);await fs.promises.rm(base,{recursive:true,force:true,maxRetries:15})}}
  }
}
