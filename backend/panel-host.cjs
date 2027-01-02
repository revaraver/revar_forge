'use strict';
const {app,session,protocol,dialog}=require('electron');
const {fork}=require('node:child_process');
const {randomUUID,createHash}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {pluginEnv}=require('./plugin-paths.cjs');
const {comfyPort}=require('./monitor-library.cjs');

const scheme='forge-panel',partition='forge-sidecars';
protocol.registerSchemesAsPrivileged([{scheme,privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true,stream:true}}]);
const policy="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob: data:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
function failure(message,status=500){return Response.json({error:message},{status})}
function fingerprint(entry){
  return createHash('sha256').update(entry.file).update(JSON.stringify(entry.args)).update(fs.readFileSync(entry.file)).digest('hex');
}
function run(panel){
  const {entry,sid,cwd}=panel;
  const env={};
  for(const key of ['Path','SystemRoot','TEMP','TMP','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','ProgramFiles','ProgramFiles(x86)','ProgramData','ComSpec','PATHEXT'])if(process.env[key])env[key]=process.env[key];
  if(!process.env.FORGE_PRIVATE_ROOT&&process.env.ANTIGRAVITY_GEMINI_DIR)env.ANTIGRAVITY_GEMINI_DIR=process.env.ANTIGRAVITY_GEMINI_DIR;
  const monitor=entry.pluginId==='local-comfyui'&&entry.tools;
  const projects=entry.pluginId==='project-archive'&&!path.relative(entry.sourcePath,path.join(panel.dataDir,'plugins',entry.pluginId));
  Object.assign(env,{COMFY_SESSION_ID:sid,COMFY_WORKSPACE:cwd,FORGE_PANEL:entry.pluginId+'/'+entry.sidecarId,FORGE_SESSION_ID:sid,FORGE_WORKSPACE:cwd},pluginEnv(entry.paths,monitor||projects?entry.pluginId:undefined));
  if(monitor)env.FORGE_COMFY_DATA_DIR=path.join(panel.dataDir,'plugin-data','local-comfyui');
  const proc=fork(path.join(__dirname,'panel-worker.mjs'),[entry.file,...entry.args],{
    execPath:process.env.FORGE_NODE||'node',execArgv:[],cwd:entry.paths.work||path.dirname(entry.file),windowsHide:true,
    stdio:['ignore','ignore','pipe','ipc'],serialization:'advanced',env
  });
  const pending=new Map();let seq=0,stderr='',ready=false;
  panel.proc=proc;
  proc.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-1500)});
  return new Promise((resolve,reject)=>{
    const startup=setTimeout(()=>{stderr='插件未在 15 秒内启动';proc.kill()},15000);
    function died(reason){
      clearTimeout(startup);
      const error=new Error(reason||stderr||'插件已退出');
      for(const finish of pending.values())finish(failure(error.message,503));
      if(!ready)reject(error);
      else if(!panel.stopped)panel.exited(error);
    }
    proc.once('error',e=>{stderr=e.message});
    proc.once('close',()=>died(stderr));
    proc.on('message',msg=>{
      if(msg.error&&!ready){stderr=msg.error;proc.kill();return}
      if(msg.ready){clearTimeout(startup);ready=true;resolve();return}
      pending.get(msg.id)?.(msg);
    });
    panel.request=payload=>new Promise(done=>{
      const id=++seq;
      const timer=setTimeout(()=>finish(failure('插件响应超时',504)),30000);
      function finish(value){clearTimeout(timer);pending.delete(id);done(value)}
      pending.set(id,finish);
      if(!proc.connected)return finish(failure('插件连接已关闭',503));
      proc.send({id,...payload},error=>{if(error)finish(failure(error.message,503))});
    });
  });
}
module.exports=function({dataDir,call}){
  const {sidecars:list}=require('./sidecars.cjs')({dataDir,call});
  const opened=new Map(),windows=new Map(),trustFile=path.join(dataDir,'trusted-panels.json');
  const trusted=()=>fs.existsSync(trustFile)?JSON.parse(fs.readFileSync(trustFile,'utf8')):{};
  let guest;
  async function trust(w,entry,allowPrompt){
    const key=fingerprint(entry);
    if(trusted()[entry.file]===key)return key;
    if(!allowPrompt)throw Error('此插件版本未经信任，请手动重新打开');
    const {response}=await dialog.showMessageBox(w,{type:'question',message:`信任「${entry.title}」并打开面板？`,
      detail:`此插件将在本机运行 Node.js，可读写文件和启动程序。入口更新后会再次询问。\n${entry.file}`,
      buttons:['取消','信任并打开'],defaultId:0,cancelId:0});
    if(!response||key!==fingerprint(entry))throw Error('尚未信任此插件版本');
    fs.writeFileSync(trustFile,JSON.stringify({...trusted(),[entry.file]:key}));return key;
  }
  async function serve(req){
    const url=new URL(req.url),panel=opened.get(url.hostname);
    if(!panel||panel.stopped||req.headers.get('origin')&&req.headers.get('origin')!==`${scheme}://${url.hostname}`)return failure('面板已关闭',403);
    const method=req.method,path=url.pathname;
    // The host API is already in the isolated webview preload, before any page scripts.
    if(path==='/preload.js')return new Response(null,{status:204,headers:{'Content-Type':'text/javascript'}});
    if(!['GET','POST','PUT','DELETE','PATCH'].includes(method))return failure('不支持的请求',405);
    try{
      const data=Object.fromEntries(url.searchParams);
      if(method!=='GET'){
        const body=await req.text();
        if(body)Object.assign(data,req.headers.get('content-type')?.includes('form-urlencoded')?Object.fromEntries(new URLSearchParams(body)):JSON.parse(body));
      }
      if(opened.get(url.hostname)!==panel)return failure('面板已关闭',403);
      if(panel.entry.pluginId==='local-comfyui'&&['/api/free-vram','/api/start-comfy','/api/action'].includes(path)){
        const free=path==='/api/free-vram'||data.action==='free';
        const {response}=await dialog.showMessageBox(panel.w,{message:free?'卸载 ComfyUI 模型并释放显存？':'启动 ComfyUI 服务？',buttons:['取消','确定'],defaultId:1,cancelId:0});
        if(!response||opened.get(url.hostname)!==panel)return failure('操作已取消',403);
      }
      if(panel.entry.pluginId==='local-comfyui'&&panel.entry.sidecarId==='comfy_monitor'&&path==='/api/node-editor'&&method==='POST'){
        panel.w.webContents.send('forge-event',{type:'navigate',tab:{kind:'browser',url:'http://127.0.0.1:'+comfyPort()}});
        return Response.json({ok:true});
      }
      const result=await panel.request({method,path,data});
      if(result instanceof Response)return result;
      const headers=new Headers(result.headers);
      headers.set('Content-Security-Policy',policy);headers.set('X-Content-Type-Options','nosniff');
      headers.set('Cross-Origin-Resource-Policy','same-origin');headers.set('Referrer-Policy','no-referrer');
      if(!headers.has('cache-control'))headers.set('cache-control','no-store');
      const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range')||'');
      if(range&&Buffer.isBuffer(result.body)){
        const size=result.body.length,start=Number(range[1]),end=Math.min(size-1,range[2]?Number(range[2]):size-1);
        if(start>end)return failure('范围错误',416);
        headers.set('Content-Range',`bytes ${start}-${end}/${size}`);headers.set('Accept-Ranges','bytes');
        return new Response(result.body.subarray(start,end+1),{headers,status:206});
      }
      return new Response(result.status===204?null:result.body,{status:result.status,headers});
    }catch(e){return failure(e.message)}
  }
  function stop(w,handle){
    const panel=opened.get(handle);
    if(panel?.w===w)panel.close();
  }
  function watch(w){
    if(windows.has(w))return windows.get(w);
    const state={panels:new Set()};
    windows.set(w,state);
    function release(){
      clearTimeout(state.timer);state.timer=null;
      state.pending=false;
      for(const panel of state.panels)panel.close();
    }
    w.once('closed',()=>{release();windows.delete(w)});
    w.webContents.on('did-start-navigation',(_event,_url,inPlace,main)=>{
      if(!main||inPlace)return;
      if(state.automatic)state.automatic=false;
      else release();
    });
    w.webContents.on('did-navigate',()=>{state.automatic=state.pending=false});
    return state;
  }
  // Revoke the old document's handles immediately, even for a same-window reload.
  // The next committed document must pass discovery and trust checks again.
  function recover(oldWin,newWin=oldWin){
    const old=windows.get(oldWin);
    if(!old?.panels.size)return;
    const next=watch(newWin);
    clearTimeout(old.timer);
    if(old!==next)old.retired=true;
    for(const panel of old.panels){
      opened.delete(panel.handle);panel.handle=null;
      panel.w=newWin;next.panels.add(panel);
    }
    if(old!==next)old.panels.clear();
    next.automatic=next.pending=true;
    next.timer=setTimeout(()=>{
      next.timer=null;
      for(const panel of next.panels)if(!panel.handle)panel.close();
    },60000);
    next.timer.unref();
  }
  function createPanel(w,entry,sid,cwd,identity,key,unchanged){
    const panel={w,entry,sid,cwd,dataDir,identity,key};
    panel.close=()=>{
      opened.delete(panel.handle);panel.stopped=true;
      windows.get(panel.w).panels.delete(panel);
      panel.proc?.kill();
    };
    let restarted=false;
    panel.exited=async error=>{
      if(panel.handle&&entry.restart&&!restarted&&!panel.w.isDestroyed()){
        restarted=true;
        try{
          if(unchanged()){
            panel.ready=run(panel);await panel.ready;
            if(panel.handle&&!panel.stopped)panel.w.webContents.send('forge-event',{type:'panelRestart',handle:panel.handle});
            return;
          }
        }catch(e){error=e}
      }
      if(panel.stopped)return;
      panel.close();
      if(panel.handle&&!panel.w.isDestroyed())panel.w.webContents.send('forge-event',{type:'panelExit',handle:panel.handle,error:error.message});
    };
    windows.get(w).panels.add(panel);
    return panel;
  }
  async function start(w,p){
    if(w.isDestroyed())throw Error('窗口已关闭');
    const state=watch(w),recovery=state.timer;
    if(state.pending||state.retired)throw Error('窗口正在恢复');
    const find=()=>list({id:p.id,sid:p.sid,cwd:p.cwd,projectId:p.projectId}).find(x=>x.enabled&&x.dynamic&&x.pluginId===p.pluginId&&x.sidecarId===p.sidecarId);
    const entry=find();
    if(!entry)throw Error('请在插件管理中启用此面板');
    const view=entry.views.find(v=>v.path===(p.page||entry.views[0].path));
    if(!view)throw Error('插件未声明此视图');
    const cwd=p.cwd||'',sid=p.sid||p.id;
    const identify=item=>JSON.stringify([p.id,sid,cwd,p.projectId,p.linkedSession,item.pluginId,item.sidecarId,
      item.sourcePath,item.file,item.paths,item.restart,!!item.tools,view.path]);
    const identity=identify(entry),automatic=recovery&&p.manual!==true;
    const key=await trust(w,entry,!automatic);
    const unchanged=()=>{
      const current=find();
      return current&&identify(current)===identity&&current.views.some(v=>v.path===view.path)&&
        fingerprint(current)===key&&trusted()[current.file]===key;
    };
    if(w.isDestroyed()||state.retired||state.timer!==recovery||!unchanged())throw Error('面板配置已变更');
    let panel;
    if(recovery){
      for(const candidate of state.panels){
        if(!candidate.handle&&candidate.identity===identity&&candidate.key===key){panel=candidate;break}
      }
      if(!panel&&automatic)throw Error('没有可恢复的同配置面板，请手动重新打开');
    }
    if(!guest){
      guest=session.fromPartition(partition);
      guest.setPermissionCheckHandler(()=>false);guest.setPermissionRequestHandler((_,__,answer)=>answer(false));
      guest.on('will-download',event=>event.preventDefault());guest.protocol.handle(scheme,serve);
    }
    const handle=randomUUID();
    const url=new URL(`${scheme}://${handle}${view.path}`);
    const workspace=entry.paths.work||cwd;
    url.searchParams.set('conversationId',sid);url.searchParams.set('workspace',workspace);
    if(workspace)url.searchParams.set('workspaceUri',pathToFileURL(workspace).href);
    if(cwd)url.searchParams.set('projectCwd',cwd);
    for(const [name,dir] of Object.entries(entry.paths))url.searchParams.set(name+'Dir',dir);
    if(entry.pluginId==='local-comfyui'){
      url.searchParams.set('monitor','1');
      if(typeof p.linkedSession==='string'&&/^[\w.-]{1,160}$/.test(p.linkedSession))url.searchParams.set('selectedSession',p.linkedSession);
    }
    panel??=createPanel(w,entry,sid,cwd,identity,key,unchanged);
    panel.handle=handle;panel.url=url.href;
    opened.set(handle,panel);
    try{panel.ready??=run(panel);await panel.ready}
    catch(e){if(!panel.stopped)panel.close();throw e}
    if(panel.stopped||panel.handle!==handle)throw Error('面板已关闭或交接');
    return {handle,partition,url:url.href,paths:entry.paths};
  }
  app.on('before-quit',()=>{for(const {panels} of windows.values())for(const panel of panels)panel.close()});
  function inUse(dir){
    if(typeof dir!=='string'||!path.isAbsolute(dir))return false;
    for(const {panels} of windows.values())for(const panel of panels)if(!path.relative(dir,panel.entry.sourcePath))return true;
    return false;
  }
  return {list,start,stop,recover,inUse,isGuest:wc=>!!guest&&wc.session===guest,accepts(w,params){
    if(params.partition!==partition||!params.src.startsWith(scheme+'://'))return false;
    const panel=opened.get(new URL(params.src).hostname);
    return panel?.w===w&&panel.url===params.src;
  }};
};
