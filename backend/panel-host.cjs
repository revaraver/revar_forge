'use strict';
const {app,session,protocol,dialog}=require('electron');
const {fork}=require('node:child_process');
const {randomUUID,createHash}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {pluginEnv}=require('./plugin-paths.cjs');
const {comfyRoot,comfyPort}=require('./monitor-library.cjs');

const scheme='forge-panel',partition='forge-sidecars';
protocol.registerSchemesAsPrivileged([{scheme,privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true,stream:true}}]);
const policy="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob: data:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
function failure(message,status=500){return Response.json({error:message},{status})}
function monitorEnvironment({entry,dataDir}){
  if(entry.pluginId!=='local-comfyui')return {};
  const env={FORGE_COMFY_DATA_DIR:path.join(dataDir,'plugin-data','local-comfyui'),FORGE_COMFY_PORT:String(comfyPort())};
  const root=comfyRoot();
  if(root)env.FORGE_COMFY_ROOT=root;
  if(process.env.FORGE_COMFY_GUARD)env.FORGE_COMFY_GUARD=process.env.FORGE_COMFY_GUARD;
  return env;
}
function fingerprint(entry){
  return createHash('sha256').update(entry.file).update(JSON.stringify(entry.args)).update(fs.readFileSync(entry.file)).digest('hex');
}
function run(panel){
  const {entry,sid,cwd}=panel;
  const env={};
  for(const key of ['Path','SystemRoot','TEMP','TMP','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','ProgramFiles','ProgramFiles(x86)','ProgramData','ComSpec','PATHEXT'])if(process.env[key])env[key]=process.env[key];
  if(!process.env.FORGE_PRIVATE_ROOT&&process.env.ANTIGRAVITY_GEMINI_DIR)env.ANTIGRAVITY_GEMINI_DIR=process.env.ANTIGRAVITY_GEMINI_DIR;
  Object.assign(env,{COMFY_SESSION_ID:sid,COMFY_WORKSPACE:cwd,FORGE_PANEL:entry.pluginId+'/'+entry.sidecarId,FORGE_SESSION_ID:sid,FORGE_WORKSPACE:cwd},pluginEnv(entry.paths));
  const proc=fork(path.join(__dirname,'panel-worker.mjs'),[entry.file,...entry.args],{
    execPath:process.env.FORGE_NODE||'node',execArgv:[],cwd:entry.paths.work||path.dirname(entry.file),windowsHide:true,
    stdio:['ignore','ignore','pipe','ipc'],serialization:'advanced',env:{...env,...monitorEnvironment(panel)}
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
  const opened=new Map(),trustFile=path.join(dataDir,'trusted-panels.json');
  let guest;
  async function trust(w,entry){
    const key=fingerprint(entry);
    const trusted=()=>fs.existsSync(trustFile)?JSON.parse(fs.readFileSync(trustFile,'utf8')):{};
    if(trusted()[entry.file]===key)return key;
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
      if(panel.entry.pluginId==='local-comfyui'&&['/api/free-vram','/api/start-comfy','/api/action'].includes(path)){
        const free=path==='/api/free-vram'||data.action==='free';
        const {response}=await dialog.showMessageBox(panel.w,{message:free?'卸载 ComfyUI 模型并释放显存？':'启动 ComfyUI 服务？',buttons:['取消','确定'],defaultId:1,cancelId:0});
        if(!response||panel.stopped)return failure('操作已取消',403);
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
    if(!panel||panel.w!==w)return;
    opened.delete(handle);panel.stopped=true;
    w.removeListener('closed',panel.close);
    if(!w.isDestroyed())w.webContents.removeListener('did-start-navigation',panel.navigate);
    panel.proc?.kill();
  }
  async function start(w,p){
    const find=()=>list({id:p.id,sid:p.sid,cwd:p.cwd,projectId:p.projectId}).find(x=>x.enabled&&x.dynamic&&x.pluginId===p.pluginId&&x.sidecarId===p.sidecarId);
    const entry=find();
    if(!entry)throw Error('请在插件管理中启用此面板');
    const view=entry.views.find(v=>v.path===(p.page||entry.views[0].path));
    if(!view)throw Error('插件未声明此视图');
    const key=await trust(w,entry);
    const unchanged=()=>{
      const current=find();
      return current?.file===entry.file&&JSON.stringify(current.paths)===JSON.stringify(entry.paths)&&fingerprint(current)===key;
    };
    if(w.isDestroyed()||!unchanged())throw Error('面板配置已变更');
    if(!guest){
      guest=session.fromPartition(partition);
      guest.setPermissionCheckHandler(()=>false);guest.setPermissionRequestHandler((_,__,answer)=>answer(false));
      guest.on('will-download',event=>event.preventDefault());guest.protocol.handle(scheme,serve);
    }
    const handle=randomUUID(),cwd=p.cwd||'',sid=p.sid||p.id;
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
    const panel={w,entry,sid,cwd,dataDir,handle,url:url.href,close:()=>stop(w,handle),navigate:(_e,_url,inPlace,main)=>{if(main&&!inPlace)stop(w,handle)}};
    opened.set(handle,panel);w.once('closed',panel.close);w.webContents.on('did-start-navigation',panel.navigate);
    let restarted=false;
    panel.exited=async error=>{
      if(entry.restart&&!restarted&&!w.isDestroyed()){
        restarted=true;
        try{
          if(unchanged()){await run(panel);if(!panel.stopped)w.webContents.send('forge-event',{type:'panelRestart',handle});return}
        }catch(e){error=e}
      }
      panel.close();if(!w.isDestroyed())w.webContents.send('forge-event',{type:'panelExit',handle,error:error.message});
    };
    try{await run(panel)}catch(e){panel.close();throw e}
    return {handle,partition,url:url.href,paths:entry.paths};
  }
  app.on('before-quit',()=>{for(const panel of opened.values())panel.close()});
  function inUse(dir){
    return typeof dir==='string'&&path.isAbsolute(dir)&&[...opened.values()].some(panel=>!path.relative(dir,panel.entry.sourcePath));
  }
  return {list,start,stop,inUse,isGuest:wc=>!!guest&&wc.session===guest,accepts(w,params){
    if(params.partition!==partition||!params.src.startsWith(scheme+'://'))return false;
    const panel=opened.get(new URL(params.src).hostname);
    return panel?.w===w&&panel.url===params.src;
  }};
};
