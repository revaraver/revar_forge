'use strict'
const fs=require('node:fs'), path=require('node:path'), os=require('node:os'), assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto'), launch=require('./smoke-launch.cjs'), {profile}=require('./fuse-smoke.cjs')
const {soundEvents}=require('./notification-sounds.mjs')
async function run(){
  const original=process.cwd(), base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-sounds-'))
  const dataDir=path.join(base,'data'), cwd=path.join(base,'project')
  let app,page,safe=false
  try{
    profile(base,cwd,dataDir,1)
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    app=await launch();page=await app.firstWindow();page.setDefaultTimeout(7000)
    const call=(key,p)=>page.evaluate(([key,p])=>window.forge.call(key,p),[key,p])
    assert.equal((await call('info')).dataDir,dataDir);safe=true
    assert(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(w=>w.webContents.isAudioMuted()&&!w.isVisible())))
    await page.locator('.on-footer button[title="设置"]').click()
    await page.getByRole('button',{name:'交互与快捷键'}).click()
    const sounds=await page.evaluateHandle(()=>{
      const heard=[];window.forge.on(e=>{if(e.type==='completionTone')heard.push([e.sound.tone,e.sound.volume])});return heard
    })
    const label=soundEvents.report
    for(const name of Object.values(soundEvents))assert.equal(await page.getByRole('switch',{name,exact:true}).getAttribute('aria-checked'),'false')
    await page.getByRole('switch',{name:label}).click()
    await page.getByLabel(label+'音色').selectOption('fall')
    const slider=page.getByLabel(label+'音量');await slider.press('Home');await slider.press('ArrowRight')
    await page.waitForFunction(async()=> (await window.forge.call('desktopOptions')).sounds?.report.volume===1)
    await page.getByRole('button',{name:'试听'+label}).click()
    await page.waitForFunction(s=>s.length===1,sounds)
    assert.deepEqual(await sounds.jsonValue(),[['fall',1]])
    await page.getByRole('switch',{name:soundEvents.approval}).click()
    await page.getByLabel(soundEvents.approval+'音色').selectOption('rise')
    await page.getByTitle('关闭设置').click()
    const id=randomUUID(),root=randomUUID()
    const send=event=>page.evaluate(event=>new Promise(resolve=>{
      const off=window.forge.on(e=>{if(e.id===event.id&&e.type===event.type){off();requestAnimationFrame(()=>resolve())}});window.forge.emit(event)
    }),{...event,id,fuseRootSid:root})
    const worker=(busy,pending=[])=>send({type:'worker',sid:id,cwd,title:'Captain',busy,pending})
    const rpc=frame=>send({type:'rpc',frame})
    await worker(true);await rpc({type:'agent_start'});await worker(true,['question']);await worker(true,['question']);await worker(true)
    await rpc({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Delivered'}]}})
    await rpc({type:'session_settled'});assert.deepEqual(await sounds.jsonValue(),[['fall',1],['rise',40]])
    await worker(false);await worker(false)
    assert.deepEqual(await sounds.jsonValue(),[['fall',1],['rise',40],['fall',1]])
    await worker(true);await rpc({type:'agent_start'})
    const quiet=event=>send({...event,fuseQuiet:true,fuseManaged:true})
    await quiet({type:'rpc',frame:{type:'forge_fuse_stop'}})
    await quiet({type:'jobs',changed:[{jobId:'Child',status:'failed'}]})
    await quiet({type:'rpc',frame:{type:'message_end',message:{role:'assistant',stopReason:'stop'}}})
    await quiet({type:'rpc',frame:{type:'session_settled'}})
    await quiet({type:'worker',sid:id,cwd,busy:false,pending:[]})
    assert.deepEqual(await sounds.jsonValue(),[['fall',1],['rise',40],['fall',1]])
    assert.equal(await page.locator('.tc-next,.on-session .os-unread').count(),0)
    await send({type:'worker',closed:true});await page.reload()
    const saved=(await call('desktopOptions')).sounds
    assert.deepEqual(saved.report,{enabled:true,tone:'fall',volume:1});assert(!saved.reply.enabled && !saved.request.enabled)
    assert.equal((await call('desktopOptions')).acceleration,false)
    console.log('Muted sound settings, preview, volumes, independent events, deduplication and captain unread OK')
  }finally{
    if(safe&&!page.isClosed())await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    if(app)await app.close().catch(()=>{})
    process.chdir(original);await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:150})
  }
}
run().then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})
