import React,{useEffect,useLayoutEffect,useRef,useState} from 'react'
import {ChevronDown,ChevronRight,ExternalLink,Network,Puzzle,RefreshCw,Settings2} from 'lucide-react'
import './plugin-panels.css'

const api=window.forge
export const memoPanelTitle='会话备忘录'
export const isMemoPanel=entry=>entry.kind==='memo'&&entry.pluginId==='builtin/memo'&&entry.sidecarId==='memo_panel'
export function panelTab(entry,view=entry.views?.[0]){
  // Let Dock use the same key as the overview and archive shortcuts.
  if(isMemoPanel(entry))return {kind:'memo'}
  const {kind,pluginId,sidecarId,title}=entry
  const suffix=view&&view.path!=='/'?':'+view.path:''
  return {kind,pluginId,sidecarId,...(kind==='monitor'&&!entry.dynamic?{compact:true}:{}),title:view?.title||title,page:view?.path,key:`${kind}:${pluginId}:${sidecarId}${suffix}`}
}
export function usePluginPanels(session,sid,toast){
  const [rows,set]=useState([])
  const {id,cwd,config}=session
  useEffect(()=>{
    let alive=true
    set([])
    if(config===null)return
    // Discovery applies the native switch, including the old pathless memo setting.
    api.call('sidecars',{id,sid,cwd}).then(list=>{
      if(alive)set(list.filter(entry=>{
        if(!entry.enabled||!entry.supported)return false
        if(isMemoPanel(entry))return true
        const grant=config?.plugins?.[entry.pluginId]
        return grant?.panel===true&&(entry.pluginId!=='conversation-memo'||!!grant.path)
      }))
    }).catch(e=>{if(alive)toast(e)})
    return ()=>{alive=false}
  },[id,sid,cwd,config,toast])
  return rows
}
export function openFuseSettings(session){
  window.dispatchEvent(new CustomEvent('forge:fuse-settings',{detail:{session}}))
}
export function PluginMenu({panels,plugins,settings,open,session}){
  const [expanded,expand]=useState(false)
  const memo=panels.find(isMemoPanel)
  return <div className="forge-plugins">
    <button className="entry" aria-expanded={expanded} onClick={()=>expand(!expanded)}><Puzzle/><span>插件</span>{expanded?<ChevronDown/>:<ChevronRight/>}</button>
    {expanded&&<div className="forge-panels">
      <button type="button" className="entry" aria-haspopup="dialog" onClick={()=>openFuseSettings(session)}><Network/><span>配置 Fuse</span><ChevronRight/></button>
      {memo&&<button type="button" className="entry" data-kind="memo" title={memoPanelTitle} onClick={()=>open(panelTab(memo))}><span>{memoPanelTitle}</span><ChevronRight/></button>}
      {panels.filter(entry=>!isMemoPanel(entry)).flatMap(entry=>(entry.views?.length?entry.views:[null]).map(view=>{
        const tab=panelTab(entry,view)
        return <button key={tab.key} className="entry" title={entry.description||tab.title} onClick={()=>open(tab)}><span>{tab.title}</span><ChevronRight/></button>
      }))}
      <button className="entry" onClick={settings}><Settings2/><span>管理插件</span></button>
    </div>}
    {!!plugins.length&&<><h4>网页面板</h4>{plugins.map(p=><button key={p.url} className="entry" title={p.url} onClick={()=>open({kind:'plugin',title:p.name,url:p.url})}><span>{p.name}</span><ExternalLink/></button>)}</>}
  </div>
}

export function useToolPanel({session,pop,readonly},panels,open){
  useEffect(()=>{
    if(pop||readonly||!panels.some(panel=>panel.tools?.length))return
    const shown=new Set()
    return api.on(event=>{
      if(event.id!==session.id||event.type!=='rpc')return
      const f=event.frame
      if(f.type==='agent_end'){shown.clear();return}
      if(f.type!=='tool_execution_start')return
      const name=f.toolName==='bash' ? /^\s*((?:mcp__)?[\w-]*comfy_[\w-]+)/.exec(f.args?.command||'')?.[1]||'' : f.toolName||''
      for(const panel of panels){
        const combined=panel.pluginId==='local-comfyui'&&panel.sidecarId==='comfy_monitor'&&panel.tools?.length&&
          /^(?:local-comfyui_comfy_|mcp__local-comfyui_{1,2}comfy_)/.test(name)
        if(shown.has(panel.pluginId)||(!combined&&!panel.tools?.some(prefix=>name.startsWith(prefix))))continue
        if(name.endsWith('gpu_control')&&!['set_gallery_dirs','set_gallery_dir'].includes(f.args?.action))continue
        shown.add(panel.pluginId)
        open({...panelTab(panel),linkedSession:f.args?.session_id,view:'gallery',viewRequest:f.toolCallId},{reveal:false})
      }
    })
  },[session.id,panels,readonly,pop,open])
}

