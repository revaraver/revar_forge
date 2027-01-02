'use strict'
// node backend/window-health-smoke.cjs [--installed] [--crash | --hang | --empty]
// One hidden Electron, one private broker. Exercise the two recovery attempts in
// the same window's budget. By default the second fault is a React render error.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const {once} = require('node:events'), {spawn} = require('node:child_process')
const {fileURLToPath} = require('node:url')
const {setTimeout:delay} = require('node:timers/promises')
const prefix = 'forge-window-health-'
const timing = {interval:200,timeout:1200,settle:600,confirm:350,load:6000,stable:1600}
const source = path.resolve(__dirname,'..')

function isolate(pipe) {
  const {HOME,USERPROFILE,FORGE_PRIVATE_ROOT,FORGE_DATA,FORGE_UPDATE_SMOKE_ROOT} = process.env
  assert(path.isAbsolute(HOME) && path.basename(HOME).startsWith(prefix))
  assert.equal(HOME,USERPROFILE)
  assert.equal(HOME,FORGE_PRIVATE_ROOT)
  assert.equal(FORGE_DATA,path.join(HOME,'data'))
  process.chdir(HOME)
  // No outbound connections from the broker. The desktop can only dial this run's broker.
  const {Socket} = require('node:net'), connect = Socket.prototype.connect
  Socket.prototype.connect = function(...args) {
    const target = Array.isArray(args[0]) ? args[0][0] : args[0]
    assert(pipe && (typeof target==='string' ? target : target.path)===pipe,'Unexpected socket connection')
    return connect.apply(this,args)
  }
  return FORGE_UPDATE_SMOKE_ROOT || source
}

