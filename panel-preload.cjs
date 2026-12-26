'use strict';
const {contextBridge,ipcRenderer}=require('electron');
// The page uses native fetch/Response objects. No desktop IPC is exposed to the panel.
contextBridge.executeInMainWorld({func:()=>{
  const query=new URLSearchParams(location.search),conversationId=query.get('conversationId'),uri=query.get('workspaceUri');
  const workspace=uri?[uri]:[];
  window.sidecar=Object.freeze({conversationId,fetch:(...args)=>window.fetch(...args),
    getWorkspaceUris:async()=>workspace.slice(),onWorkspaceChange(listener){
      const update=()=>listener(workspace.slice());window.addEventListener('pageshow',update);
      return ()=>window.removeEventListener('pageshow',update);
    }});
  if(query.has('monitor')){
    localStorage.setItem('cm_gallery_scope_'+conversationId,'session');
    localStorage.setItem('cm_selected_session_'+conversationId,query.get('selectedSession')||conversationId);
  }
}});
ipcRenderer.on('forge-theme',(_,theme)=>{
  if(theme==='dark'||theme==='light'||theme==='system')document.documentElement.dataset.forgeTheme=theme;
});
// The visible Forge title can be a local rename, newer than the saved journal.
ipcRenderer.on('forge-monitor-title',(_,title)=>{
  if(new URLSearchParams(location.search).has('monitor')&&typeof title==='string'){
    document.documentElement.dataset.forgeTitle=title;
  }
});
ipcRenderer.on('forge-view',(_,view)=>{
  if(!new URLSearchParams(location.search).has('monitor'))return;
  const target={gallery:'galleryDirBar',history:'historyStreamList'}[view];
  if(!target){window.scrollTo(0,0);return}
  if(view==='history'){
    const list=document.getElementById(target);
    if(list?.classList.contains('is-collapsed'))document.getElementById('toggleHistoryBtn')?.click();
  }
  document.getElementById(target)?.scrollIntoView({block:'start'});
});