export function Sidecar({session,sid,tab,visible}){
  const [attempt,retry]=useState(0),[host,set]=useState(null),[error,fail]=useState('')
  const {id,cwd}=session,{pluginId,sidecarId,page,linkedSession}=tab
  const view=useRef(null),lastAttempt=useRef(0)
  const loadingScope=session.config===null
  const sourcePath=session.config?.plugins?.[pluginId]?.path
  const monitor=pluginId==='local-comfyui'&&sidecarId==='comfy_monitor'
  const projectName=monitor&&session.projectPath?.at(-1)
  const title=monitor&&(session.title?.trim()||session.preview?.trim()||'新对话')
  useEffect(()=>{
    let alive=true,handle
    set(null);fail('')
    // Wait for the source path before claiming a worker. A second mount would stop it.
    if(loadingScope)return
    const manual=attempt!==lastAttempt.current
    lastAttempt.current=attempt
    const stop=()=>{
      // The window boundary commits before passive cleanups, ahead of recovery IPC.
      if(document.querySelector('#root > [data-forge-window-fault="react"]'))return
      api.call('panelStop',{handle}).catch(()=>console.warn('停止面板失败'))
    }
    api.call('panelStart',{id,sid,cwd,pluginId,sidecarId,page,linkedSession,manual}).then(result=>{
      handle=result.handle
      if(!alive)stop();else set(result)
    },e=>{if(alive)fail(e.message)})
    const off=api.on(e=>{
      if(!handle||handle!==e.handle)return
      if(e.type==='panelExit')fail(e.error)
      if(e.type==='panelRestart')view.current?.reload()
    })
    return ()=>{alive=false;off();if(handle)stop()}
  },[id,cwd,sid,pluginId,sidecarId,page,linkedSession,sourcePath,loadingScope,attempt])
  useLayoutEffect(()=>{
    const wc=view.current,root=document.documentElement
    if(!wc)return
    function syncTheme(){
      if(wc.isConnected)wc.send('forge-theme',root.dataset.theme||'system').catch(e=>{if(wc.isConnected)console.warn('面板主题同步失败',e)})
    }
    const observer=new MutationObserver(syncTheme)
    function ready(){
      observer.observe(root,{attributeFilter:['data-theme']})
      syncTheme()
    }
    wc.addEventListener('dom-ready',ready)
    return ()=>{observer.disconnect();wc.removeEventListener('dom-ready',ready)}
  },[host,error])
  useEffect(()=>{
    const wc=view.current
    if(!wc||!host)return
    function failed(e){if(e.isMainFrame&&e.errorCode!==-3)fail(e.errorDescription)}
    function crashed(){fail('面板进程已退出')}
    function focus(){
      wc.dataset.ready='true'
      if(monitor&&wc.isConnected)wc.send('forge-monitor-title',title).catch(e=>{if(wc.isConnected)fail(e.message)})
      if(visible&&tab.view&&wc.isConnected)wc.send('forge-view',tab.view).catch(e=>{if(wc.isConnected)fail(e.message)})
    }
    wc.addEventListener('did-fail-load',failed);wc.addEventListener('render-process-gone',crashed);wc.addEventListener('dom-ready',focus)
    if(wc.getAttribute('data-ready'))focus()
    return ()=>{wc.removeEventListener('did-fail-load',failed);wc.removeEventListener('render-process-gone',crashed);wc.removeEventListener('dom-ready',focus)}
  },[host,visible,tab.view,tab.viewRequest,monitor,title])
  return <section className="forge-sidecar">
    <header><span title={monitor ? [projectName,title].filter(Boolean).join(' · ') : cwd}>{projectName||cwd?.split(/[\\/]/).at(-1)} · {title||session.title}</span>
      <button className="icon" title="重新载入插件" onClick={()=>retry(n=>n+1)}><RefreshCw/></button>
    </header>
    {error?<div className="center">{error}<button onClick={()=>retry(n=>n+1)}>重新打开</button></div>:host?<webview key={host.handle} ref={view} partition={host.partition} src={host.url}/>:<div className="center">正在打开插件…</div>}
  </section>
}