async function launch() {
  const {standaloneEnv} = require('./standalone-ui-smoke.cjs')
  const {until} = require('./empty-chat-smoke.cjs')
  const installed = process.argv.includes('--installed')
  const faults = ['--crash','--hang','--empty'].filter(flag=>process.argv.includes(flag))
  assert(faults.length<=1,'Choose one second fault per run')
  const root = installed ? path.resolve(process.env.FORGE_APP_DIR || path.join(source,'revar_forge')) : source
  const node = installed ? path.join(root,'runtime/node/node.exe') : process.execPath
  const backend = path.join(root,'backend')
  for (const file of ['desktop.cjs','backend/window-health.cjs','dist-v2/index.html']) fs.accessSync(path.join(root,file))
  delete process.env.ELECTRON_OVERRIDE_DIST_PATH
  const electron = require('electron')
  const home = fs.mkdtempSync(path.join(os.tmpdir(),prefix))
  let broker
  try {
    const env = standaloneEnv(home)
    Object.assign(env,{FORGE_NODE:node,FORGE_LEGACY_OMP_AGENT:path.join(home,'.omp/agent'),
      FLOW_MCP_PORT:'0',FORGE_COMFY_PORT:'0',FORGE_DIRECTOR_PORT:'0'})
    if (installed) env.FORGE_UPDATE_SMOKE_ROOT = root
    env.FORGE_SMOKE_FAULT = faults[0]?.slice(2) || 'react'
    const data = env.FORGE_DATA, desktop = path.join(data,'desktop')
    fs.mkdirSync(desktop,{recursive:true})
    fs.writeFileSync(path.join(data,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    const descriptor = path.join(data,'broker.json')
    const options = {cwd:home,env,windowsHide:true,stdio:['ignore','inherit','inherit']}
    broker = spawn(node,[__filename,'--broker'],options)
    let failure
    broker.once('error',error=>{failure=error})
    await until('isolated broker',()=>{
      if (failure) throw failure
      assert.equal(broker.exitCode,null,'Private broker exited during startup')
      return fs.existsSync(descriptor)
    },12000)
    const service = JSON.parse(fs.readFileSync(descriptor,'utf8'))
    assert.equal(service.pid,broker.pid)
    assert.equal(path.relative(backend,service.root),'')
    assert(service.pipe.startsWith('\\\\.\\pipe\\forge-omp-'))
    env.FORGE_SMOKE_PIPE = service.pipe
    const child = spawn(electron,[`--user-data-dir=${desktop}`,__filename],{...options,timeout:50000})
    const [code] = await once(child,'exit')
    assert.equal(code,0,'Hidden desktop failed')
    await until('private broker shutdown',()=>broker.exitCode!==null,5000)
    assert.equal(broker.exitCode,0)
    assert(!fs.existsSync(descriptor))
    console.log('Window recovery passed',installed?'(installed)':'(source)','black +',env.FORGE_SMOKE_FAULT)
  } finally {
    if (broker?.pid && broker.exitCode===null && broker.signalCode===null) {
      broker.kill()
      await once(broker,'close')
    }
    await fs.promises.rm(home,{recursive:true,force:true,maxRetries:12,retryDelay:150})
  }
}

// Independently sample the composed frame, including the content area. A mounted
// React tree and a successful IPC round trip alone cannot establish visibility.
async function frame(win) {
  const [width,height] = win.getContentSize()
  const image = await win.webContents.capturePage({x:0,y:0,width,height},{stayHidden:true})
  if (image.isEmpty()) return 'empty'
  const pixels = image.resize({width:320}).toBitmap()
  let peak = 0, dark = 0
  for (let i=0; i<pixels.length; i+=4) {
    const light = Math.max(pixels[i],pixels[i+1],pixels[i+2])
    peak = Math.max(peak,light)
    if (light<64 && pixels[i+3]===255) dark++
  }
  if (dark<pixels.length/4*0.8) return 'light or transparent'
  return peak===0 ? 'black' : peak>100 ? 'dark UI' : 'blank'
}

async function exercise(root,current) {
  const {until} = require('./empty-chat-smoke.cjs')
  const {FORGE_DATA:data,FORGE_SMOKE_PIPE:pipe,FORGE_SMOKE_FAULT:scenario} = process.env
  const file = path.join(data,'desktop-lifecycle.log')
  const log = ()=>fs.readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  const health = ()=>log().filter(row=>row.event==='window-health')
  const js = code=>current().win.webContents.executeJavaScript(code)
  const mounted = `!!document.querySelector('#root .layout .primary-view .welcome h1')`
  const persisted = `localStorage.getItem('forge.left')==='false' && !document.querySelector('.rail')`
  async function checkPage() {
    const {win,visible} = current()
    assert(!visible() && !win.isFocused() && !win.isFocusable() && win.webContents.isOffscreen())
    assert.equal(fileURLToPath(win.webContents.getURL()),path.join(root,'dist-v2/index.html'))
    await until('dark workbench',async()=>await js(mounted) && await frame(win)==='dark UI',6000)
    const info = await js(`window.forge.call('info')`)
    assert.equal(info.dataDir,data)
    assert.equal(info.home,process.env.HOME)
    assert.deepEqual(await js(`window.forge.call('workers')`),[])
    assert.equal(JSON.parse(fs.readFileSync(path.join(data,'broker.json'),'utf8')).pipe,pipe)
  }
  async function recovered(reason,stage) {
    const faults = ()=>log().slice(start).filter(row=>row.event==='window-health' && row.reason===reason)
    await until(`${reason} recovery`,()=>faults().some(row=>row.action==='recovered'),10000)
    const actions = faults().map(row=>row.action)
    assert.deepEqual(actions.filter(a=>['redraw','reload','rebuild','recovered','limited'].includes(a)),
      reason==='crashed' ? [stage,'recovered'] : ['redraw',stage,'recovered'])
    await checkPage()
    assert(await js(persisted),'Collapsed sidebar was lost')
    assert.equal(await js(`window.forge.call('scopeGet').then(s=>s.global.theme)`),'dark')
  }
  await until('first window mount',()=>current() && log().some(row=>row.event==='window-ready'),12000)
  const first = current()
  await checkPage()
  await js(`window.forge.call('scopeUpdate',{scope:'global',patch:{theme:'dark'}})`)
  await js(`document.querySelector('button[title="收起侧栏 Ctrl+B"]').click()`)
  await until('sidebar persistence and repeated dark probes',async()=>first.paints>=3 && await js(persisted),6000)
  await delay(timing.confirm)
  assert.deepEqual(health().filter(row=>['detected','redraw','reload','rebuild','limited'].includes(row.action)),[])
  // A transient compositor fault must not spend either navigation attempt.
  await js(`(()=>{
    const shade=document.createElement('div')
    shade.id='transient-shade'
    shade.style.cssText='position:fixed;inset:0;background:#000;z-index:2147483647'
    document.body.append(shade)
    for(let i=0;i<3;i++)window.dispatchEvent(new ErrorEvent('error',{error:Error('private-event-canary')}))
  })()`)
  await until('first repaint',()=>health().some(e=>e.action==='redraw' && e.reason==='black'),3000)
  await js(`document.getElementById('transient-shade').remove()`)
  await until('redraw without navigation',()=>health().some(e=>e.action==='recovered' && e.after==='redraw'),3000)
  assert.equal(health().filter(e=>e.action==='exception' && e.reason==='error').length,1)
  assert(!fs.readFileSync(file,'utf8').includes('private-event-canary'))
  assert.equal(log().filter(row=>row.event==='window-ready').length,1)
  const start = log().length

  // This stylesheet lives only in the document. It survives invalidation but not reload.
  await js(`new Promise(resolve=>{
    const style=document.createElement('style')
    style.textContent='html::after { content:""; position:fixed; inset:0; background:#000; z-index:2147483647 }'
    document.head.append(style)
    requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))
  })`)
  await until('opaque black frame',async()=>await frame(first.win)==='black',2000)
  assert(await js(mounted),'Black frame must retain the workbench DOM')
  await recovered('black','reload')
  assert.equal(current().win,first.win)
  assert.equal(log().filter(row=>row.event==='window-ready').length,2)

  // A second failure before the stable interval must replace only the window.
  if (scenario==='crash') {
    first.win.webContents.forcefullyCrashRenderer()
    await recovered('crashed','rebuild')
  } else if (scenario==='hang') {
    // Block only this renderer, long enough to miss all three deadlines. Return
    // control to Electron before the stall so destruction cannot strand the test.
    await js(`void setTimeout(()=>{
      const end=performance.now()+5400
      while(performance.now()<end) {}
    },0)`)
    await recovered('unresponsive','rebuild')
  } else if (scenario==='empty') {
    await js(`document.querySelector('#root').replaceChildren()`)
    await recovered('empty','rebuild')
  } else {
    // Preferences reads this key while rendering. Fail there on every React retry,
    // leaving the fallback and the next document's Storage implementation intact.
    await js(`(()=>{
      const get=Storage.prototype.getItem
      Storage.prototype.getItem=function(key){
        if(key==='forge.notify')throw Error('private-react-canary')
        return get.call(this,key)
      }
      document.querySelector('button[aria-label="工作台设置"]').click()
    })()`)
    await until('React fallback',()=>js(`!!document.querySelector('[data-forge-window-fault="react"] button')`),2000)
    await recovered('react','rebuild')
    const fault = health().find(row=>row.action==='exception' && row.reason==='react')
    assert(fault && fault.frames.every(position=>/^[\w.-]+\.js:\d+:\d+$/.test(position)))
    assert(!fs.readFileSync(file,'utf8').includes('private-react-canary'),'Raw error leaked into lifecycle log')
  }
  assert.notEqual(current().win,first.win)
  assert(first.win.isDestroyed())
  assert.equal(log().filter(row=>row.event==='window-ready').length,3)
  assert.deepEqual(health().filter(row=>['reload','rebuild','limited'].includes(row.action)).map(row=>row.action),['reload','rebuild'])
  await require(path.join(root,'backend/client.cjs'))(()=>{})('shutdown')
}

function hiddenHost() {
  const host = require('./smoke-host.cjs')
  const {app,session,nativeTheme} = require('electron')
  const root = isolate(process.env.FORGE_SMOKE_PIPE)
  const desktop = path.join(process.env.FORGE_DATA,'desktop')
  app.setPath('home',process.env.HOME)
  app.setPath('userData',desktop)
  app.setPath('sessionData',desktop)
  app.setPath('downloads',process.env.HOME)
  app.commandLine.appendSwitch('disable-background-networking')
  app.commandLine.appendSwitch('disable-component-update')
  app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')
  app.once('ready',()=>{
    nativeTheme.themeSource = 'dark'
    session.defaultSession.setPermissionRequestHandler((_wc,_permission,reply)=>reply(false))
    session.defaultSession.webRequest.onBeforeRequest(({url},reply)=>reply({cancel:!/^(file|data|blob|about):/.test(url)}))
  })
  app.on('browser-window-created',(_event,win)=>{
    // Windows may implicitly show a hidden window when restoring maximized bounds.
    win.maximize = ()=>{}
    win.webContents.on('dom-ready',async()=>{
      // The visibility probe runs in Electron's isolated preload world (999).
      const code = `if(document.visibilityState==='hidden'){
        Object.defineProperty(document,'visibilityState',{value:'visible'})
        Object.defineProperty(document,'hidden',{value:false})
      } void 0`
      await win.webContents.executeJavaScriptInIsolatedWorld(999,[{code}])
    })
  })
  let active
  const id = require.resolve(path.join(root,'backend/window-health.cjs'))
  const health = require(id)
  require.cache[id].exports = {...health,createWindowHealth(options) {
    const {win} = options
    const state = active = {win,visible:win.isVisible.bind(win),paints:0}
    assert(win.webContents.isOffscreen() && !state.visible() && !win.isFocusable())
    // The native show/focus guards in smoke-host remain active for every rebuild.
    win.isVisible = ()=>true
    win.webContents.ipc.on('forge-window-pulse',(_event,_ticket,status)=>{if(status==='paint')state.paints++})
    return health.createWindowHealth({...options,timing})
  }}
  host.start(root===source ? {} : {release:true,releaseRoot:root})
  exercise(root,()=>active).then(()=>app.exit(0),error=>{console.error(error);app.exit(1)})
}

if (process.versions.electron) hiddenHost()
else if (process.argv[2]==='--broker') require(path.join(isolate(),'backend/daemon.cjs'))
else launch().catch(error=>{console.error(error);process.exitCode=1})
