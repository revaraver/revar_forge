'use strict'
// Only imported inside a disposable Electron process. Desktop launches and
// application code never consult a test-mode environment variable.
const path=require('node:path')
const {EventEmitter}=require('node:events')
const Module=require('node:module')
const electron=require('electron')
const {app,BrowserWindow,dialog,shell}=electron
const {HOME,USERPROFILE,FORGE_DATA}=process.env
if(!process.versions.electron||!HOME||HOME!==USERPROFILE||!path.basename(HOME).startsWith('forge-')||FORGE_DATA!==path.join(HOME,'data')){
  throw Error('后台界面测试必须使用独立的临时用户目录和数据目录')
}
// Electron normally reports a main-process exception in a blocking native dialog.
process.on('uncaughtException',error=>{
  console.error(String(error.stack||error).slice(0,1500))
  app.exit(1)
})
app.commandLine.appendSwitch('mute-audio')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')
const unexpected=name=>()=>{throw Error(`后台测试未提供 ${name} 的模拟响应`)}
for(const method of ['showOpenDialog','showSaveDialog','showMessageBox','showMessageBoxSync','showErrorBox'])dialog[method]=unexpected(method)
for(const method of ['openPath','openExternal','showItemInFolder'])shell[method]=unexpected(method)
shell.beep=()=>{}

// Keep the real Electron menu, without registering a second system tray icon.
class Tray extends EventEmitter {
  setToolTip(){}
  setContextMenu(menu){this.menu=menu}
  destroy(){this.removeAllListeners()}
}

const silentWindow=new Proxy(BrowserWindow,{
  construct(Target,[options]){
    const win=new Target({...options,show:false,skipTaskbar:true,focusable:false,
      webPreferences:{...options.webPreferences,offscreen:true,backgroundThrottling:false}})
    win.webContents.setFrameRate(60)
    // Suppress ready-to-show, tray restore and any later activation request.
    win.show=win.showInactive=win.focus=win.restore=()=>{}
    win.webContents.setAudioMuted(true)
    return win
  }
})
function start({standalone=false,release=false,releaseRoot=path.resolve(__dirname,'../.forge-runtime-release/revar_forge')}={}){
  const fail=()=>{
    console.error('Hidden Electron fixture attempted to show or focus a native window')
    app.exit(1)
  }
  app.prependListener('browser-window-created',(_,win)=>{
    win.on('show',fail);win.on('focus',fail)
    if(win.isVisible()||win.isFocused()||win.isFocusable())fail()
  })
  // Scope the substitute to the desktop entry. Playwright still uses the native
  // BrowserWindow class to enumerate windows and attach to the real webContents.
  const filename=standalone?require.resolve('../.forge-runtime-standalone/desktop.cjs')
    :release?require.resolve(path.join(releaseRoot,'desktop.cjs')):require.resolve('../desktop.cjs')
  if(standalone||release){
    if(process.env.FORGE_PRIVATE_ROOT!==HOME)throw Error('独立版测试目录不匹配')
    // Older fixtures inherit the user's environment. Never open their Hermes database.
    process.env.HERMES_HOME=path.join(HOME,'hermes-home')
  }
  const entry=new Module(filename,module)
  const host=Object.create(electron,{BrowserWindow:{value:silentWindow},Tray:{value:Tray}})
  const load=entry.require.bind(entry)
  entry.require=name=>name==='electron'?host:load(name)
  entry.load(filename)
}
module.exports={start,Tray}
