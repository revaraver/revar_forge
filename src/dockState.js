export const overview={key:'overview',kind:'overview'}
export const DOCK_VERSION=2

const monitorKey='sidecar:local-comfyui:comfy_monitor'
export function monitorTab(tab){
  if(tab?.kind!=='monitor'||(tab.pluginId&&tab.pluginId!=='local-comfyui'))return tab
  if(tab.compact&&tab.key!=='monitor:compact')return tab // Native fallback without a dynamic entry.
  return {...tab,kind:'sidecar',compact:false,key:monitorKey,pluginId:'local-comfyui',sidecarId:'comfy_monitor',title:'ComfyUI Monitor'}
}

export function hydrateDock(raw,{pop,recoveredLayout}={}){
  if(pop){
    // The original pop-out tab may have been closed. Only use it for a fresh window.
    if(recoveredLayout?.tabs?.length)return {...hydrateDock(recoveredLayout),show:true,reveal:undefined}
    const tab=monitorTab(pop.tab||overview)
    return {tabs:[tab],key:tab.key,show:true,width:pop.width||460,reveal:undefined,full:false}
  }
  let stored=raw
  if(typeof raw==='string'){
    try{stored=JSON.parse(raw)}catch{stored=null}
  }
  const data=stored&&typeof stored==='object'&&!Array.isArray(stored)?stored:null
  const saved=Array.isArray(data?.tabs)&&data.tabs.length?data.tabs:[overview]
  const normalized=saved.map(monitorTab)
  const tabs=normalized.filter((t,i)=>t?.key!==monitorKey||i===normalized.findIndex(item=>item?.key===monitorKey))
  const restoredKey=key=>normalized[saved.findIndex(t=>t?.key===key)]?.key??key
  const key=restoredKey(data?.key)
  const reveal=data?.reveal&&{key:restoredKey(data.reveal.key),previous:restoredKey(data.reveal.previous)}
  const width=Number.isFinite(data?.width)&&data.width>0?data.width:460
  // Legacy stores (no version 2 marker) never auto-open: their show value came from pre-default-closed builds.
  const show=data?.version===DOCK_VERSION?!!data.show:false
  return {tabs,key:tabs.some(t=>t?.key===key)?key:tabs[0].key,show,width,reveal,full:false}
}

export function dockLayout({tabs,key,show,width,reveal}){
  const cleanTabs=Array.isArray(tabs)?tabs.map(({review,...rest})=>rest):tabs
  return {version:DOCK_VERSION,tabs:cleanTabs,key,show:!!show,width,reveal}
}

export function serializeDock(state){
  return JSON.stringify(dockLayout(state))
}

export function setDockVisibility(state,show){
  return {...state,show,full:false,reveal:undefined}
}

export function openDockTab(state,tab,{reveal=true}={}){
  let {tabs}=state
  if(!tabs.some(t=>t.key===tab.key))tabs=[...tabs,tab]
  else if(['file','monitor','sidecar'].includes(tab.kind)||tab.key==='browser:diff-review'||tab.review)tabs=tabs.map(t=>t.key===tab.key?{...t,...tab}:t)
  // Quiet opens register/update the tab without expanding the dock or touching reveal state.
  if(!reveal)return {...state,tabs,key:tab.key}
  let nextReveal=state.reveal
  // Only the tab that revealed a hidden dock owns the return to its previous view.
  if(!state.show)nextReveal={key:tab.key,previous:state.key}
  return {...state,tabs,key:tab.key,show:true,reveal:nextReveal}
}

export function withoutConversation(layout,id){
  let next=layout
  for(const tab of layout.tabs||[])if(tab.kind==='chat'&&tab.sessionId===id)next=closeDockTab(next,tab.key)
  return next
}

export function closeDockTab(state,key){
  const index=state.tabs.findIndex(t=>t.key===key)
  if(index<0)return state
  const tabs=state.tabs.filter(t=>t.key!==key)
  if(!tabs.length)return setDockVisibility({...state,tabs:[overview],key:overview.key},false)
  const hide=state.reveal?.key===key
  let active=state.key
  if(active===key){
    const previous=hide&&tabs.find(t=>t.key===state.reveal.previous)
    active=(previous||tabs[Math.max(0,index-1)]).key
  }
  const next={...state,tabs,key:active}
  return hide?setDockVisibility(next,false):next
}
