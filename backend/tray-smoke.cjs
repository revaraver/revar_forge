'use strict'
// node backend/tray-smoke.cjs — run the actual tray callbacks in an empty, disposable desktop.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict')
const {spawn}=require('node:child_process'),{once}=require('node:events'),{setTimeout:delay}=require('node:timers/promises')
const term={id:'tray-smoke',key:'tray-terminal'}
async function launch(){
  const {profile}=require('./fuse-smoke.cjs')
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-tray-'))
  const data=path.join(base,'data'),broker=path.join(data,'broker.json')
  try{
    profile(base,path.join(base,'project'),data,1)
    process.env.FORGE_OMP=path.join(base,'no-omp.exe')
    fs.writeFileSync(path.join(data,'desktop-options.json'),JSON.stringify({tray:true,acceleration:false,bell:'off'}))
    const child=spawn(require('electron'),[__filename],{stdio:'inherit',windowsHide:true,env:{...process.env,FORGE_TRAY_FIXTURE:base}})
    const [code]=await once(child,'exit');assert.equal(code,0)
    const {daemon,terminal}=JSON.parse(fs.readFileSync(path.join(base,'quit.json'),'utf8'))
    assert(!fs.existsSync(broker),'tray exit left a broker descriptor')
    for(const pid of [terminal,daemon])assert.throws(()=>process.kill(pid,0),{code:'ESRCH'},`PID ${pid} still running`)
    console.log('Tray reload, scheduled restart, cancellation and windowless full quit OK.')
  }finally{
    process.chdir(original)
    if(fs.existsSync(broker)){
      assert.equal(require('./locations.cjs').dataDir,data)
      const disconnected=Promise.withResolvers()
      const call=require('./client.cjs')(event=>{if(event.type==='disconnect')disconnected.resolve()})
      await call('termClose',term).catch(console.error)
      await call('shutdown').catch(console.error)
      await Promise.race([disconnected.promise,delay(3000,undefined,{ref:false})])
    }
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:180})
  }
}
function electron(){
  const {Tray}=require('./smoke-host.cjs')
  const {app,BrowserWindow,dialog}=require('electron')
  const base=process.env.FORGE_TRAY_FIXTURE,data=process.env.FORGE_DATA
  assert(base&&path.basename(base).startsWith('forge-tray-')&&process.env.USERPROFILE===base)
  assert.equal(data,path.join(base,'data'));assert.equal(process.env.FORGE_OMP,path.join(base,'no-omp.exe'))
  const fail=error=>{console.error(error);app.exit(1)}
  setTimeout(()=>fail(Error('Tray smoke timed out')),35000).unref()
  app.relaunch=()=>fail(Error('Cancelled restart was executed'))
  let menu,expected,daemon,terminal
  const setMenu=Tray.prototype.setContextMenu
  Tray.prototype.setContextMenu=function(value){setMenu.call(this,value);menu=value}
  const item=label=>menu.items.find(i=>label==='取消等待'?i.label?.startsWith(label):i.label===label)
  const available=label=>{
    const entry=item(label)
    assert(entry?.enabled&&entry.visible,`Unavailable tray item: ${label}`)
    return entry
  }
  function click(label){
    const entry=available(label)
    entry.click(entry,BrowserWindow.getFocusedWindow(),{})
  }
  dialog.showErrorBox=(title,message)=>fail(Error(`${title} ${message}`))
  dialog.showMessageBox=async(...args)=>{
    try{
      const {buttons,message,defaultId,cancelId}=args.at(-1)
      assert.equal(defaultId,1);assert.equal(cancelId,0)
      assert(expected,`Unexpected dialog: ${message}`)
      const {verb,response}=expected;expected=null
      assert.deepEqual(buttons,['取消',`等待空闲后${verb}`,`立即中断并${verb}`])
      if(verb==='退出'){
        assert.equal(BrowserWindow.getAllWindows().length,0)
        app.once('quit',()=>fs.writeFileSync(path.join(base,'quit.json'),JSON.stringify({daemon,terminal})))
      }
      return {response,checkboxChecked:false}
    }catch(error){fail(error)}
  }
  async function run(win){
    const wc=win.webContents
    const call=(method,params={})=>wc.executeJavaScript(`window.forge.call(${JSON.stringify(method)},${JSON.stringify(params)})`)
    const until=async check=>{while(!await check())await delay(40)}
    const ready=reloaded=>fs.readFileSync(path.join(data,'desktop-lifecycle.log'),'utf8').trim().split('\n')
      .map(row=>JSON.parse(row)).some(e=>e.event==='window-ready'&&e.window===win.id&&e.reloaded===reloaded)
    assert.equal((await call('info')).dataDir,data)
    await until(()=>menu&&ready(false))
    assert.deepEqual(await call('workers'),[]);assert.equal(await call('liveTerminals'),0)
    for(const label of ['重新加载窗口','重启桌面端，保留后台任务','退出桌面端，保留后台任务','完整重启','全部退出'])available(label)
    const broker=()=>JSON.parse(fs.readFileSync(path.join(data,'broker.json'),'utf8')).pid
    daemon=broker()
    const origin=await wc.executeJavaScript('performance.timeOrigin'),loaded=once(wc,'did-finish-load')
    click('重新加载窗口');await loaded;await until(()=>ready(true))
    assert.notEqual(await wc.executeJavaScript('performance.timeOrigin'),origin);assert.equal(broker(),daemon)
    await call('termOpen',{...term,cwd:path.join(base,'project')})
    const terminals=await call('terminals');assert.equal(terminals.length,1)
    terminal=terminals[0].pid;assert(terminal>0)
    expected={verb:'重启',response:1};click('完整重启')
    await until(()=>item('取消等待')?.enabled)
    const plan=await call('desktopPlan')
    assert.equal(plan.action,'restartAll');assert.equal(plan.stage,'waiting');assert.equal(expected,null)
    click('取消等待');await until(()=>!item('取消等待'))
    assert.equal(await call('desktopPlan'),null);assert.equal(broker(),daemon)
    assert.equal((await call('terminals'))[0].pid,terminal)
    const closed=once(app,'window-all-closed');win.close();await closed
    assert.equal(BrowserWindow.getAllWindows().length,0)
    expected={verb:'退出',response:2};click('全部退出')
  }
  app.once('browser-window-created',(_,win)=>win.webContents.once('did-finish-load',()=>run(win).catch(fail)))
  require('./smoke-desktop.cjs')
}
if(process.versions.electron)electron()
else launch().catch(error=>{console.error(error);process.exitCode=1})
