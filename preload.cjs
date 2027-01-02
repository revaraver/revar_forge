'use strict';
const {contextBridge,ipcRenderer,webUtils}=require('electron');
const subscribers=new Set();
ipcRenderer.on('forge-window-probe',(_,ticket)=>{
  const root=document.getElementById('root');
  const status=document.hidden?'hidden':!root?.firstElementChild?'empty':
    root.firstElementChild.matches('[data-forge-window-fault="react"]')?'react':'paint';
  ipcRenderer.send('forge-window-pulse',ticket,status);
});
function deliver(event){for(const fn of subscribers)fn(event);}
let gestures=true,held=false,used=false,lastRight=0,bypassUntil=0;
ipcRenderer.on('forge-event',(_,event)=>{
  if(event.type==='gestures')gestures=event.enabled;
  else deliver(event);
});
ipcRenderer.invoke('forge-call','gestures').then(enabled=>{gestures=enabled;});
function absorb(e){e.preventDefault();e.stopImmediatePropagation();}
function shortcut(e,action){absorb(e);deliver({type:'shortcut',action});}
window.addEventListener('keydown',e=>{
  if(!e.ctrlKey||e.isComposing)return;
  const action=e.altKey?(e.code==='KeyO'?'overview':null):({Tab:e.shiftKey?'prev':'next',KeyT:'newTab',KeyW:'close',KeyB:e.shiftKey?'panel':'sidebar'})[e.code];
  if(action)shortcut(e,action);
},true);
window.addEventListener('mousedown',e=>{
  if(!gestures)return;
  if(e.button===2){
    const now=Date.now();if(now-lastRight<350&&!used)bypassUntil=now+3000;
    lastRight=now;held=now>=bypassUntil;used=false;
  }else if(held&&e.button===0){used=true;shortcut(e,'close');}
},true);
window.addEventListener('wheel',e=>{
  if(!held||!e.deltaY)return;
  used=true;shortcut(e,e.deltaY<0?'prev':'next');
},{capture:true,passive:false});
window.addEventListener('mouseup',e=>{if(e.button===2)held=false;},true);
window.addEventListener('contextmenu',e=>{if(used){absorb(e);used=false;lastRight=0;}},true);
window.addEventListener('click',e=>{if(held&&used)absorb(e);},true);
window.addEventListener('blur',()=>{held=false;used=false;});
contextBridge.exposeInMainWorld('forge',{
  restoreWindow:()=>ipcRenderer.invoke('forge-window-state'),
  call:(method,params={})=>ipcRenderer.invoke('forge-call',method,params),
  filePath:file=>webUtils.getPathForFile(file),
  on(fn){subscribers.add(fn);return ()=>subscribers.delete(fn);},
  emit:event=>ipcRenderer.send('forge-broadcast',event)
});
