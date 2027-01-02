'use strict';
const {app,BrowserWindow,Menu,dialog,shell,clipboard,ipcMain,nativeTheme,Tray,powerSaveBlocker}=require('electron');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');
const {fileURLToPath}=require('node:url');
const loc=require('./backend/locations.cjs');
const {createWindowHealth}=require('./backend/window-health.cjs');
const {dataDir,ompPath,standalone=false,legacyAgent,agent:privateAgent}=loc;
const {displayHistory,hydrateImages,readImageBlob}=require('./backend/history.cjs');
app.setName('revar_forge');app.setPath('userData',path.join(dataDir,'desktop'));
app.setAppUserModelId('revar.revar_forge');
const displayName='revar Forge';
const appIcon=path.join(__dirname,'artwork','brand','revar_forge.ico');
const ui=path.join(__dirname,'dist-v2','index.html');
const ompSettings=require('./backend/omp-settings.cjs')({ompPath});
const storageManager=standalone&&require('./backend/storage-manager.cjs')({root:loc.storage,
  status:()=>call('conversationStorageStatus'),workers:()=>call('workers'),openPath:dir=>shell.openPath(dir)});
const preferenceFile=path.join(dataDir,'desktop-options.json');
// Keep a bounded, content-free record of reloads and process exits. A missing
// quit marker distinguishes abrupt termination from an ordinary desktop close.
const lifecycleFile=path.join(dataDir,'desktop-lifecycle.log');
function lifecycle(event,details={}){
  try{
    if(fs.statSync(lifecycleFile,{throwIfNoEntry:false})?.size>128*1024)fs.renameSync(lifecycleFile,lifecycleFile+'.previous');
    fs.appendFileSync(lifecycleFile,JSON.stringify({at:new Date().toISOString(),pid:process.pid,event,...details})+'\n');
  }catch{ /* diagnostics must never interfere with shutdown */ }
}
const {createSoundTracker,validSound,validSounds,soundOptions}=require('./backend/notification-sounds.mjs');
const options={administrator:false,acceleration:true,keepAwake:false,tray:false,zoom:100,download:'',motion:'full',bell:'system',sounds:null};
if(fs.existsSync(preferenceFile)){
  try{Object.assign(options,JSON.parse(fs.readFileSync(preferenceFile,'utf8')))}
  catch(error){console.warn('无法读取桌面设置',error.message)}
}
options.administrator=options.administrator===true;
delete options.indicator;
const startupAcceleration=options.acceleration;
if(!startupAcceleration){
  // Electron 39 lacks electron/electron#51817. Some Chromium paths only
  // consult the command line, even after the GPU manager is disabled.
  if(process.platform==='win32'&&!app.commandLine.hasSwitch('disable-gpu'))app.commandLine.appendSwitch('disable-gpu');
  app.disableHardwareAcceleration();
}
const overlay=dark=>({color:dark?'#0d0e10':'#f6f7f9',symbolColor:dark?'#d6d8de':'#373b44',height:36});
const busyWorkers=new Set();
const pendingApprovals=new Map();
const previousWorkers=new Set();
async function applyApproval(target){
  if(target.applying)return;
  target.applying=true;
  try{
    await call('pluginReload',target);
    pendingApprovals.delete(target.id);
  }catch(e){
    target.applying=false;
    if(!e.message.includes('会话仍在运行')){
      pendingApprovals.delete(target.id);
      send({type:'approvalError',id:target.id,error:e.message});
    }
  }
}
async function changeApproval({id,sid,cwd,approvalMode}){
  if(!['always-ask','yolo'].includes(approvalMode))throw Error('无效的权限模式');
  const worker=(await call('workers')).find(w=>w.id===id);
  if(!worker||!sid||worker.sid!==sid||path.relative(worker.cwd,cwd))throw Error('当前会话连接已变化');
  await call('scopeUpdate',{id:sid,cwd,scope:'session',patch:{approvalMode}});
  const target={id,sid,cwd};
  pendingApprovals.set(id,target);
  await applyApproval(target);
  return {pending:pendingApprovals.has(id)};
}
let blocker,tray;
function syncPower(){
  const needed=options.keepAwake&&busyWorkers.size>0;
  if(needed&&blocker===undefined)blocker=powerSaveBlocker.start('prevent-app-suspension');
  if(!needed&&blocker!==undefined){powerSaveBlocker.stop(blocker);blocker=undefined;}
}
function showMain(){
  if(!mainWindow||mainWindow.isDestroyed())mainWindow=windowFor();
  if(mainWindow.isMinimized())mainWindow.restore();
  mainWindow.show();mainWindow.focus();
}
async function syncTray(){
  if(!options.tray){tray?.destroy();tray=null;return;}
  if(tray)return;
  tray=new Tray(appIcon);tray.setToolTip(displayName);tray.on('click',showMain);
  refreshTray();
}
function refreshTray(){
  if(!tray)return;
  const plan=desktopPlan.state,waiting=plan?.stage==='waiting';
  const enabled=!plan||waiting;
  const item=(label,run)=>({label,enabled,click:()=>Promise.resolve().then(run).catch(reportDesktopError)});
  tray.setContextMenu(Menu.buildFromTemplate([{label:'打开 '+displayName,click:showMain},{type:'separator'},
    item('重新加载窗口',()=>{
      const open=mainWindow&&!mainWindow.isDestroyed();
      showMain();if(open)reloadWindow(mainWindow);
    }),
    item('重启桌面端，保留后台任务',()=>desktopAction('restart')),
    item('退出桌面端，保留后台任务',()=>desktopAction('quit')),{type:'separator'},
    ...(waiting?[item('取消等待 · '+({restartAll:'完整重启',quitAll:'全部退出',update:'安装更新'})[plan.action],()=>desktopPlan.cancel())]:[]),
    item('完整重启',()=>desktopPlan.request('restartAll')),
    item('全部退出',()=>desktopPlan.request('quitAll'))]));
}
function reportDesktopError(error){
  void dialog.showMessageBox({type:'warning',title:displayName,message:'未能完成桌面操作',detail:error.message,buttons:['知道了']});
}
function getOptions(){return {...options,startupAcceleration,enabled:app.isHardwareAccelerationEnabled()};}
async function setOptions(p){
  const [key]=Object.keys(p);
  if(!Object.hasOwn(options,key)||typeof p[key]!==typeof options[key]||Object.keys(p).length!==1)throw Error('桌面选项无效');
  if(key==='motion'&&!['full','system','reduce'].includes(p.motion))throw Error('动效选项无效');
  if(key==='bell'&&!['system','tone','off'].includes(p.bell))throw Error('提示音选项无效');
  if(key==='sounds'&&!validSounds(p.sounds))throw Error('音效设置无效');
  if(key==='bell')p={...p,sounds:null};
  if(key==='zoom'&&(!Number.isInteger(p.zoom)||p.zoom<75||p.zoom>150))throw Error('请选择 75% 到 150% 的缩放');
  if(key==='download'&&p.download&&(!path.isAbsolute(p.download)||!fs.statSync(p.download).isDirectory()))throw Error('下载文件夹无效');
  fs.mkdirSync(dataDir,{recursive:true});
  fs.writeFileSync(preferenceFile+'.tmp',JSON.stringify({...options,...p}));
  fs.renameSync(preferenceFile+'.tmp',preferenceFile);
  Object.assign(options,p);
  if(key==='zoom')for(const win of windows)win.webContents.setZoomFactor(options.zoom/100);
  if(key==='download')app.setPath('downloads',options.download||defaultDownload);
  syncPower();await syncTray();
  const value=getOptions();send({type:'desktopOptions',value});return value;
}
const defaultDownload=app.getPath('downloads');
if(options.download&&fs.existsSync(options.download))app.setPath('downloads',options.download);
const windows=new Set();
const popouts=new Map();
const replies=createSoundTracker();
function playSound(sound,target=mainWindow&&!mainWindow.isDestroyed()?mainWindow:windows.values().next().value){
  if(!sound.enabled)return;
  if(sound.tone==='system')return shell.beep();
  if(target&&!target.isDestroyed())target.webContents.send('forge-event',{type:'completionTone',sound});
}
let mainWindow,updateMounted;
// OMP has one subscription per parent worker. A window can have several mounted
// views, and the worker can outlive both its windows and this desktop process.
const agentViews=new Map(),agentSubscriptions=new Map();
function syncAgentSubscription(id){
  const level=agentViews.has(id)?'events':'progress';
  const previous=agentSubscriptions.get(id);
  if(previous?.level===level)return previous.pending;
  const request={level};
  agentSubscriptions.set(id,request);
  // Serialize changes, skipping any superseded before they reached the pipe.
  request.pending=Promise.resolve(previous?.pending).then(async()=>{
    if(agentSubscriptions.get(id)!==request)return;
    try{await call('rpc',{id,cmd:{type:'set_subagent_subscription',level}})}
    catch(error){
      // Retry a failed open on worker attachment. Remember a rejected downgrade
      // so an older worker that always streams cannot cause an RPC per frame.
      if(level==='events'&&agentSubscriptions.get(id)===request)agentSubscriptions.delete(id);
      console.warn('无法切换子代理订阅',error.message);
    }
  }).finally(()=>{request.pending=null;});
  return request.pending;
}
function agentView(w,{id,token,active}){
  let viewers=agentViews.get(id);
  if(active){
    if(!viewers)agentViews.set(id,viewers=new Map());
    if(!viewers.has(w))viewers.set(w,new Set());
    viewers.get(w).add(token);
    return syncAgentSubscription(id);
  }
  const tokens=viewers?.get(w);
  if(!tokens)return;
  if(token!==undefined&&(!tokens.delete(token)||tokens.size))return;
  viewers.delete(w);
  if(viewers.size)return;
  agentViews.delete(id);
  if(agentSubscriptions.has(id))return syncAgentSubscription(id);
}
function releaseAgentViews(w){
  for(const id of agentViews.keys())agentView(w,{id});
}
function send(event){
  let viewers;
  if(event.type==='rpc'&&event.frame.type.startsWith('subagent_')){
    const {type,payload}=event.frame;
    if(type==='subagent_event'){
      viewers=agentViews.get(event.id);
      if(!viewers){
        // A surviving daemon may still default to events.
        if(!agentSubscriptions.has(event.id))syncAgentSubscription(event.id);
        return;
      }
    }
    // OMP 19.6 wraps these frames. Keep one copy of large message updates on IPC.
    const data=payload??event.frame;
    const subagentId=data.subagentId??data.progress?.id??data.id;
    event.frame={...data,type,subagentId};
    if(type==='subagent_lifecycle'&&data.status==='started')event.frame.status='running';
  }
  processControls.observe(event);
  if(event.type==='disconnect')shutdownAck?.resolve();
  const cue=replies.observe(event);
  if(cue){
    const sound=soundOptions(options)[cue];
    if(!options.sounds&&cue==='reply'&&options.bell==='tone')delete sound.volume;
    playSound(sound);
  }
  if(event.type==='reload')lifecycle('reload',{id:event.id?.slice(-8)});
  if(event.type==='worker'){
    if(event.closed)agentSubscriptions.delete(event.id);
    else if(agentViews.has(event.id)&&!agentSubscriptions.has(event.id))syncAgentSubscription(event.id);
    if(event.busy&&!event.closed)busyWorkers.add(event.id);else busyWorkers.delete(event.id);
    const target=pendingApprovals.get(event.id);
    if(event.closed)pendingApprovals.delete(event.id);
    else if(target&&!event.busy&&target.sid===event.sid&&!desktopPlan.stopping)void applyApproval(target);
    syncPower();
  }
  if(event.type==='disconnect'){desktopPlan.disconnected();agentSubscriptions.clear();busyWorkers.clear();syncPower();}
  for(const w of windows)if((!viewers||viewers.has(w))&&!w.isDestroyed())w.webContents.send('forge-event',event);
}
const call=require('./backend/client.cjs')(send);
const processControls=require('./backend/process-control.cjs')({call,send,ompPath});
const deletion=require('./backend/delete-session.cjs')({call,send,ompPath,storageDir:standalone?dataDir:null,
  hasPanel:id=>[...popouts.values()].some(p=>p.id===id||p.tab?.sessionId===id||p.session?.sid===id)});
