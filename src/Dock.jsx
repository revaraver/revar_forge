import {confirmAction} from './confirmAction.js'
import React,{forwardRef,useCallback,useEffect,useImperativeHandle,useRef,useState} from 'react'
import {Activity,AppWindow,ArrowUpRight,Bot,ChevronRight,Compass,FileCode2,FolderTree,GitBranch,GitCompareArrows,Globe2,Layers,Maximize2,Minimize2,NotebookPen,PanelRightClose,Plus,Puzzle,SquareTerminal,ChartPie,X} from 'lucide-react'
import Panel from './Panel.jsx'
import {useResource, useViewVisible} from './PanelTools.jsx'
import {PluginMenu, usePluginPanels, useToolPanel} from './PluginPanels.jsx'
import {closeDockTab, dockLayout, hydrateDock, monitorTab, openDockTab, overview, serializeDock, setDockVisibility, withoutConversation} from './dockState.js'
import {windowState} from './windowState.js'
const map={sidecar:[Puzzle,'插件'],monitor:[Activity,'ComfyUI Monitor'],changes:[GitCompareArrows,'修改时间线'],artifacts:[Layers,'会话产物'],service:[Activity,'项目服务'],overview:[Layers,'概览'],diff:[GitCompareArrows,'修改审阅'],files:[FolderTree,'文件'],terminal:[SquareTerminal,'终端'],browser:[Globe2,'浏览器'],memo:[NotebookPen,'会话备忘'],context:[ChartPie,'上下文'],tree:[GitBranch,'对话分支'],agent:[Bot,'子代理'],job:[Activity,'任务输出'],file:[FileCode2,'文件'],plugin:[Puzzle,'插件'],chat:[AppWindow,'会话']}
const api=window.forge
const noPanels={config:null}
function Entry({kind,label,action,extra,subtitle}){
  const Icon=map[kind][0];return <button className="entry" title={subtitle||label} onClick={action}><Icon/><span>{label||map[kind][1]}</span>{extra||<ChevronRight/>}</button>
}
function useOverviewRows(id,load,matches,enabled,toast){
  const {data,error}=useResource(id,load,matches,enabled)
  // Keep the last successful rows when a refresh fails and report the error via toast.
  const last=useRef()
  useEffect(()=>{
    if(data)last.current={id,data}
    if(error)toast(error)
  },[id,data,error,toast])
  return data??(last.current?.id===id?last.current.data:[])
}
function Overview({session,connected,readonly,visible,openTab,plugins,panels,archive,settings,toast}){
  const id=session.id
  const enabled=useViewVisible(visible&&!!connected&&!readonly)
  const jobs=useOverviewRows(id,()=>api.call('jobs',{id,summary:true}),
    e=>e.id===id&&e.type==='jobs',enabled,toast)
  const agents=useOverviewRows(id,async()=>{
    const result=await api.call('rpc',{id,cmd:{type:'get_subagents'}})
    return Array.isArray(result)?result:result?.subagents||[]
  },e=>e.id===id&&e.type==='rpc'&&e.frame.type==='subagent_lifecycle',enabled,toast)
  const row=k=><Entry key={k} kind={k} action={()=>openTab({kind:k})}/>
  return <section className="overview">
    {session.cwd&&['diff','files'].map(row)}
    {session.cwd&&session.source!=='hermes'&&<>{row('terminal')}<Entry kind="terminal" label="OMP 命令行" subtitle="在本项目中打开独立的 OMP 终端会话" action={()=>openTab({kind:'terminal',key:'cli-'+crypto.randomUUID(),title:'OMP 命令行'})}/></>}
    {row('browser')}{session.cwd&&session.source!=='hermes'&&row('service')}
    <PluginMenu {...{panels,plugins,settings}} open={openTab}/>
    {!readonly&&<><div className="division"/> {['context','tree'].map(row)}
      <h4>执行进度</h4>{row('agent')}
      {agents.slice(0,6).map(a=><Entry key={a.subagentId||a.id} kind="agent" label={a.subagentId||a.id} extra={<small>{a.status}</small>} action={()=>openTab({kind:'agent',agentId:a.subagentId||a.id,title:a.subagentId||a.id})}/>)}
      {row('job')}{jobs.slice(0,5).map(j=><Entry key={j.jobId} kind="job" label={j.title} extra={<small>{j.status==='running'?(j.percent==null?'运行中':j.percent+'%'):['failed','error'].includes(j.status)?'失败':j.status==='cancelled'?'已取消':'完成'}</small>} action={()=>openTab({kind:'job',jobId:j.jobId,title:j.title})}/>)}</>}
    {!!archive?.artifacts?.length&&<><h4>会话产物</h4>{archive.artifacts.slice(0,8).map(a=><Entry key={a.path} kind="file" label={a.name} subtitle={a.path} action={()=>openTab({kind:'file',path:a.path,title:a.name})}/>)}</>}
    {!readonly&&['changes','artifacts'].map(row)}
  </section>
}
const makeKey=t=>t.key||(['browser','terminal'].includes(t.kind)?crypto.randomUUID():[t.kind,t.path||t.agentId||t.jobId||t.serviceId||t.sessionId||t.url].join(':'))
export default forwardRef(function Dock(props,ref){
  const {session,pop,toast}=props, id=session.id, storage='forge.dock.'+id
  const [state,setDock]=useState(()=>{
    if(!pop)return hydrateDock(localStorage.getItem(storage))
    const recovered=windowState.recoveredLayout
    return hydrateDock(null,{pop:id===pop.id?pop:{},recoveredLayout:(recovered?.session?.id??pop.id)===id?recovered:null})
  })
  const {tabs,key,show:shown,reveal,full,width}=state
  const savedPopup=useRef(pop&&(windowState.recoveredLayout?.session?.id??pop.id)===id?state:null)
  const [menu,choose]=useState(false)
  const maximize=useCallback(full=>setDock(state=>state.full===full?state:{...state,full}),[])
  const hermes=session.source==='hermes'
  const panels=usePluginPanels(hermes?noPanels:session,props.sid,toast)
  const nav=useRef(),stage=useRef(),drag=useRef(),active=tabs.find(t=>t.key===key)||tabs[0]
  function popupSession(){return {id,cwd:session.cwd,sid:props.sid,title:session.title,source:session.source,file:session.file,held:session.held}}
  useEffect(()=>{
    if(!pop){localStorage.setItem(storage,serializeDock(state));return}
    // The initial layout is already in the window arguments or the host cache.
    if(savedPopup.current===state||!api.restoreWindow)return
    savedPopup.current=state
    const layout={...dockLayout(state),session:popupSession()}
    windowState.recoveredLayout=layout
    api.call('windowLayout',{layout}).catch(()=>toast('无法保存独立窗口布局'))
  },[storage,tabs,key,shown,width,reveal])
  const open=useCallback((t,options)=>{
    if(!pop&&t.kind==='agent'&&t.agentId){
      if(props.readonly||props.nativeMode)return toast('子代理对话需要桌面连接')
      const enter=()=>{maximize(false);choose(false);props.openAgent(id,t.agentId)}
      if(props.activate)props.activate().then(enter).catch(toast)
      else enter()
      return
    }
    if(t.kind==='overview')t=overview
    if(t.kind==='monitor')t=monitorTab(t)
    const tab={...t,key:makeKey(t)}
    setDock(state=>openDockTab(state,tab,options));choose(false)
  },[pop,id,props.openAgent,props.readonly,props.nativeMode,props.activate,toast,maximize])
  const toggle=useCallback(()=>{setDock(state=>setDockVisibility(state,!state.show));choose(false)},[])
  useToolPanel(props,panels,open)
  const rememberURL=useCallback((key,url)=>setDock(state=>{
    if(!state.tabs.some(t=>t.key===key&&t.url!==url))return state
    return {...state,tabs:state.tabs.map(t=>t.key===key?{...t,url}:t)}
  }),[])
  async function close(tab){
    if(pop&&tabs.length===1){window.close();return}
    if(tab.kind==='terminal'&&!hermes){
      if(!await confirmAction('关闭终端','关闭此终端及其中的进程？'))return
      await api.call('termClose',{id,key:tab.key}).catch(toast)
    }
    setDock(state=>closeDockTab(state,tab.key));choose(false)
  }
  function middleClick(e){
    if(e.button!==1||e.defaultPrevented||pop||!e.currentTarget.contains(e.target))return
    if(e.target.closest('a,button,input,textarea,select,[contenteditable],.xterm,[role="button"],[role="tab"],.resize'))return
    // Cancel Windows autoscroll on press. Only collapse on a completed middle click.
    e.preventDefault()
    if(e.type==='auxclick')toggle()
  }
  function cycle(step){
    setDock(state=>{
      const index=state.tabs.findIndex(t=>t.key===state.key),count=state.tabs.length
      return {...state,show:true,key:state.tabs[(Math.max(0,index)+step+count)%count].key}
    })
  }
  useImperativeHandle(ref,()=>({toggle,open,hide(){setDock(state=>setDockVisibility(state,false));choose(false)},current:()=>shown?active:null,
    snapshot:()=>({tabs,key,show:shown,width}),restore(layout){
      // Preserve live terminals added since the layout was saved, never restart closed ones.
      const saved=layout.tabs.filter(t=>t.kind!=='terminal'||tabs.some(a=>a.key===t.key))
      const next=saved.concat(tabs.filter(t=>t.kind==='terminal'&&!saved.some(a=>a.key===t.key)))
      if(!next.length)next.push(overview)
      setDock({tabs:next,key:next.find(t=>t.key===layout.key)?.key||next[0].key,show:layout.show,width:layout.width||460,full:false});choose(false)
    }}))
  useEffect(()=>api.on(e=>{
    if(e.type==='sessionDeleted')setDock(state=>withoutConversation(state,e.id))
    if(e.type!=='shortcut')return
    if(e.action==='panel'&&!pop)toggle()
    if(e.action==='overview')open(overview)
    if(e.action==='prev'||e.action==='next')cycle(e.action==='prev'?-1:1)
    if(e.action==='close'&&shown)close(active)
    if(e.action==='newTab'){if(!shown)setDock(state=>setDockVisibility(state,true));choose(true)}
  }),[tabs,shown,active])
  useEffect(()=>{
    const strip=nav.current.querySelector('.tabs')
    const align=()=>strip.querySelector('[aria-selected=true]')?.scrollIntoView({block:'nearest',inline:'nearest'})
    const observer=new ResizeObserver(align);observer.observe(strip);align()
    return ()=>observer.disconnect()
  },[key,shown])
  useEffect(()=>{
    function esc(e){if(e.key==='Escape'){choose(false);maximize(false)}}
    function dismiss(e){if(!nav.current?.contains(e.target))choose(false)}
    document.addEventListener('keydown',esc);document.addEventListener('pointerdown',dismiss)
    return ()=>{document.removeEventListener('keydown',esc);document.removeEventListener('pointerdown',dismiss)}
  },[])
  const isOverview=active.kind==='overview'
  function popout(){api.call('pop',{id,tab:active,session:popupSession()}).catch(toast)}
  function beginResize(e){
    if(e.button!==0)return
    const grip=e.currentTarget, dock=stage.current, start=e.clientX
    const initial=dock.getBoundingClientRect().width
    const max=Math.max(initial,dock.parentElement.clientWidth*.68)
    let frame, next=initial
    grip.setPointerCapture(e.pointerId)
    // Resize the pane at paint rate. Persist only once when the drag ends.
    const paint=()=>{frame=0;dock.style.setProperty('--dock',next+'px')}
    grip.onpointermove=ev=>{
      next=Math.min(max,Math.max(242,initial+start-ev.clientX))
      if(!frame)frame=requestAnimationFrame(paint)
    }
    grip.onlostpointercapture=()=>{
      grip.onpointermove=grip.onlostpointercapture=null
      cancelAnimationFrame(frame)
      paint();setDock(state=>({...state,width:next}))
    }
  }
  return <aside ref={stage} onMouseDown={middleClick} onAuxClick={middleClick} style={{'--dock':width+'px',display:shown?'flex':'none'}} className={'dock'+(full?' full':'')+(pop?' popped':'')}>
    {!pop&&!full&&<i className="resize" title="拖动调整工作区宽度" onPointerDown={beginResize}/>}
    <div ref={nav} className="dock-head">
      <div className="tabs" onMouseDown={e=>{if(e.button===1)e.preventDefault()}} onWheel={e=>{if(e.buttons!==2&&e.deltaY)e.currentTarget.scrollLeft+=e.deltaY}}>
      {tabs.map(t=>{const [I,name]=map[t.kind];return <div role="tab" key={t.key} aria-selected={t===active} draggable onDragStart={()=>drag.current=t} onDragOver={e=>e.preventDefault()} onDragEnd={()=>drag.current=null} onDrop={e=>{e.preventDefault();if(!drag.current)return;const next=tabs.filter(v=>v!==drag.current);next.splice(tabs.indexOf(t),0,drag.current);setDock(state=>({...state,tabs:next}))}} onClick={()=>setDock(state=>({...state,key:t.key}))} onAuxClick={e=>e.button===1&&close(t)} title={t.title||name}><I/><span>{t.title||name}</span>{t.kind!=='overview'&&<button onClick={e=>{e.stopPropagation();close(t)}}><X/></button>}</div>})}</div>
      <button title="新标签页 Ctrl+T" className="icon" onClick={()=>choose(!menu)}><Plus/></button>
      {!pop&&<>{!isOverview&&<button title="独立窗口" className="icon" onClick={popout}><ArrowUpRight/></button>}<button title="最大化 / 恢复" className="icon" onClick={()=>maximize(!full)}>{full?<Minimize2/>:<Maximize2/>}</button><button className="icon" title="收起工作面板" onClick={toggle}><PanelRightClose/></button></>}
      {menu&&<div className="tab-menu">{['overview','files','diff','terminal','browser','agent','job','tree','context','changes','artifacts']
        .filter(k=>!(hermes&&k==='terminal')&&!(!session.cwd&&['files','terminal','diff'].includes(k))&&!(props.readonly&&['tree','context','agent','job','changes','artifacts'].includes(k)))
        .map(kind=><Entry key={kind} kind={kind} action={()=>open({kind})}/>)}<PluginMenu panels={panels} plugins={props.plugins} settings={()=>{choose(false);props.settings()}} open={open}/></div>}
    </div>
    {tabs.map(t=><div key={t.key} className="dock-body" hidden={active!==t}>{t.kind==='overview'?<Overview {...props} visible={active===t&&shown} panels={panels} openTab={open}/>:<Panel {...props} tab={t} visible={active===t&&shown} openTab={open} rememberURL={rememberURL}/>}</div>)}
  </aside>
})
