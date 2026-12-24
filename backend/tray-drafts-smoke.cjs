'use strict'
// node backend/tray-drafts-smoke.cjs — real tray, hidden renderer and IndexedDB, no broker.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict')
const {spawn}=require('node:child_process'),{once}=require('node:events')
const sid='tray-only-draft',image={type:'image',mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='}
async function launch(){
  const {profile}=require('./fuse-smoke.cjs')
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-tray-drafts-')),data=path.join(base,'data')
  try{
    profile(base,path.join(base,'project'),data,1)
    process.env.FORGE_OMP=path.join(base,'no-omp.exe')
    fs.writeFileSync(path.join(data,'desktop-options.json'),JSON.stringify({tray:true,acceleration:false,bell:'off'}))
    const child=spawn(require('electron'),[__filename],{stdio:'inherit',windowsHide:true,env:{...process.env,FORGE_TRAY_DRAFTS:base}})
    const [code]=await once(child,'exit');assert.equal(code,0)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(base,'result.json'),'utf8')),{aborts:1,acks:1,shutdowns:1})
    assert(!fs.readdirSync(data).some(name=>name==='broker.json'||name.startsWith('recovered-queue-')))
    console.log('Tray-only interrupt restored the queued message and image once, preserving the original draft.')
  }finally{
    process.chdir(original)
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:180})
  }
}

// Executed in the initial and hidden windows respectively, sharing the real file origin.
async function draftRecord(key,seed){
  const db=await new Promise((resolve,reject)=>{
    const open=indexedDB.open('forge.chat.drafts',1)
    open.onupgradeneeded=()=>{open.result.createObjectStore('text');open.result.createObjectStore('files')}
    open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error)
  })
  try{
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction(['text','files'],seed?'readwrite':'readonly')
      const text=tx.objectStore('text'),files=tx.objectStore('files')
      if(seed){text.put({body:'原草稿'},key);files.put({current:[{name:'note',path:'note.txt'}]},key)}
      const body=text.get(key),attachments=files.get(key)
      tx.oncomplete=()=>resolve({text:body.result.body,files:attachments.result.current,backup:localStorage.getItem(key)})
      tx.onabort=()=>reject(tx.error)
    })
  }finally{db.close()}
}
function electron(){
  const {Tray}=require('./smoke-host.cjs')
  const {app,BrowserWindow,dialog,ipcMain}=require('electron')
  const base=process.env.FORGE_TRAY_DRAFTS
  assert(base&&path.basename(base).startsWith('forge-tray-drafts-'))
  assert.equal(process.env.HOME,base);assert.equal(process.env.USERPROFILE,base)
  assert.equal(process.env.FORGE_DATA,path.join(base,'data'));assert.equal(process.env.FORGE_OMP,path.join(base,'no-omp.exe'))
  const fail=error=>{console.error(String(error.stack||error).slice(0,1200));app.exit(1)}
  setTimeout(()=>fail(Error('Tray draft smoke timed out')),20000).unref()
  const counters={aborts:0,acks:0,shutdowns:0},menu=Promise.withResolvers()
  let main,helper
  const read=(wc,seed)=>wc.executeJavaScript(`(${draftRecord})(${JSON.stringify('forge.chat.draft.'+sid)},${seed})`)
  const setMenu=Tray.prototype.setContextMenu
  Tray.prototype.setContextMenu=function(value){setMenu.call(this,value);menu.resolve(value)}
  dialog.showErrorBox=(title,message)=>fail(Error(`${title} ${message}`))
  dialog.showMessageBox=async(...args)=>{
    const {buttons,message,detail}=args.at(-1)
    try{
      assert.deepEqual(buttons,['取消','等待空闲后退出','立即中断并退出'],`${message} ${detail}`)
      assert.equal(BrowserWindow.getAllWindows().length,0)
      return {response:2,checkboxChecked:false}
    }catch(error){fail(error)}
  }
  // Inspect the committed records before allowing desktop.cjs to destroy its helper.
  const handle=ipcMain.handle.bind(ipcMain)
  ipcMain.handle=(channel,handler)=>handle(channel,async(event,...args)=>{
    // The shared preload reads the mouse gesture preference before the app runs.
    if(channel==='forge-call'&&helper&&event.sender===helper.webContents&&args[0]!=='gestures'){
      try{
        assert.equal(args[0],'desktopExitPrepared');assert.equal(args[1].error,undefined)
        assert(new URL(event.sender.getURL()).searchParams.has('draftsOnly'))
        assert(!helper.isVisible());assert.equal(++counters.acks,1)
        assert.deepEqual(await read(event.sender,false),{text:'排队引导\n\n原草稿',files:[{name:'图片',image},{name:'note',path:'note.txt'}],backup:null})
      }catch(error){return fail(error)}
    }
    return handler(event,...args)
  })
  const worker={id:sid,sid,pid:101,turn:1,title:'tray-only'}
  const client=require.resolve('./client.cjs')
  require.cache[client]={id:client,filename:client,loaded:true,exports:send=>async(method,p)=>{
    switch(method){
      case 'brokerStatus':return {legacy:false}
      case 'scopeGet':return {global:{approvalMode:'yolo'},templates:[],config:{}}
      case 'projectTree':return {nodes:[],members:{}}
      case 'fuseState':return {groups:[]}
      case 'workers':case 'history':case 'nativeModes':case 'legacyList':case 'agyList':case 'promptTimes':case 'jobs':return []
      case 'shutdownStatus':return {workers:[{...worker,busy:!counters.aborts}],native:[],terminals:[],version:1}
      case 'rpc':
        if(p.cmd.type==='get_subagents')return {subagents:[]}
        assert.equal(p.cmd.type,'abort_and_restore_queue');assert.equal(p.expected.sid,sid)
        assert.equal(BrowserWindow.getAllWindows().length,0);assert.equal(++counters.aborts,1)
        return {steering:[{text:'排队引导',images:[image]}],followUp:[]}
      case 'shutdown':
        assert.equal(counters.acks,1);assert(helper.isDestroyed());counters.shutdowns++
        send({type:'disconnect'});return
      default:fail(Error(`Unexpected client call: ${method}`))
    }
  }}
  async function run(){
    await read(main.webContents,true)
    const quit=(await menu.promise).items.find(item=>item.label==='全部退出')
    assert(quit?.enabled)
    const closed=once(app,'window-all-closed');main.close();await closed
    assert.equal(BrowserWindow.getAllWindows().length,0)
    quit.click(quit,null,{})
  }
  app.on('browser-window-created',(_,win)=>{
    if(!main){main=win;win.webContents.once('did-finish-load',()=>run().catch(fail))}
    else if(helper||!main.isDestroyed())fail(Error('Unexpected window'))
    else helper=win
  })
  app.once('quit',()=>fs.writeFileSync(path.join(base,'result.json'),JSON.stringify(counters)))
  require('./smoke-desktop.cjs')
}
if(process.versions.electron)electron()
else launch().catch(error=>{console.error(String(error.stack||error).slice(0,1200));process.exitCode=1})