let exiting=false,shutdownAck;
const draftAcks=new Map();
async function flushWindow(w,queues){
  const token=require('node:crypto').randomUUID(),ack=Promise.withResolvers();
  const timer=setTimeout(()=>ack.reject(Error('草稿保存超时，已暂停退出。请先检查草稿。')),10000);
  draftAcks.set(token,{w,ack});
  try{
    w.webContents.send('forge-event',{type:'prepareDesktopExit',token,queues});
    await ack.promise;
  }finally{clearTimeout(timer);draftAcks.delete(token);}
}
async function prepareDesktopExit(queues){
  const live=[...windows].filter(w=>!w.isDestroyed());
  let helper;
  try{
    if(queues.length&&!live.length){
      // A tray-only desktop still needs the same origin and IndexedDB stores.
      helper=new BrowserWindow({show:false,webPreferences:{preload:path.join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true}});
      windows.add(helper);live.push(helper);
      await helper.loadFile(ui,{query:{draftsOnly:'1'}});
    }
    const targets=queues.length?[live.includes(mainWindow)?mainWindow:live[0]]:live;
    await Promise.all(targets.map(w=>flushWindow(w,queues)));
  }catch(error){
    const missing=queues.filter(row=>!error.failedSids||error.failedSids.includes(row.sid));
    if(missing.length){
      // The worker has already handed these messages back. Never resubmit them.
      const backup=path.join(dataDir,`recovered-queue-${Date.now()}.json`);
      try{
        await fs.promises.writeFile(backup,JSON.stringify(missing),{flag:'wx',mode:0o600});
        error.message+=`\n未确认保存的排队消息已备份到 ${backup}`;
      }catch{error.message+='\n无法备份排队消息，请检查本地可用空间。';}
    }
    throw error;
  }finally{if(helper){windows.delete(helper);helper.destroy();}}
}
const clientUpdate=require('./backend/client-update.cjs')({
  root:__dirname,dataDir,downloads:()=>app.getPath('downloads'),
  install:plan=>require('./backend/update-install.cjs').handoff({...plan,
    temporaryElevation:require('./backend/launch-permission.cjs').temporaryElevation()}),
  fetch:require('./backend/update-fetch.cjs').desktopFetch.bind(null,require('electron').net),
  reveal:file=>shell.showItemInFolder(file),notify:state=>send({type:'clientUpdate',state})
});
const desktopPlan=require('./backend/desktop-plan.cjs')({
  updateTarget:()=>clientUpdate.target(),
  call,prepare:prepareDesktopExit,finish:action=>desktopAction(action,true),report:reportDesktopError,
  locked:()=>exiting||drainingViews||processControls.busy||deletion.busy||windowReloads.size>0,
  ask:async options=>{
    const owner=BrowserWindow.getFocusedWindow();
    const config={title:displayName,type:'warning',defaultId:1,cancelId:0,noLink:true,...options};
    const result=await (windows.has(owner)?dialog.showMessageBox(owner,config):dialog.showMessageBox(config));
    return result.response;
  },
  notify:plan=>{
    send({type:'desktopPlan',plan});refreshTray();
  }
});
// Renderer-initiated navigation is blocked. Reload only the requesting trusted
// window, and wait for the new React root to mount before acknowledging it.
const windowReloads=new Map();
const windowStates=new WeakMap();
function reloadWindow(w){
  if(deletion.busy)throw Error('正在删除对话，请稍后重新加载');
  if(windowReloads.has(w))throw Error('当前窗口正在重新加载');
  if(!fs.existsSync(ui))throw Error('找不到界面文件，已保留当前窗口');
  const timer=setTimeout(()=>{
    windowReloads.delete(w);
    if(w.isDestroyed())return;
    lifecycle('window-reload-timeout',{window:w.id});
    if(!w.webContents.isCrashed())w.webContents.send('forge-event',{type:'reloadTimeout'});
  },15000);
  windowReloads.set(w,timer);
  lifecycle('window-reload-request',{window:w.id});
  try{w.webContents.reloadIgnoringCache()}
  catch(error){clearTimeout(timer);windowReloads.delete(w);throw error}
}
async function desktopAction(action,planned=false){
  const updating=planned&&action==='update';
  if(updating)clientUpdate.assertReady();
  else if(!['restart','quit','restartAll','quitAll'].includes(action))throw Error('无效的桌面操作');
  if(exiting||processControls.busy||deletion.busy||(!planned&&desktopPlan.state&&desktopPlan.state.stage!=='waiting'))throw Error('正在处理进程操作，请稍后重试');
  if(!planned)desktopPlan.cancel();
  exiting=true;
  let timer;
  try{
    if(updating||action==='restartAll'||action==='quitAll'){
      shutdownAck=Promise.withResolvers();
      await call('shutdown');
      // A relaunch must not reconnect to the retiring broker during its drain.
      await Promise.race([shutdownAck.promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('等待后台退出超时')),10000)})]);
    }
    if(updating){
      try{await clientUpdate.apply()}
      catch(error){
        try{await call('brokerStatus')}
        catch(recovery){error.message+=`\n后台恢复失败：${recovery.message}`}
        throw error;
      }
    }
    lifecycle('desktop-action',{action});
    if(action==='restart'||action==='restartAll'){
      try{
        if(standalone&&process.platform==='win32'&&action==='restartAll'&&
           require('./backend/launch-permission.cjs').shouldRelaunchNormal(options.administrator)){
          await require('./backend/launch-permission.cjs').relaunchNormal();
        }else if(standalone)app.relaunch({args:process.argv.slice(1)});
        else app.relaunch();
      }
      catch(error){
        if(action==='restartAll'){
          try{
            // The backend was already drained. Recreate it before keeping this
            // window alive so a failed Electron relaunch is recoverable.
            await call('brokerStatus')
            error.message+='\n后台已恢复，当前窗口保持打开。'
          }catch(recovery){error.message+=`\n后台恢复失败：${recovery.message}`}
        }
        throw error
      }
    }
    app.quit();
  }finally{clearTimeout(timer);shutdownAck=null;exiting=false;}
}
const panels=require('./backend/panel-host.cjs')({dataDir,call});
const historyPages=require('./backend/history-pages.cjs').createHistoryPages(require('./backend/engine.cjs').paths().sessions,
  {searchBody:params=>call('searchBody',params),prepareHistory:id=>call('prepareHistory',{id})});
