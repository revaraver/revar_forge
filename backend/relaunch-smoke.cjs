'use strict'
// Exercise Electron's native app.relaunch with no Playwright/debugger flags.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict')
const {spawn}=require('node:child_process')
const brandedExe=path.resolve(__dirname,'../win-runtime/revar_forge.exe')
const smokeFlag='--forge-relaunch-smoke'
async function launch(){
  const branded=process.argv.includes('--branded')
  if(branded){
    assert(fs.statSync(brandedExe).isFile(),brandedExe)
    const entry=fs.readFileSync(path.join(path.dirname(brandedExe),'resources/app/launch.cjs'),'utf8')
    for(const marker of [smokeFlag,'relaunch-smoke.cjs','FORGE_RELAUNCH_FIXTURE','HOME','USERPROFILE','FORGE_DATA','forge-relaunch-']){
      assert(entry.includes(marker),`Missing isolated launch guard: ${marker}`)
    }
  }
  const {profile}=require('./fuse-smoke.cjs')
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-relaunch-'))
  const dir=path.join(base,'data'),report=path.join(base,'done.json')
  profile(base,path.join(base,'project'),dir,1)
  fs.writeFileSync(path.join(dir,'desktop-options.json'),JSON.stringify({tray:false,acceleration:false}))
  const timer=AbortSignal.timeout(45000)
  const events=fs.promises.watch(base,{signal:timer})
  try{
    const env={...process.env,FORGE_RELAUNCH_FIXTURE:base}
    if(branded)delete env.FORGE_NODE
    const child=spawn(branded?brandedExe:require('electron'),branded?[smokeFlag]:[__filename],{stdio:'ignore',windowsHide:true,env})
    child.on('error',e=>console.error(e))
    for await(const event of events){
      if(event.filename==='failure.txt')throw Error(fs.readFileSync(path.join(base,event.filename),'utf8'))
      if(event.filename!=='done.json')continue
      const stages=JSON.parse(fs.readFileSync(report))
      assert.equal(stages.length,3)
      if(branded)assert.deepEqual(stages.map(s=>s.reloaded),[true,false,false])
      // Windows can reuse a PID immediately. Each daemon generates a fresh
      // named pipe UUID on startup, and each desktop logs its own start.
      const lifecycle=fs.readFileSync(path.join(dir,'desktop-lifecycle.log'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
      assert.deepEqual(lifecycle.filter(e=>e.event==='start').map(e=>e.pid),stages.map(s=>s.desktop))
      assert.deepEqual(lifecycle.filter(e=>e.event==='desktop-action').map(e=>e.action),['restart','restartAll','quitAll'])
      assert.equal(stages[0].broker,stages[1].broker)
      assert.equal(stages[0].pipe,stages[1].pipe)
      assert.notEqual(stages[1].pipe,stages[2].pipe)
      assert(!fs.existsSync(path.join(dir,'broker.json')))
      console.log(branded?'revar Forge EXE':'Electron', 'desktop restart retained the same pipe, full restart created a new pipe, quit OK',stages.map(({pipe,...stage})=>stage))
      break
    }
  }finally{
    process.chdir(original)
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:150})
  }
}
async function checkBrandedWindow(win,dir,reloaded){
  const log=path.join(dir,'desktop-lifecycle.log')
  const deadline=Date.now()+10000
  for(;;){
    const entries=fs.readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line))
    const ready=entries.slice(entries.findLastIndex(event=>event.event==='start')).some(event=>
      event.pid===process.pid&&event.window===win.id&&event.event==='window-ready'&&event.reloaded===reloaded)
    if(ready)break
    assert(Date.now()<deadline,`Missing window-ready reloaded=${reloaded}`)
    await new Promise(resolve=>setTimeout(resolve,50))
  }
  const title=await win.webContents.executeJavaScript(`(async()=>{
    const img=document.querySelector('.window-name img'),span=document.querySelector('.window-name span')
    await img.decode()
    if(!img.naturalWidth||!img.offsetWidth||!span.offsetWidth)throw Error('Missing title bar icon or text')
    return span.innerText
  })()`)
  assert.equal(title,'revar Forge')
  assert(!win.isVisible()&&win.webContents.isOffscreen())
}
function electron(){
  const base=process.env.FORGE_RELAUNCH_FIXTURE
  assert(base && path.basename(base).startsWith('forge-relaunch-') && process.env.FORGE_DATA===path.join(base,'data'))
  const {app}=require('electron'),stageFile=path.join(base,'stages.json')
  const stages=fs.existsSync(stageFile)?JSON.parse(fs.readFileSync(stageFile)):[]
  assert(stages.length<3)
  const branded=process.argv.includes(smokeFlag)
  app.once('browser-window-created',(_,win)=>win.webContents.once('did-finish-load',async()=>{
    const wc=win.webContents
    const dir=await wc.executeJavaScript(`window.forge.call('info').then(i=>i.dataDir)`)
    assert.equal(dir,process.env.FORGE_DATA)
    const {pid,pipe}=JSON.parse(fs.readFileSync(path.join(dir,'broker.json')))
    assert(pipe&&pipe.startsWith('\\\\.\\pipe\\forge-omp-'))
    const stage={desktop:process.pid,broker:pid,pipe}
    if(branded){
      assert.equal(path.relative(brandedExe,process.execPath),'',process.execPath)
      assert.equal(app.getVersion(),require('../package.json').version)
      assert.equal(app.getPath('userData'),path.join(dir,'desktop'))
      assert.equal(app.getPath('sessionData'),path.join(dir,'desktop'))
      assert(path.isAbsolute(process.env.FORGE_NODE))
      assert.equal(path.basename(process.env.FORGE_NODE).toLowerCase(),'node.exe')
      await checkBrandedWindow(win,dir,false)
      stage.reloaded=stages.length===0
      if(stage.reloaded)await wc.executeJavaScript(`localStorage.setItem('forge.smoke.layout','retained')`)
      if(stage.reloaded){
        const loaded=require('node:events').once(wc,'did-finish-load')
        await wc.executeJavaScript(`void window.forge.call('desktopAction',{action:'reload'})`)
        await loaded
        await checkBrandedWindow(win,dir,true)
        assert.equal(await wc.executeJavaScript(`window.forge.call('info').then(i=>i.dataDir)`),dir)
      }
      assert.equal(await wc.executeJavaScript(`localStorage.getItem('forge.smoke.layout')`),'retained')
    }
    stages.push(stage)
    fs.writeFileSync(stageFile,JSON.stringify(stages))
    const action=['restart','restartAll','quitAll'][stages.length-1]
    if(action==='quitAll')app.once('quit',()=>fs.renameSync(stageFile,path.join(base,'done.json')))
    await win.webContents.executeJavaScript(`window.forge.call('desktopAction',{action:'${action}'})`)
  }))
  require('./smoke-desktop.cjs')
}
if(process.versions.electron)electron()
else launch().catch(e=>{console.error(e);process.exitCode=1})