const legacyHistory=standalone && legacyAgent && path.isAbsolute(legacyAgent) && path.relative(privateAgent,legacyAgent)
  ? require('./backend/legacy-history.cjs').createLegacyHistory(legacyAgent) : null;
const {detectArchiveSources,hermesHome}=require('./backend/archive-sources.cjs');
const {createHermesHistory}=require('./backend/hermes-history.cjs');
let hermesReader,hermesRoot;
function hermesHistory(){
  const root=hermesHome();
  if(root!==hermesRoot){hermesRoot=root;hermesReader=createHermesHistory(root);}
  return hermesReader;
}
const archiveSources=()=>detectArchiveSources({legacyAgent:legacyHistory?legacyAgent:undefined});
const isLegacy=value=>typeof value==='string'&&value.startsWith('legacy:');
function releaseHistories(w){historyPages.release(w);legacyHistory?.release(w);}
async function connectSession(p,w){
  const snapshot=await call('connect',p);
  if(p.pageHistory){
    try{
      const prepared=await historyPages.prepare(w,snapshot,since=>snapshot.compactLeaf
        ? {leafId:snapshot.compactLeaf,entries:[]}
        : call('rpc',{id:p.id,cmd:{type:'get_entries',since}}));
      if(prepared){
        if(w.isDestroyed())historyPages.release(w);
        return snapshot;
      }
    }catch(error){console.warn('历史分页不可用，回退到完整历史',error.message);}
  }
  if(!snapshot.compactLeaf&&snapshot.messages.some(m=>m.role==='compactionSummary')){
    try {
      const tree=await call('rpc',{id:p.id,cmd:{type:'get_entries'}});
      snapshot.messages=displayHistory(snapshot.messages,tree);
    } catch(error) {
      console.warn('无法补全压缩前的对话，保留当前上下文',error.message);
    }
  }
  await hydrateImages(snapshot.messages);
  return snapshot;
}
const http=url=>/^https?:\/\//i.test(url);
function attachGestures(wc,w){
  let down=false,used=false,lastRight=0,bypassUntil=0;
  const fire=action=>{if(!w.isDestroyed())w.webContents.send('forge-event',{type:'shortcut',action});};
  wc.on('before-input-event',(event,input)=>{
    if(input.type!=='keyDown'||!input.control||(input.alt&&input.code!=='KeyO'))return;
    const key=input.key.toLowerCase();
    const action=key==='tab'?(input.shift?'prev':'next'):key==='w'?'close':key==='t'?'newTab':key==='b'?(input.shift?'panel':'sidebar'):key==='o'&&input.alt?'overview':null;
    if(action){event.preventDefault();fire(action);}
  });
  wc.on('before-mouse-event',(event,input)=>{
    if(!gestures)return;
    if(input.type==='mouseDown'&&input.button==='right'){
      const now=Date.now();
      if(now-lastRight<350&&!used)bypassUntil=now+3000;
      lastRight=now;down=now>=bypassUntil;used=false;
    }
    if(!down)return;
    if(input.type==='mouseWheel' && input.deltaY){used=true;event.preventDefault();fire(input.deltaY>0?'prev':'next');}
    if(input.type==='mouseDown'&&input.button==='left'){used=true;event.preventDefault();fire('close');}
    if(input.type==='mouseUp'&&input.button==='right'){down=false;if(used)event.preventDefault();}
  });
  wc.on('blur',()=>{down=false;});
}
const placementFile=path.join(dataDir,'windows.json');
function placeWindow(w,pop,replacing){
  const {screen}=require('electron');
  const slot=pop?'panel:'+pop.tab.kind:'main';
  let saved={};
  if(fs.existsSync(placementFile)){
    try{saved=JSON.parse(fs.readFileSync(placementFile,'utf8'))}catch(error){console.warn(error.message)}
  }
  const prior=saved[slot];
  if(replacing)w.setBounds(replacing.getNormalBounds());
  else if(prior){
    const {x,y,width,height}=screen.getDisplayMatching(prior.bounds).workArea;
    const b=prior.bounds,w1=Math.min(b.width,width),h1=Math.min(b.height,height);
    w.setBounds({x:Math.min(Math.max(x,b.x),x+width-w1),y:Math.min(Math.max(y,b.y),y+height-h1),width:w1,height:h1});
    if(prior.maximized)w.maximize();
  }
  w.on('close',()=>{
    try{
      if(fs.existsSync(placementFile))saved=JSON.parse(fs.readFileSync(placementFile,'utf8'));
      saved[slot]={bounds:w.getNormalBounds(),maximized:w.isMaximized()};
      fs.writeFileSync(placementFile+'.tmp',JSON.stringify(saved));
      fs.renameSync(placementFile+'.tmp',placementFile);
    }catch(error){console.warn('保存窗口位置失败',error.message)}
  });
}
function windowFor(pop,replacing,budget){
  const w=new BrowserWindow({title:displayName,icon:appIcon,width:pop?930:1450,height:940,minWidth:pop?520:900,minHeight:580,show:false,autoHideMenuBar:true,titleBarStyle:'hidden',titleBarOverlay:overlay(nativeTheme.shouldUseDarkColors),backgroundColor:nativeTheme.shouldUseDarkColors?'#080809':'#ffffff',webPreferences:{preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,webviewTag:true,zoomFactor:options.zoom/100}});
  placeWindow(w,pop,replacing);
  const state={recovering:!!replacing,layout:windowStates.get(replacing)?.layout};
  windowStates.set(w,state);
  w.webContents.ipc.handle('forge-window-state',e=>{
    if(!trusted(e))throw Error('拒绝外部页面调用');
    return {recovering:state.recovering,recoveredLayout:state.layout};
  });
  state.health=createWindowHealth({win:w,log:lifecycle,budget,
    blocked:()=>exiting||drainingViews||desktopPlan.stopping||processControls.busy||deletion.busy||windowReloads.has(w)||!w.isEnabled(),
    prepare:()=>flushWindow(w,[]),
    reload:()=>{
      state.recovering=true;
      panels.recover(w);
      w.webContents.reloadIgnoringCache();
    },
    rebuild:nextBudget=>{
      const next=windowFor(pop,w,nextBudget);
      if(w===mainWindow)mainWindow=next;
      // Windows can activate a hidden window on maximize. Wait for the user
      // to activate a background replacement before restoring its zoom state.
      if(w.isMaximized()&&!w.isFocused()){
        const bounds=w.getNormalBounds();
        next.setBounds(w.getBounds());
        next.once('focus',()=>{next.setBounds(bounds);next.maximize()});
      }else if(w.isMaximized())next.maximize();
      next.showInactive();
      w.destroy();
    }
  });
  w.webContents.on('before-input-event',event=>{if(desktopPlan.stopping)event.preventDefault()});
  w.webContents.on('before-mouse-event',event=>{if(desktopPlan.stopping)event.preventDefault()});
  w.on('close',event=>{if(desktopPlan.stopping&&!exiting)event.preventDefault()});
  w.webContents.on('render-process-gone',(_,details)=>{
    releaseAgentViews(w);
    lifecycle('renderer-gone',{reason:details.reason,code:details.exitCode});
    if(!w.isDestroyed()&&details.reason!=='clean-exit')state.health.gone();
  });
  w.webContents.on('did-start-navigation',(_event,_url,inPlace,main)=>{
    if(main&&!inPlace){releaseHistories(w);releaseAgentViews(w);}
  });
  // The old document can still send IPC between navigation start and commit.
  w.webContents.on('did-navigate',()=>releaseAgentViews(w));
  if(pop)popouts.set(w,pop);
  windows.add(w);w.on('closed',()=>{
    if(w===mainWindow)updateMounted=undefined;
    releaseHistories(w);
    releaseAgentViews(w);
    clearTimeout(windowReloads.get(w));windowReloads.delete(w);windows.delete(w);
    popouts.delete(w);
  });
  w.webContents.on('will-navigate',event=>event.preventDefault());
  w.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  w.webContents.on('will-attach-webview',(event,prefs,params)=>{
    if(!panels.accepts(w,params)&&( !http(params.src)||params.partition!=='persist:forge-web')){event.preventDefault();return;}
    delete prefs.preload;Object.assign(prefs,{nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,webviewTag:false,allowRunningInsecureContent:false});
    if(panels.accepts(w,params))prefs.preload=path.join(__dirname,'panel-preload.cjs');
  });
  w.webContents.on('did-attach-webview',(_,wc)=>{
    if(panels.isGuest(wc)){
      wc.on('will-navigate',e=>e.preventDefault());
      wc.setWindowOpenHandler(()=>({action:'deny'}));
    }else{
      wc.on('will-navigate',(e,url)=>{if(!http(url))e.preventDefault();});
      wc.setWindowOpenHandler(({url})=>{if(http(url))w.webContents.send('forge-event',{type:'navigate',tab:{kind:'browser',url}});return {action:'deny'};});
    }
    wc.session.setPermissionRequestHandler((contents,permission,answer)=>answer(false));
    attachGestures(wc,w);
  });
  if(!replacing&&!pop&&process.env.FORGE_UPDATE_TOKEN&&!w.webContents.isOffscreen()){
    updateMounted=require('./backend/update-window.cjs')(w,()=>require('./backend/update-install.cjs').confirmStartup(dataDir));
  }else if(!replacing)w.once('ready-to-show',()=>w.show());
  if(replacing)panels.recover(replacing,w);
  w.loadFile(ui,pop?{query:{pop:JSON.stringify(pop)}}:{}).catch(error=>{
    if(!w.isDestroyed())lifecycle('window-load-failed',{window:w.id,code:error.code});
  });
  return w;
}
const gestureFile=path.join(dataDir,'gestures.json');
let gestures=!fs.existsSync(gestureFile)||fs.readFileSync(gestureFile,'utf8')!=='false';
function pluginFile(){return path.join(dataDir,'plugins.json');}
function plugins(){return fs.existsSync(pluginFile())?JSON.parse(fs.readFileSync(pluginFile(),'utf8')):[];}
async function fileAction(w,{action,path:target,cwd}){
  if(http(target)){
    if(action==='copy')return clipboard.writeText(target);
    if(action==='open')return shell.openExternal(new URL(target).href);
    return;
  }
  if(!target)throw Error('路径为空');
  if(target.startsWith('\\\\') || /^file:\/\/[^/]/i.test(target)) throw Error('请使用本地文件路径');
  const dest=path.resolve(cwd||os.homedir(),target.startsWith('file:')?fileURLToPath(target):target.replace(/^~[\\/]/,os.homedir()+path.sep));
  if(action==='menu'){
    action=await new Promise(resolve=>{
      const menu=Menu.buildFromTemplate([['reveal','打开所在目录'],['copy','复制完整路径'],['open','用外部程序打开'],null,['preview','在内置预览中打开']].map(a=>a?{label:a[1],click:()=>resolve(a[0])}:{type:'separator'}));
      menu.popup({window:w,callback:()=>setImmediate(()=>resolve(null))});
    });
  }
  if(action==='preview')return 'preview';
  if(action==='copy')return clipboard.writeText(dest);
  if(action==='reveal')return shell.showItemInFolder(dest);
  if(action==='open'){
    if(/\.(exe|com|cmd|bat|msi|ps1|vbs|lnk|scr|hta|js|reg|url|wsf|cpl)$/i.test(dest)){
      const choice=await dialog.showMessageBox(w,{type:'warning',message:'此文件可能会执行程序',detail:dest,buttons:['取消','用系统程序打开'],defaultId:0,cancelId:0});if(!choice.response)return;
    }
    const error=await shell.openPath(dest);if(error)throw Error(error);
  }
}
function trusted(event){const w=BrowserWindow.fromWebContents(event.sender);return windows.has(w)&&w.webContents===event.sender&&event.senderFrame===event.sender.mainFrame?w:null;}
ipcMain.on('forge-broadcast',(e,ev)=>{if(trusted(e))send(ev);});
ipcMain.handle('forge-call',async(e,method,p={})=>{
  const w=trusted(e);if(!w)throw Error('拒绝外部页面调用');
  if(method==='desktopExitPrepared'){
    const pending=draftAcks.get(p.token);
    if(pending?.w===w)p.error?pending.ack.reject(Object.assign(Error(p.error),{failedSids:p.failedSids})):pending.ack.resolve();
    return;
  }
  const hermes=[p.id,p.sid].some(id=>typeof id==='string'&&id.startsWith('hermes:'));
  if((hermes||[p.id,p.sid].some(isLegacy)) && ['connect','workerControl','rpc','enterNativeMode','deleteSession','move','forkConversation','applyRewind','previewRewind','pluginReload','changeApproval','fuseControl'].includes(method))throw Error(hermes?'Hermes 历史仅供查看':'原版 OMP 历史仅供查看');
  if(method==='forceWorker')throw Error('强制关闭需要主进程二次确认');
  if(desktopPlan.stopping&&['workerControl','termOpen','termInput','enterNativeMode','connect','forkConversation','pop','pluginReload','changeApproval','rpc','desktopAction','shutdown'].includes(method))throw Error('正在关闭会话，请稍候');
  if(exiting||drainingViews)throw Error('桌面端正在退出，请稍候');
  if(deletion.busy&&[p.id,p.sid,p.tab?.sessionId,p.cmd?.sessionId].some(deletion.has)&&
    ['workerControl','termOpen','connect','enterNativeMode','move','pop','pluginReload','changeApproval','rpc','forkConversation','release','fuseControl'].includes(method))throw Error('正在删除此对话，请稍候');
  switch(method){
    case 'confirmAction':{
      const {label,message,detail=''}=p;
      if(!label||!message||![label,message,detail].every(v=>typeof v==='string'))throw Error('无效的确认内容');
      const result=await dialog.showMessageBox(w,{title:displayName,type:'warning',message,detail,
        buttons:['取消',label],defaultId:1,cancelId:0,noLink:true});
      return result.response===1;
    }
    case 'optimizeConversationStorage':
      if(!standalone)throw Error('优化对话数据库仅适用于独立版');
      if(desktopPlan.stopping||deletion.busy)throw Error('正在关闭或删除会话，请稍后重试');
      try{return await call(method);}
      catch(error){
        if(error.message==='未知操作 optimizeConversationStorage')throw Error('当前后台版本不支持优化。请等待任务结束，在设置的「运行状态」中退出空闲后台后重新打开。');
        throw error;
      }
    case 'storageScan':case 'storageCheck':case 'storageClean':case 'storageReveal':
      if(!storageManager)throw Error('存储管理仅适用于独立版');
      return storageManager[method](p);
    case 'desktopPlan':return desktopPlan.state;
    case 'cancelDesktopPlan':return desktopPlan.cancel();
    case 'clientUpdate':
      if(p.action!=='status'&&desktopPlan.state?.action==='update')throw Error('请先取消等待安装');
      return clientUpdate.run(p.action,p.version);
    case 'requestDesktopAction':
      if(p.action==='update')clientUpdate.assertReady();
      return desktopPlan.request(p.action);
    case 'agentView':return agentView(w,p);
    case 'desktopAction':return p.action==='reload'?reloadWindow(w):desktopAction(p.action);
    case 'workerControl':return processControls.run(p);
    case 'removeArchivedConversation':case 'prepareConversation':case 'prepareHistory':throw Error('仅供桌面端内部使用');
    case 'deleteSession':{
      if(w!==mainWindow||desktopPlan.state||windowReloads.size||processControls.has(p.id))throw Error('正在处理其他窗口或进程操作，请稍后重试');
      const result=await deletion.remove(p);
      try{await call('topics',{op:'forget',sid:p.id})}
      catch(error){if(error.message!=='未知操作 topics')console.warn('清理话题组成员失败',error.message)}
      return result;
    }
    case 'scheduleManage':{
      if(w!==mainWindow)throw Error('请从主窗口管理定时任务');
      const reading=p.action==='list'||p.action==='upcoming';
      if(!reading&&(desktopPlan.stopping||deletion.busy))throw Error('正在关闭或删除会话，请稍后重试');
      try{return await call(method,p)}catch(error){
        if(error.message!=='未知操作 scheduleManage')throw error;
        if(!reading)throw Error('请等任务空闲后完整重启 Forge 再管理定时任务');
        return require('./backend/schedule-readonly.cjs')(dataDir,p.action);
      }
    }
    case 'topics':{
      if(p.op==='forget'||w!==mainWindow)throw Error('请从主窗口管理话题组');
      if(!['list','get','history'].includes(p.op)&&(desktopPlan.stopping||deletion.busy))throw Error('正在关闭或删除会话，请稍后重试');
      try{return await call(method,p)}catch(error){
        if(error.message!=='未知操作 topics')throw error;
        throw Error('话题组需要新版后台，请在任务空闲后完整重启 Forge');
      }
    }
    case 'processPermissions':{
      // An older daemon can still speak protocol 2 without supporting this query.
      const [desktop,broker]=await Promise.all([require('./backend/process-permissions.cjs')(),
        call('brokerPermissions').catch(error=>{
          if(error.message!=='未知操作 brokerPermissions')console.warn('后台权限查询失败',error.message);
          return null;
        })]);
      return {desktop:{...desktop,uacDisabled:require('./backend/launch-permission.cjs').uacDisabled()},broker};
    }
    case 'rendererFault':return windowStates.get(w)?.health.fault(p);
    case 'windowLayout':{
      if(popouts.has(w))windowStates.get(w).layout=p.layout;
      return;
    }
    case 'info':{
      const reloaded=!!p.mounted&&windowReloads.has(w);
      if(p.mounted){
        clearTimeout(windowReloads.get(w));windowReloads.delete(w);
        const build=/^index-[\w-]+\.js$/.test(p.build)?p.build:'unknown';
        lifecycle('window-ready',{window:w.id,reloaded,build});
        const state=windowStates.get(w);
        state.recovering=false;
        state.health.ready(build);
        if(w===mainWindow&&!reloaded){
          process.forgeShellReady?.();
          updateMounted?.();updateMounted=undefined;
        }
      }
      return {home:os.homedir(),defaultWork:standalone?loc.work:os.homedir(),privateAgent,ompPath,dataDir,standalone,version:require('./package.json').version,reloaded,canDeleteSession:true,clientUpdates:true,
        topics:true,shellFallback:standalone?process.forgeShellFallback:undefined,
        ompResourceMigration:standalone && require('./backend/omp-resources.cjs').migrationAvailable,
        archiveSources:standalone?archiveSources():undefined};
    }
    case 'magpieSetup':
      if(!standalone)throw Error('请在独立版的设置中配置 Magpie');
      return require('./backend/magpie-setup.cjs')({root:__dirname,storage:loc.storage,home:os.homedir(),action:p.action});
    case 'commandRegistration':
      if(!standalone)throw Error('仅独立版支持命令行注册');
      return require('./backend/command-registration.cjs')({root:__dirname,dataDir,action:p.action});
    case 'profileShare':
      if(!standalone)throw Error('仅独立版支持配置分享');
      return require('./backend/profile-share.cjs')({agent:privateAgent,dataDir,request:p,call});
    case 'ompResourceMigration':{
      if(!standalone || typeof p.preview!=='boolean')throw Error('仅独立版支持安装扩展');
      return require('./backend/omp-resources.cjs').migratePrivate(legacyHistory?legacyAgent:null,privateAgent,
        {dryRun:p.preview,includeFingerprintRewrite:p.includeFingerprintRewrite===true});
    }
    case 'pluginUninstall':
      if(panels.inUse(p.path))throw Error('插件面板仍在运行，请先关闭对应面板再卸载');
      return call(method,p);
    case 'sidecars':return panels.list(p);
    case 'sessionReferences':return require('./backend/agy.cjs').sessionReferences(p);
    case 'agyList':return require('./backend/agy.cjs').agyList(p);
    case 'archiveSources':return archiveSources();
    case 'hermesList':return hermesHistory().list({sidebar:p.sidebar});
    case 'hermesRead':return hermesHistory().read({id:p.id});
    case 'hermesRecord':return hermesHistory().get({id:p.id});
    case 'fuseLinks':{
      // A desktop update can precede the daemon restart.
      try{return await call(method,p)}catch(error){if(error.message!=='未知操作 fuseLinks')throw error;}
      try{
        const {groups}=JSON.parse(await fs.promises.readFile(path.join(dataDir,'fuse-tasks.json'),'utf8'));
        return groups.map(({sid,rootSid,name,status})=>({sid,rootSid,name,status}));
      }catch(error){if(error.code==='ENOENT')return [];throw error;}
    }
    case 'continueArchive':return require('./backend/archive-copy.cjs')({call,legacyHistory,hermesHistory:hermes?hermesHistory():undefined,
      defaultWork:standalone?require('./backend/locations.cjs').work:os.homedir()},p);
    case 'legacyList':return legacyHistory?.list() ?? [];
    case 'legacySearch':return legacyHistory?.search({text:p.text}) ?? [];
    case 'promptTimes':return require('./backend/prompt-times.cjs')(p.source==='omp-legacy' ? await legacyHistory?.list() ?? [] : await call('history'),p.ids);
    case 'previewRewind':case 'applyRewind':return require('./backend/rewind.cjs')({dataDir,call},p,method==='applyRewind');
    case 'panelStart':return panels.start(w,p);
    case 'panelStop':return panels.stop(w,p.handle);
    case 'changeApproval':return changeApproval(p);
    case 'offlineHistory':{
      if(isLegacy(p.sid)){
        if(!legacyHistory)throw Error('原版 OMP 历史不可用');
        const snapshot=await legacyHistory.open(w,{id:p.sid});
        if(snapshot.historyPage)snapshot.historyPage.token='legacy:'+snapshot.historyPage.token;
        if(w.isDestroyed())legacyHistory.release(w);
        return snapshot;
      }
      // OMP can move a legacy bucket while resolving --resume, even on failure.
      let snapshot;
      try{snapshot=await historyPages.offline(w,p);}
      catch(error){
        if(error.code!=='ENOENT'&&p.file)throw error;
        const row=(await call('history')).find(s=>s.id===p.sid);
        if(!row)throw Error('找不到原对话记录，请刷新会话列表');
        snapshot=await historyPages.offline(w,{sid:p.sid,file:row.file});
      }
      if(w.isDestroyed())historyPages.release(w);
      lifecycle('history-opened',{id:p.sid?.slice(-8),messages:snapshot.messages.length,deferred:snapshot.historyPage?.before});
      return snapshot;
    }
    case 'historyPage':return isLegacy(p.token)?legacyHistory.page(w,{...p,token:p.token.slice(7)}):historyPages.page(w,p);
    case 'historyFind':return isLegacy(p.token)?legacyHistory.find(w,{...p,token:p.token.slice(7)}):historyPages.find(w,p);
    case 'releaseHistory':return isLegacy(p.token)?legacyHistory.release(w,p.token.slice(7)):historyPages.release(w,p.token);
    case 'connect':{
      if(processControls.has(p.id))throw Error('正在关闭或重启会话进程');
      if(previousWorkers.delete(p.id)){
        const existing=(await call('workers')).find(w=>w.id===p.id&&w.sid===p.sid);
        if(existing){
          const target={id:p.id,sid:p.sid,cwd:p.cwd};
          pendingApprovals.set(p.id,target);
          if(!existing.busy)await applyApproval(target);
        }
      }
      try{
        const snapshot=await connectSession(p,w);
        lifecycle('connected',{id:p.id.slice(-8),messages:snapshot.messages.length,deferred:snapshot.historyPage?.before});
        return snapshot;
      }catch(error){lifecycle('connect-failed',{id:p.id?.slice(-8)});throw error;}
    }
    case 'pluginReload':{
      lifecycle('reload-request',{id:p.id?.slice(-8)});
      try{return await call(method,p);}
      catch(error){lifecycle('reload-failed',{id:p.id?.slice(-8)});throw error;}
    }
    case 'readImageBlob':return readImageBlob(p.hash);
    case 'attachmentInfo':{
      const file=p.path;
      if(typeof file!=='string'||!path.isAbsolute(file)||/^[\\/]{2}|[\x00-\x1f<>"|?*]/.test(file)||/:/.test(file.replace(/^[a-z]:[\\/]/i,'')))throw Error('请选择本地文件');
      const stat=await fs.promises.stat(file);
      if(!stat.isFile())throw Error('请选择文件');
      return {size:stat.size,url:require('node:url').pathToFileURL(file).href};
    }
    case 'pick':{
      const multiple=p.kind==='file'&&p.multiple===true;
      const r=await dialog.showOpenDialog(w,{properties:[p.kind==='folder'?'openDirectory':'openFile',...(multiple?['multiSelections']:[])]});
      return multiple?r.filePaths:r.filePaths[0]||null;
    }
    case 'probeReferences':return require('./backend/reference.cjs').probe(p);
    case 'path':{
      if(p.reference&&p.resource==='local'&&process.env.FORGE_SQL_PRIMARY==='1'&&p.file&&!fs.existsSync(p.file)){
        const record=(await call('history')).find(r=>r.file===p.file);
        if(record)await call('prepareConversation',{id:record.id});
      }
      return p.reference?require('./backend/reference.cjs')(p,params=>fileAction(w,params)):fileAction(w,p);
    }
    case 'windowTheme':w.setTitleBarOverlay(overlay(p.dark));return;
    case 'previewSound':{
      if(!validSound(p))throw Error('无效的试听参数');
      return playSound(p,w);
    }
    case 'desktopOptions':return getOptions();
    case 'setDesktopOption':return setOptions(p);
    case 'ompSettings':return ompSettings.list();
    case 'monitorThumbnail':return require('./backend/monitor-thumbnail.cjs')(p);
    case 'setOmpSetting':return ompSettings.set(p);
    case 'workers':{
      const workers=await call('workers');busyWorkers.clear();
      replies.snapshot(workers);
      for(const worker of workers)if(worker.busy)busyWorkers.add(worker.id);
      syncPower();return workers;
    }
    case 'pop':windowFor(p);return;
    case 'plugins':return plugins();
    case 'gestures':return gestures;
    case 'setGestures':gestures=!!p.enabled;fs.writeFileSync(gestureFile,JSON.stringify(gestures));send({type:'gestures',enabled:gestures});return;
    case 'setPlugins':{
      if(!Array.isArray(p.list)||p.list.some(v=>!v.name||!http(v.url)||!new URL(v.url).hostname))throw Error('请填写名称及完整的 http 或 https 地址');
      fs.mkdirSync(dataDir,{recursive:true});fs.writeFileSync(pluginFile(),JSON.stringify(p.list));send({type:'plugins'});return;
    }
    case 'shutdown':return desktopAction('quitAll');
    default:return call(method,p);
  }
});
let drainingViews=false;
if(!app.requestSingleInstanceLock())app.quit();else{
  lifecycle('start',{parent:process.ppid});
  app.on('before-quit',event=>{
    if(drainingViews)return;
    for(const w of windows)releaseAgentViews(w);
    const pending=[];
    for(const subscription of agentSubscriptions.values())if(subscription.pending)pending.push(subscription.pending);
    if(!pending.length)return;
    event.preventDefault();
    drainingViews=true;
    // Do not hang desktop exit if a surviving worker is unresponsive.
    let timer;
    const timeout=new Promise(resolve=>{timer=setTimeout(resolve,2000);});
    Promise.race([Promise.allSettled(pending),timeout]).then(()=>{clearTimeout(timer);app.quit();});
  });
  app.on('quit',(_,code)=>{
    try{clientUpdate.close()}catch(error){lifecycle('update-cleanup-failed',{code:error.code})}
    lifecycle('quit',{code});
  });
  app.on('child-process-gone',(_,details)=>lifecycle('child-gone',{kind:details.type,reason:details.reason,code:details.exitCode}));
  // Electron's default listener opens a modal error box when it is the only
  // handler. Keep the diagnostic local, including when the desktop is hidden.
  process.on('uncaughtException',error=>lifecycle('exception',{
    kind:/^[A-Za-z]{1,40}Error$/.test(error?.name)?error.name:'Error',
    code:/^[A-Z][A-Z0-9_]{1,48}$/.test(error?.code)?error.code:undefined
  }));
  app.on('second-instance',showMain);
  app.whenReady().then(async()=>{
    Menu.setApplicationMenu(null);
    const partitions=path.join(app.getPath('sessionData'),'Partitions');
    const oldBrowser=path.join(partitions,'orbit-web'),browser=path.join(partitions,'forge-web');
    if(fs.existsSync(oldBrowser)&&!fs.existsSync(browser)){
      try{fs.renameSync(oldBrowser,browser)}catch(error){lifecycle('browser-migration-failed',{code:error.code})}
    }
    try{
      // Existing brokers keep their launch defaults until restarted. Persist this
      // installation's choice once, leaving explicit project/session policies intact.
      const {legacy}=await call('brokerStatus');
      if(!legacy){
        const migrateApproval=!(await call('scopeGet')).global.approvalMode;
        if(migrateApproval){
          const approvalMode=require('./package.json').forgeChannel==='release'?'always-ask':'yolo';
          await call('scopeUpdate',{scope:'global',patch:{approvalMode}});
        }
        // Reclaim subscriptions left behind by an older desktop or a crash.
        for(const {id} of await call('workers')){
          syncAgentSubscription(id);
          if(migrateApproval)previousWorkers.add(id);
        }
      }
    }catch(e){console.warn('读取审批设置失败',e.message)}
    mainWindow=windowFor();syncTray().catch(console.error);
  });
  app.on('window-all-closed',()=>{if(!tray)app.quit();});
}
