import {confirmAction} from './confirmAction.js'
import {copyMathSelection} from './mathCopy.js'
import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {Anvil,PanelLeft,PanelRight,FolderOpen,ArrowUpRight,SquarePen,Clock3,Archive,RotateCw,Unplug,LockKeyhole} from 'lucide-react'
import BusyDots from './BusyDots.jsx'
import {MotionCovered} from './chatPaint.js'
import Preferences from './Preferences.jsx'
import {mountWindow} from './WindowBoundary.jsx'
import {windowState,windowStateReady} from './windowState.js'
import CommandRegistration from './CommandRegistration.jsx'
import {runWorkerAction} from './ProcessControls.jsx'
import {openDatabase,prepareDesktopExit,saveInitialDraft} from './commandDrafts.js'
import {migrateStorage} from './migrateStorage.js'
import FuseSettings from './FuseSettings.jsx'
import WindowBar,{HistoryBar} from './WindowBar.jsx'
import {TimelineToolbar} from './ChatTimeline.jsx'
import {SessionDirectory} from './ReferenceLinks.jsx'
import TaskCenter,{useActivity} from './TaskCenter.jsx'
import ScheduleCenter from './ScheduleCenter.jsx'
import TopicPanel from './TopicPanel.jsx'
import {useTopics} from './useTopics.js'
import {forgetReadingMark,useReadingVisit} from './readingMarks.js'
import {updatedTime} from './sidebarSort.mjs'
const Shell=React.lazy(()=>import('./PanelSurface.jsx').then(module=>({default:module.Shell})))
import {useNavigator,useScope,typography,CommandPanel} from './WorkspaceActions.jsx'
import {playTone} from './NotificationSounds.jsx'
import './style.css'
import Sidebar from './Sidebar.jsx'
import ScheduleDot, { ScheduleIndicators } from './ScheduleDot.jsx'
import {bindProjectKeys, loadLayout, projectCatalog, projectChoices, storageKey} from './projectCatalog.mjs'
import ContinueDialog from './ContinueDialog.jsx'
import Chat,{chats} from './Chat.jsx'
import AgentConversation,{agentPrefix} from './AgentConversation.jsx'
import ChatDialog from './ChatDialog.jsx'
import Dock from './Dock.jsx'
import {withoutConversation} from './dockState.js'
import {desktopShortcut} from './DesktopControls.jsx'
import {applyCatalogRefresh} from './modelCatalog.mjs'
const api=window.forge,call=api.call
const query=new URLSearchParams(location.search)
const get=(key,d)=>JSON.parse(localStorage.getItem('forge.'+key)??'null')??d
const put=(key,v)=>localStorage.setItem('forge.'+key,JSON.stringify(v))
const base=p=>p?.split(/[\\/]/).filter(Boolean).at(-1)||'工作区'
const clean=e=>String(e?.message||e).replace(/^Error invoking remote method '.*?': Error: /,'')
const missingModel=e=>/^Could not restore model ([^\r\n]+)$/i.exec(clean(e).trim())?.[1]

// This listener must be ready by did-finish-load, including in the tray-only
// helper where we skip mounting the app and its startup RPCs.
const storageReady=migrateStorage(openDatabase)
let preparation
async function prepareExit({token,queues}){
  if(preparation?.token!==token){
    const result=storageReady.then(()=>prepareDesktopExit(queues)).catch(error=>({error:clean(error),failedSids:queues.map(row=>row.sid)}))
    preparation={token,result}
  }
  await call('desktopExitPrepared',{token,...await preparation.result})
}
api.on(event=>{
  if(event.type==='prepareDesktopExit')return prepareExit(event)
})

function usePref(key,initial,persist=true){const [v,set]=useState(()=>get(key,initial));useEffect(()=>{if(persist)put(key,v)},[key,v,persist]);return [v,set]}
function Welcome({sourceLabel,sessions,activity,meta,topicIndex,onNew,select,toast,info,settings,sources}){
  async function create(){try{const cwd=await call('pick',{kind:'folder'});if(cwd)await onNew(cwd)}catch(e){toast(clean(e))}}
  const recent=sessions.filter(s=>s.source==='omp'&&s.file).sort((a,b)=>updatedTime(b,activity[b.id])-updatedTime(a,activity[a.id])).slice(0,5)
  return <section className="welcome"><div><div className="mark"><Anvil size={43} strokeWidth={1.45}/></div><h1>从一个项目开始</h1><p>选择工作目录，或继续本机已有的 {sourceLabel} 对话。</p>
    <div className="welcome-actions"><button className="primary" onClick={create}><FolderOpen/>打开文件夹</button></div>
    {info.standalone&&!recent.length&&<div className="welcome-guide">
      <h2>首次使用</h2>
      <p>从左侧查看历史。选择「在新对话中继续」后，Forge 会把可见文字复制到所选项目，保留原对话。</p>
      <button className="rec" onClick={()=>settings({initialPage:'general'})}><span>管理对话来源</span><small>{sources.map(([,label])=>label).join(' · ')}</small><ArrowUpRight/></button>
      <p>发送消息前，请在程序目录打开终端，运行 <code>.\fomp.cmd login</code> 登录自己的模型服务，或在配置目录中设置 <code>models.yml</code>。</p>
      <button className="rec" onClick={()=>settings({initialPage:'scopes',initialSection:'model'})}><span>选择默认模型</span><ArrowUpRight/></button>
      <button className="rec" title={info.privateAgent} onClick={()=>call('path',{action:'open',path:info.privateAgent,cwd:info.privateAgent}).catch(toast)}><span>打开模型配置目录</span><FolderOpen/></button>
      <CommandRegistration toast={toast} welcome/>
    </div>}
    {recent.length>0&&<><div className="rec-title"><Clock3/>最近对话</div>{recent.map(s=>{
      const sid=s.sid||s.id,topic=topicIndex.get(sid)
      return <button className="rec" key={s.id} onClick={()=>select(s)} data-topic={topic?.style?'':undefined} style={topic?.style} title={topic?.label}><span style={{color:meta[`session:${sid}`]?.titleColor}}>{s.title||s.preview||'未命名对话'}</span><ScheduleDot sid={sid}/>{s.held&&<LockKeyhole size={13}/>}<small>{base(s.cwd)}</small><ArrowUpRight/></button>
    })}</>}
    </div></section>
}
function ChatHost({session,onVisit,onLocateSession,onFork,toast,openTab,inherit,loaded,refresh,children,primary,reading,visible=true}){
  const config=useScope(session.source==='hermes'?undefined:session,toast)
  const {id,cwd,source,file}=session
  const [pending,pendingSet]=useState([])
  const legacy=source==='omp-legacy'
  const readonly=legacy||source==='agy'||source==='hermes'||session.held===true
  const request=useRef(null),pane=useRef(null)
  const detachedKey='detached.'+id
  const [detached,detach]=useState(()=>get(detachedKey,false))
  const params={id,cwd,sid:session.sid||(!session.fresh?id:undefined)}
  const cached=()=>{
    const entry=!readonly&&!detached?chats.peek(params):null
    return entry?.loading || entry?.offline && (session.live || entry.revision!==session.updated) ? null : entry
  }
  const [{view,version,refreshing,error},show]=useState(()=>({view:cached(),version:0}))
  const activate=useCallback(async (model,existingOnly=false)=>{
    if(readonly)throw Error('只读历史无法启动会话进程')
    const ticket=request.current
    if(!ticket||ticket.refreshing)throw Error('会话正在更新，请稍后重试')
    const entry=await chats.connect({...params,restoreModel:model,existingOnly})
    if(entry.sid!==params.sid||chats.peek(params)!==entry)throw Error('会话已变化，请重新打开')
    if(request.current===ticket){show(old=>({...old,view:entry}));loaded?.({id,sid:entry.sid})}
    return entry
  },[id,cwd,params.sid,loaded,readonly])
  useEffect(()=>{
    if(view?.offline&&session.live&&!detached&&!refreshing)activate(undefined,true).catch(()=>{})
  },[view,session.live,detached,refreshing,activate])
  function open(reason){
    const ticket=request.current={refreshing:!!reason}
    if(reason||error)pendingSet([])
    if(reason){
      localStorage.removeItem('forge.'+detachedKey);detach(false);loaded?.(null)
      show(old=>({...old,refreshing:reason,error:''}))
    }else if(error||readonly&&view)show({view:null,version})
    async function load(){
      if(source==='agy'||source==='hermes'){
        const archive=await call(source==='hermes'?'hermesRead':'agyRead',{id});return {archive,messages:archive.messages,pending:[],busy:false}
      }
      if(legacy)return chats.connect({...params,historyFile:file,revision:session.changed ?? session.updated})
      if(readonly)return {messages:await call('transcript',{file}),pending:[],busy:false}
      // A rewind has already committed on the running worker. Never start a
      // replacement or replay a prompt to recover a missing acknowledgement.
      if(reason==='rewind')return chats.connect({...params,existingOnly:true})
      if(reason)return chats.connect(params)
      const previous=cached()
      if(previous)return previous
      if(file && params.sid && !session.fresh){
        if(session.live){
          try{return await chats.connect({...params,existingOnly:true})}
          catch(error){if(request.current!==ticket)throw error}
        }
        return chats.connect({...params,historyFile:file,revision:session.updated})
      }
      return chats.connect(params)
    }
    load().then(value=>{
      if(request.current!==ticket)return
      if(value.store&&chats.peek(params)!==value)throw Error('会话进程已变化，请重新连接')
      const tail=value.offline&&!readonly ? value.store.messages.at(-1) : null
      const lastReplyAt=tail?.role==='assistant' && (tail.stopReason==='stop'||tail.stopReason==='end_turn') && !tail.errorMessage ? tail.timestamp : undefined
      ticket.refreshing=false
      // Publish the new store and its React key together. Until this commit the
      // previous timeline remains mounted, including its scroll position.
      show(old=>({view:value,version:reason?old.version+1:old.version}))
      loaded?.({id,sid:value.sid,archive:value.archive,offline:!!value.offline,lastReplyAt,activate:value.offline&&!readonly?activate:undefined})
      if(reason==='reload'&&loaded&&!readonly&&!value.offline)toast('当前会话已重新连接')
    }).catch(e=>{
      if(request.current!==ticket)return
      loaded?.(null);show(old=>({...old,error:clean(e)}))
      if(!readonly&&loaded)window.dispatchEvent(new CustomEvent('forge:chat-error',{detail:{id,kind:'open',message:clean(e)}}))
    })
  }
  const handle=React.useEffectEvent(e=>{
    if(e.id!==id)return
    if(e.type==='workerDetached'){
      request.current=null;show({view:null,version:0});loaded?.(null);pendingSet([])
      put(detachedKey,true);detach(true);return
    }
    // The cache invalidates first. Subscribe to the replacement synchronously
    // so even the next IPC frame can join its snapshot, across all split panes.
    if(e.type==='reload')return open(e.rewind?'rewind':'reload')
    const f=e.frame;if(e.type!=='rpc'||f?.type!=='extension_ui_request')return
    if(f.method==='cancel')pendingSet(ls=>ls.filter(x=>x.id!==f.targetId))
    if(['select','confirm','input','editor','ask','form'].includes(f.method))pendingSet(ls=>[...ls.filter(x=>x.id!==f.id),f])
  })
  React.useLayoutEffect(()=>{
    const off=api.on(handle)
    if(!detached||readonly)open()
    return ()=>{request.current=null;off()}
  },[id,cwd,readonly,readonly&&session.changed])
  if(detached&&!readonly)return <div className="center oc-chat"><Unplug/><p>会话进程已关闭，保留历史和草稿</p>
    <button className="minor" onClick={()=>{open('reload');refresh()}}><RotateCw/>重新连接</button></div>
  const retry=()=>{
    onVisit?.({id})
    if(refreshing)api.emit({type:'reload',id})
    else{refresh();open()}
  }
  const reconnect=error&&<button className="minor" onClick={retry}><RotateCw/>重新连接</button>
  const dialog=pending.length>0&&!error&&<ChatDialog key={pending[0].id} request={pending[0]} count={pending.length} toast={toast} respond={async(rid,payload)=>{await call('ui',{id,response:{type:'extension_ui_response',id:rid,...payload}});pendingSet(ls=>ls.filter(x=>x.id!==rid))}}/>
  if(!view)return error?<div className="center" role="alert"><p>{error}</p>{reconnect}</div>:<div className="center oc-chat"><BusyDots/><p>{readonly||file?'正在读取历史':session.sid?'正在读取会话记录':'正在连接本机 OMP'}</p>{dialog}</div>
  function branch(data){
    const chat=pane.current?.firstElementChild
    const visible=chat?.checkVisibility()&&(document.activeElement===document.body||chat.contains(document.activeElement))
    onFork(session,data,visible)
  }
  return <div ref={pane} className="chat-scope" style={{...typography(config),position:'relative'}} data-showing-agent={children ? true : undefined}>
    <Chat key={version} primary={primary} reading={reading} visible={visible&&!children} refreshing={!!refreshing} focusOnOpen={!!loaded&&!children&&!refreshing} onLocateSession={onLocateSession} {...{session:{...session,config},sid:view.sid||id,readonly,archive:view.archive,connected:view,openTab,toast}} activate={activate} startupDialogs={pending} onFork={branch} onInherit={text=>inherit(session,text,view.archive)}/>
    {!children&&(refreshing||error)&&<div style={{position:'absolute',bottom:12,left:12,right:12,margin:'auto',width:'fit-content',maxWidth:'calc(100% - 24px)'}}>
      {dialog}
      <div className="oc-notice" role={error?'alert':'status'} style={{background:'var(--panel)',border:'1px solid var(--line)',borderRadius:10,boxShadow:'var(--shadow)',padding:'8px 12px',overflowWrap:'anywhere'}}>
        {error?<><span>对话同步失败 · {error}</span>{reconnect}</>:<><BusyDots/>{refreshing==='rewind'?'正在同步回退后的对话':'正在重新连接会话'}</>}
      </div>
    </div>}
    {children}
  </div>
}
function App(){
  const [pop]=useState(()=>JSON.parse(query.get('pop')||'null'))
  const popSession=pop&&(windowState.recoveredLayout?.session||pop.session)
  useEffect(()=>{
    document.addEventListener('copy',copyMathSelection)
    return ()=>document.removeEventListener('copy',copyMathSelection)
  },[])
  const [info,setInfo]=useState({}),[history,setHistory]=useState([]),[agy,setAgy]=useState([]),[locals,setLocals]=useState(()=>popSession?[popSession]:get('draftSessions',[])),[workers,setWorkers]=useState([])
  useEffect(()=>{if(!pop)put('draftSessions',locals.filter(s=>s.fresh))},[locals])
  const restoring=useRef(new Set())
  const [restoreErrors,setRestoreErrors]=useState({})
  const [tree,setTree]=useState({nodes:[],members:{}})
  const [sidebar,setSidebar]=useState(loadLayout)
  useEffect(()=>{
    if(pop)return
    try{localStorage.setItem(storageKey,JSON.stringify(sidebar))}
    catch{toast('无法保存侧栏布局，请检查本地存储空间')}
  },[sidebar])
  const [sourcePrefs,setSourcePrefs]=usePref('historySources',{})
  const [legacy,setLegacy]=useState([])
  const [hermes,setHermes]=useState([])
  const [agySidebar,setAgySidebar]=useState(null)
  const [hermesSidebar,setHermesSidebar]=useState(null)
  const [continuation,setContinuation]=useState(null)
  const sources=useMemo(()=>info.standalone ? [
    ['omp','Forge','独立版的对话，可继续工作。'],
    ['omp-legacy','OMP','只读查看原版 OMP 历史，保留已迁入 Forge 的原件。'],
    ['agy','Antigravity','只读查看 Antigravity 历史。'],
    ...(info.archiveSources ? [['hermes','Hermes','只读查看 Hermes 历史，可在 Forge 新对话中继续。']] : [])
  ] : [['omp','OMP'],['agy','Antigravity']],[info.standalone,info.archiveSources])
  const visibleSources=useMemo(()=>{
    if(!info.standalone)return sources
    const visible=sources.filter(([key])=>sourcePrefs[key]??info.archiveSources?.[key]??true)
    return visible.length?visible:[sources[0]]
  },[sources,sourcePrefs,info.standalone,info.archiveSources])
  const memoSources=useMemo(()=>visibleSources.map(([key])=>key).filter(key=>key==='omp'||key==='agy'),[visibleSources])
  const [active,activate]=useState(popSession?.id||pop?.id||get('last','')),[left,showLeft]=usePref('left',true,!pop),[theme,setTheme]=usePref('theme','system'),[names,setNames]=usePref('names',{})
  const [plugins,setPlugins]=useState([]),[preferences,settings]=useState(false),[note,setNote]=useState(''),[ready,setReady]=useState(false),[loaded,setLoaded]=useState(null)
  const [commands,menu]=useState(false),[tasks,center]=useState(false),[native,modes]=useState({})
  const [toolsHost,setToolsHost]=useState(null)
  const currentId=useRef(active)
  currentId.current=active
  const configure=(session,initialScope='global')=>settings({session,initialScope,initialPage:'scopes'})
  const managePlugins=()=>settings({session,initialScope:'global',initialPage:'scopes',initialSection:'plugins'})
  const openSchedules=()=>center('schedules')
  const dock=useRef(),notice=useRef(),generation=useRef(0),[width,setWidth]=usePref('width',246,!pop)
  const toast=useCallback(text=>{clearTimeout(notice.current);setNote(clean(text));notice.current=setTimeout(()=>setNote(''),5500)},[])
  const {groups,bySid:topicIndex,target:topicTarget,openTopics,close:closeTopics,run:runTopic}=useTopics(!pop&&info.topics,toast)
  useEffect(()=>{
    let version=0
    const read=()=>{
      const ticket=++version
      call('projectTree').then(value=>{if(ticket===version)setTree(value)},error=>{
        if(ticket===version)toast(clean(error).includes('未知操作')?'项目树需要在后台空闲后完整重启才能使用':error)
      })
    }
    read()
    const off=api.on(e=>{if(e.type==='scopeChanged'&&e.tree)read()})
    return ()=>{version++;off()}
  },[])
  const legacyEnabled=visibleSources.some(([key])=>key==='omp-legacy')
  const agyEnabled=visibleSources.some(([key])=>key==='agy')
  const hermesEnabled=visibleSources.some(([key])=>key==='hermes')
  const [revision,rescan]=useState(0)
  const archiveReads=useRef({agy:0,'omp-legacy':0,hermes:0})
  async function readArchiveList(source){
    const ticket=++archiveReads.current[source]
    const result=await (source==='omp-legacy'?call('legacyList'):call(source==='hermes'?'hermesList':'agyList',{sidebar:true}))
    if(ticket!==archiveReads.current[source])return
    if(source==='agy'){
      setAgySidebar(result.sidebar || null)
      setAgy(Array.isArray(result) ? result : result.rows)
    }else if(source==='hermes'){
      setHermesSidebar(result.sidebar || null)
      setHermes(Array.isArray(result) ? result : result.rows)
    }else setLegacy(result)
  }
  useEffect(()=>{
    if(legacyEnabled)readArchiveList('omp-legacy').catch(toast)
    return ()=>{archiveReads.current['omp-legacy']++}
  },[legacyEnabled,revision])
  useEffect(()=>{
    if(info.ready&&agyEnabled)readArchiveList('agy').catch(toast)
    return ()=>{archiveReads.current.agy++}
  },[info.ready,agyEnabled,revision])
  useEffect(()=>{
    if(hermesEnabled)readArchiveList('hermes').catch(toast)
    return ()=>{archiveReads.current.hermes++}
  },[hermesEnabled,revision])
  async function refreshSources(){
    if(info.archiveSources){
      const archiveSources=await call('archiveSources')
      setInfo(old=>({...old,archiveSources}))
    }
    rescan(x=>x+1)
    return refresh()
  }
  const refresh=useCallback(async()=>{
    const ticket=++generation.current
    try{
      // A history scan also probes leases and can outlive a complete stop/start.
      // Never overwrite newer worker events with a snapshot taken before it.
      const h=await call('history')
      if(ticket!==generation.current)return
      const [ws,nativeModes]=await Promise.all([call('workers'),call('nativeModes')])
      if(ticket!==generation.current)return
      modes(Object.fromEntries(nativeModes.map(m=>[m.id,m])))
      setHistory(h);setWorkers(ws);setLocals(old=>old.filter(s=>!h.some(x=>x.id===s.id&&x.file)))
    }catch(e){toast(e)}finally{setReady(true)}
  },[])
  useEffect(()=>{
    if(pop||!info.standalone||!ready)return
    for(const draft of locals){
      const {id}=draft
      if(!draft.fresh||restoreErrors[id]||restoring.current.has(id)||workers.some(w=>w.id===id||w.sid===id)||native[id])continue
      restoring.current.add(id)
      call('restoreEmptyConversation',{...draft,title:names[id]||draft.title}).then(row=>{
        setLocals(old=>old.map(s=>s.id===id&&s.fresh?row:s))
        refresh()
      },error=>{
        restoring.current.delete(id)
        const message=clean(error).includes('未知操作')?'旧空对话仍在本机，后台空闲后请完整重启 Forge 以登记':`旧空对话已保留，登记失败 · ${clean(error)}`
        setRestoreErrors(old=>({...old,[id]:message}))
        toast(message)
      })
    }
  },[ready,info.standalone,locals,workers,native,names,refresh,toast,restoreErrors])
  useEffect(()=>{
    const media=matchMedia('(prefers-reduced-motion: reduce)')
    const dataset=document.documentElement.dataset
    let mode='full'
    const update=()=>dataset.motion=mode==='system'?(media.matches?'reduce':'full'):mode
    function apply({motion=mode}){
      mode=motion
      update()
    }
    call('desktopOptions').then(apply).catch(toast)
    const off=api.on(e=>{if(e.type==='desktopOptions')apply(e.value)})
    media.addEventListener('change',update)
    return ()=>{off();media.removeEventListener('change',update)}
  },[])
  useEffect(()=>{
    call('info',{mounted:true,build:new URL(import.meta.url).pathname.split('/').pop()}).then(value=>{
      setInfo({...value,ready:true})
      if(value.reloaded)toast('窗口已重新加载，后台任务和终端保持运行')
    }).catch(toast)
    refresh()
    const reloadPlugins=()=>call('plugins').then(setPlugins).catch(toast);reloadPlugins()
    if(!pop)call('brokerStatus').then(({legacy})=>{if(legacy)settings({initialPage:'health'})}).catch(toast)
    return api.on(e=>{
      if(e.type==='plugins')reloadPlugins()
      if(e.type==='modelCatalogChanged'){
        const {notice}=applyCatalogRefresh(e)
        if(e.failed>0)toast(notice)
      }
      if(e.type==='nativeMode'||e.type==='nativeReady'){
        if(e.id===currentId.current)setLoaded(null)
        modes(old=>({...old,[e.id]:e.mode?{...e.mode,opening:e.type!=='nativeReady'}:null}))
        if(!e.mode)refresh()
      }
      if(e.type==='completionTone')playTone(e.sound)
      if(e.type==='approvalError')toast('权限已保存，重新连接时生效 · '+e.error)
      if(e.type==='worker'){
        if(e.held){
          ++generation.current
          setHistory(rows=>rows.map(s=>s.id===e.sid?{...s,held:true}:s))
        }
        setWorkers(old=>e.closed?old.filter(x=>x.id!==e.id):[...old.filter(x=>x.id!==e.id),{...old.find(x=>x.id===e.id),...e}]);if(e.error&&!missingModel(e.error))toast(e.error)
      }
      if(e.type==='disconnect')toast('与后台失去连接，请刷新会话列表后重试')
      if(e.type==='reloadTimeout')toast('窗口未能确认加载完成，可从托盘重启桌面端，后台任务和终端会保留')
      if(e.type==='reloadList')refresh()
      if(e.type==='sessionDeleted'){
        ++generation.current
        if(!pop)forgetReadingMark(e.id)
        const omit=rows=>rows.filter(row=>row.id!==e.id)
        setHistory(omit);setLocals(omit);setWorkers(omit)
        setNames(old=>{const next={...old};delete next[e.id];return next})
        if(currentId.current===e.id){
          backToParent();setLoaded(null);activate('')
          if(!pop)put('last','')
        }
      }
    })
  },[])

  const {sessions,sessionById}=useMemo(()=>{
    const rows=new Map([...history,...(legacyEnabled?legacy:[]),...(agyEnabled?agy:[]),...(hermesEnabled?hermes:[]),...locals].map(s=>[s.id,{...s,originalTitle:s.title,customTitle:!!names[s.id],title:names[s.id]||s.title}]))
    for(const w of workers){
      const s=rows.get(w.sid)||rows.get(w.id);if(!s&&!w.cwd)continue
      if(w.sid&&w.sid!==w.id)continue
      rows.set(w.id,{...s,id:w.id,sid:w.sid,live:true,source:'omp',cwd:w.cwd||s?.cwd,title:names[w.id]||w.title||s?.title||'新对话',held:false})
    }
    for(const m of Object.values(native))if(m)rows.set(m.id,{title:'原生模式',...rows.get(m.id),id:m.id,sid:m.sid,cwd:m.cwd,held:false,source:'omp'})
    const nodes=new Map(tree.nodes.map(p=>[p.id,p]))
    for(const s of rows.values()){
      if(s.source!=='omp')continue
      s.projectId=tree.members['sid:'+(s.sid||s.id)]
      const project=nodes.get(s.projectId)
      s.projectPath=project?.path
      s.projectCwd=project&&(project.workDir||info.defaultWork)
    }
    return {sessions:[...rows.values()],sessionById:rows}
  },[history,legacy,agy,hermes,legacyEnabled,agyEnabled,hermesEnabled,locals,workers,names,native,tree,info.defaultWork])
  const projects=useMemo(()=>projectCatalog(tree,sessions,sidebar,info.defaultWork),[tree,sessions,sidebar.projects,sidebar.meta,info.defaultWork])
  // The main window owns source preferences. Pop-outs may have stale local state.
  const searchScope=useMemo(()=>{
    if(pop||!info.standalone||!ready)return ''
    const hidden=[]
    for(const group of projects.values())if(sidebar.hiddenProjects[group.key]&&group.ids)hidden.push(...group.ids)
    return JSON.stringify({sources:visibleSources.map(([key])=>key),hidden})
  },[info.standalone,ready,visibleSources,projects,sidebar.hiddenProjects])
  useEffect(()=>{
    if(!searchScope)return
    call('searchSources',JSON.parse(searchScope)).catch(e=>{
      if(!/未知操作|上一版后台/.test(clean(e)))toast(e)
    })
  },[searchScope,revision,toast])
  const indexing=useRef(new Map())
  // Browsing a folder, opening a picker and cancelling are read-only. Reuse
  // the existing project and its members when the user commits a write.
  async function resolveProject(group){
    if(group.projectId)return group.projectId
    const known=projects.get(group.key)
    if(!ready)throw Error('正在读取对话归属，请稍后重试')
    if(!group.cwd||group.agy)throw Error('请选择 Forge 项目')
    if(indexing.current.has(group.key))return indexing.current.get(group.key)
    const request=call('projectEdit',{action:'create',name:group.name,cwd:group.cwd,parentId:null,
      adopt:{cwd:group.cwd,ids:[...new Set(known?.ids || [])]}}).then(result=>{
      const {projectId}=result
      setTree(result)
      setSidebar(prev=>bindProjectKeys(prev,new Map([[group.key,'project:'+projectId]]),result.members))
      return projectId
    }).finally(()=>indexing.current.delete(group.key))
    indexing.current.set(group.key,request)
    return request
  }
  const listed=sessions.filter(s=>!s.agyHidden&&visibleSources.some(([key])=>key===(s.source||'omp')))
  const plain=sessions.find(s=>s.id===active),current=workers.find(w=>w.id===active)
  function sidebarProject(s){
    if(!info.standalone || s?.source!=='omp' || s.projectId)return
    return [...projects.values()].find(p=>p.ids?.includes(s.sid||s.id) && p.listed && !sidebar.hiddenProjects[p.key])
  }
  const folder=sidebarProject(plain)
  const settingsTree=preferences && info.standalone ? {...tree,nodes:[...tree.nodes,
    ...projectChoices(projects,sidebar.hiddenProjects).filter(p=>!p.projectId).map(group=>({
      id:group.key,workDir:group.cwd,path:[group.title||group.name],group,resolveProject
    }))]} : tree
  const config=useScope(plain?.source==='hermes'?undefined:plain,toast)
  const session=plain&&{...plain,config,projectPath:plain.projectPath || (folder && [folder.name]),sidebarProjectKey:folder?.key}
  const displayTheme=config?.theme||theme
  const titleColor = session && sidebar.meta[`session:${session.source==='omp' ? session.sid||session.id : session.id}`]?.titleColor
  const [agent,setAgent]=useState(null)
  const [fuseEditor,editFuse]=useState(null),[captain,inspect]=useState(null)
  const focus=captain?.parent===active&&!native[active]?captain:null
  useEffect(()=>{
    const configure=e=>{
      const target=e.detail?.session||session||{}
      editFuse(target.id===active?{...target,sid:loaded?.sid||target.sid||active}:target)
    }
    window.addEventListener('forge:fuse-settings',configure)
    return ()=>window.removeEventListener('forge:fuse-settings',configure)
  },[active,session,loaded?.sid])
  const openAgent=useCallback((parentConversationId,childConversationId)=>setAgent({parentConversationId,childConversationId}),[])
  const backToParent=()=>{setAgent(null);inspect(null)}
  const backFromFuse=()=>inspect(value=>value?.agentId?{...value,agentId:null}:null)
  const childConversationId=agent?.parentConversationId===active&&!native[active]&&!session?.held?agent.childConversationId:null
  const selectedAgent=focus?.agentId||childConversationId
  const visibleChat=selectedAgent||topicTarget!==null ? null : focus?.group.id||active
  const [visit,markVisit]=useState(null)
  const {activity,acknowledge}=useActivity({sessions,workers,active:visibleChat,visit,loaded})
  const readingId=pop?null:focus?.group.id||active
  const reading=useReadingVisit(readingId,activity[readingId],acknowledge,toast)
  const navigation=useNavigator(active,id=>{markVisit({id});backToParent();setLoaded(null);activate(id)},sessions,dock,!pop,toast)
  const nav=focus?{...navigation,canBack:true,back:backFromFuse}:childConversationId?{...navigation,canBack:true,back:backToParent}:navigation
  const select=(s,tab)=>{
    if(s.id===active&&!tab?.agentId){markVisit({id:active});backToParent()}
    navigation.select(s,tab)
  }
  useEffect(()=>{document.documentElement.dataset.theme=displayTheme},[displayTheme])
  const locate=({id,sid})=>{
    const s=sessions.find(s=>s.id===id||sid&&(s.sid===sid||s.id===sid))
    if(!s){toast('没有找到这条消息所属的对话');return false}
    const agentId=sid?.startsWith(agentPrefix(s.id))?sid.slice(agentPrefix(s.id).length):null
    select(s,agentId?{kind:'agent',agentId,title:agentId}:undefined);return true
  }
  useEffect(()=>{document.title=(session?.title?session.title+' · ':'')+'revar Forge'},[session?.title])
  const newSession=async(cwd,projectId,text,template)=>{
    let s
    if(info.standalone){
      try{s=await call('createEmptyConversation',{cwd,projectId,template})}
      catch(error){
        if(clean(error).includes('未知操作'))throw Error('新建对话需要更新后台，请在任务结束后完整重启 Forge')
        throw error
      }
    }else{
      const id=crypto.randomUUID()
      s={id,cwd,source:'omp',title:'新对话',updated:Date.now(),fresh:true}
      if(projectId)await call('projectEdit',{action:'assign',projectId,id,patch:template})
      else if(template)await call('scopeUpdate',{id,cwd,scope:'session',patch:template})
    }
    const {id}=s
    if(text)saveInitialDraft(id,text).catch(()=>toast('无法保存新会话草稿，请在退出前备份内容。'))
    setLocals(prev=>[s,...prev]);select(s);return id
  }
  async function newSibling(s){
    try{
      const group=sidebarProject(s)
      const projectId=group?await resolveProject(group):s.projectId
      return await newSession(group?.cwd||s.projectCwd||s.cwd||info.defaultWork,projectId)
    }catch(error){toast(error)}
  }
  function inherit(s,text,archive){
    const last=archive?.messages?.findLast(m=>m.role==='user' && typeof m.content==='string')?.content
    const preview=(text || last || s.preview || '').trim().replace(/\s+/g,' ').slice(0,100)
    setContinuation({id:s.id,title:s.title,originalTitle:s.originalTitle,source:s.source,selection:text,hasMemo:!!archive?.memo,preview})
  }
  async function continueArchive(params,group){
    const source=sessions.find(s=>s.id===params.id)
    if(!source || source.source!==params.expectedSource || source.title!==continuation.title || source.originalTitle!==continuation.originalTitle){
      throw Error('原对话已变化，请返回原对话重新选择')
    }
    // A missing project index needs a separate write. Validate the archive
    // before that write as well as in the desktop's copy transaction.
    if(!group.projectId){
      const method=source.source==='agy'?'agyList':source.source==='omp-legacy'?'legacyList':'history'
      const fresh=source.source==='hermes'?null:await call(method)
      const record=source.source==='hermes'?await call('hermesRecord',{id:source.id}):(fresh.rows || fresh).find(row=>row.id===source.id)
      if(!record || record.source!==source.source || record.title!==params.expectedTitle){
        throw Error('原对话已移除或标题不符，请刷新历史后重试')
      }
    }
    const projectId=await resolveProject(group)
    const row=await call('continueArchive',{...params,projectId})
    setLocals(prev=>[row,...prev]);select(row);refresh()
    toast('已创建独立对话，原记录保留。'+(row.notice||'发送新消息后才会调用模型。'))
  }
  async function deleteSession(s){
    if(!info.canDeleteSession)throw Error('请先从托盘选择「重启桌面端，保留后台任务」，以加载删除功能')
    const {id,sid,cwd,source,file,fresh}=s
    const pid=workers.find(w=>w.id===id)?.pid
    let result
    try{result=await call('deleteSession',{id,sid,cwd,source,file,fresh,pid})}
    catch(error){throw Error(clean(error))}
    // The journal has already been deleted. Never invite a second delete
    // if only local UI state could not be cleaned up.
    try{
      const prefix=agentPrefix(id)
      const marks=get('chat.bookmarks',[])
      if(marks.some(m=>m.sid===id||m.sid?.startsWith(prefix))){
        put('chat.bookmarks',marks.filter(m=>m.sid!==id&&!m.sid?.startsWith(prefix)))
        window.dispatchEvent(new Event('forge:bookmarks'))
      }
      for(const key of ['detached.','dock.','savedLayout.','chat.scroll.'])localStorage.removeItem('forge.'+key+id)
      for(const key of Object.keys(localStorage)){
        if(key.startsWith('forge.chat.scroll.'+prefix))localStorage.removeItem(key)
        const saved=key.startsWith('forge.savedLayout.')
        if(!saved&&!key.startsWith('forge.dock.'))continue
        const raw=localStorage.getItem(key)
        if(!raw?.includes(id))continue
        const value=JSON.parse(raw),layout=saved?value.layout:value
        if(!layout?.tabs)continue
        const next=withoutConversation(layout,id)
        if(next!==layout)localStorage.setItem(key,JSON.stringify(saved?{...value,layout:next}:next))
      }
      await saveInitialDraft(id,'')
      toast(result.fileDeleted?'对话已永久删除':'已删除未保存的对话')
    }catch{toast('对话已删除，部分本地草稿或布局未能清理')}
  }
  async function move(s,to){
    try{
      if(s.held||workers.some(w=>w.id===s.id&&w.busy))throw Error('请在原任务结束并释放会话后再移动')
      const worker=workers.find(w=>w.id===s.id);if(worker)await call('release',{id:s.id})
      const saved=s.file||worker&&(await call('history')).find(item=>item.id===s.id)?.file
      if(!s.fresh||saved)await call('move',{id:s.id,sid:s.sid||s.id,cwd:s.cwd,to,file:saved})
      setLocals(old=>old.map(x=>x.id===s.id?{...x,cwd:to}:x));await refresh();toast('工作目录已切换');return true
    }catch(e){toast(e);return false}
  }
  function rename(s,title){
    if(!title?.trim()||workers.some(w=>w.id===s.id&&w.sid!==s.id))return
    setNames(old=>({...old,[s.id]:title}))
    if(workers.some(w=>w.id===s.id&&w.title!==title))call('rpc',{id:s.id,cmd:{type:'set_session_name',name:title}}).catch(toast)
  }
  function fork(s,data,visible){
    // The backend has already committed membership. Reflect it while the
    // scopeChanged scan is still in flight, without a second assignment.
    if(data.projectId)setTree(prev=>{
      const key='sid:'+data.sid
      return prev.members[key]?prev:{...prev,members:{...prev.members,[key]:data.projectId}}
    })
    setLocals(prev=>[data,...prev.filter(row=>row.id!==data.id)])
    if(visible&&currentId.current===active){
      select(data)
      toast('已切换到分支，原对话仍保留')
    }else toast(`已从「${s.title||'原对话'}」创建分支，可在侧栏打开`)
  }
  const openTab=useCallback((tab,options)=>dock.current?.open(tab,options),[])
  function renderAgent(agentId){
    return <AgentConversation key={agentPrefix(active)+agentId} session={session} sid={loaded?.sid||session.sid||active} childConversationId={agentId}
      {...{openTab,toast,pop}} onLocateSession={locate} onInherit={text=>inherit(session,text)}
      onBack={pop?()=>openTab({kind:'agent'}):backToParent}/>
  }
  function renderCaptain({group,agentId}){
    const s={id:group.id,cwd:group.cwd,title:group.name,source:'omp',...sessions.find(row=>row.id===group.id),sid:group.sid}
    const open=tab=>tab.kind==='agent'&&tab.agentId?inspect({parent:active,group,agentId:tab.agentId}):openTab(tab)
    return <section className="fuse-conversation" key={group.id}>
      <ChatHost session={s} primary {...{toast,refresh,inherit,reading}} openTab={open} onLocateSession={locate} onFork={fork}>
        {agentId&&<AgentConversation key={agentId} session={s} sid={s.sid} childConversationId={agentId} {...{openTab:open,toast}} onLocateSession={locate} onInherit={text=>inherit(s,text)} onBack={backFromFuse} backLabel="返回二级指挥官"/>}
      </ChatHost>
    </section>
  }
  function renderChat(id,primary=false,visible=true){
    if(topicTarget!==null)visible=false
    const s=id===active?session:sessions.find(x=>x.id===id)
    if(!s)return <div className="center">找不到该会话</div>
    const mode=native[id]
    if(!pop&&s.fresh&&!s.live&&!mode&&(!info.ready||info.standalone))return <div className="center">{restoreErrors[id] ? <><p>{restoreErrors[id]}</p><button className="minor" onClick={()=>setRestoreErrors(old=>({...old,[id]:null}))}>重试登记</button></> : '正在核对旧空对话，草稿已保留'}</div>
    if(mode)return mode.opening?<div className="center">正在切换到 OMP 原生模式…</div>:<div className="forge-panel native-shell"><div className="native-banner">OMP · {mode.command}　退出原生终端后恢复桌面对话</div><React.Suspense fallback={<div className="center">打开终端…</div>}><Shell session={s} tab={mode} toast={toast}/></React.Suspense></div>
    const open=tab=>{
      if(tab.kind==='fuseCaptain'){
        if(id!==active)navigation.select(s)
        setAgent(null);inspect({parent:id,group:tab.group,agentId:tab.agentId});return
      }
      if(id!==active&&tab.kind==='agent')select(s,tab);else openTab(tab)
    }
    // A transcript has no live worker subscriptions. Discard it before the first
    // writable render, since Chat attaches in a layout effect before ChatHost loads.
    return <ChatHost key={`${id}/${s.held===true}/${s.cwd}`} session={s} reading={primary&&id===readingId?reading:undefined} {...{toast,refresh,inherit,primary,visible}} openTab={open} onLocateSession={locate} onVisit={primary?markVisit:undefined} loaded={primary?setLoaded:undefined} onFork={fork}>
      {primary&&(focus?renderCaptain(focus):childConversationId&&renderAgent(childConversationId))}
    </ChatHost>
  }
  function split(s){if(!session)select(s);else if(s.id===active)toast('已在主区域打开');else openTab({kind:'chat',sessionId:s.id,title:s.title})}
  function historySearch(){showLeft(true);requestAnimationFrame(()=>document.querySelector('.on-search input')?.focus())}
  function restoreLayout(name,{reveal=true}={}){
    if(name==='focus'){showLeft(false);if(reveal)dock.current?.hide();return}
    showLeft(true)
    if(name==='code')openTab({kind:'files'},{reveal})
    else if(name==='media')openTab({kind:'artifacts'},{reveal})
    else openTab({kind:'overview'},{reveal})
  }
  const recoveringLayout=useRef(windowState.recovering?active:null)
  useEffect(()=>{
    if(pop)return
    if(active!==recoveringLayout.current)recoveringLayout.current=null
    // Wait for this session's scope, not the global scope fetched before history arrives.
    if(!active||!session||!config)return
    if(recoveringLayout.current){recoveringLayout.current=null;return}
    if(config.layout)restoreLayout(config.layout,{reveal:false})
  },[active,session?.id,!!config,config?.layout])
  useEffect(()=>{
    const off=api.on(e=>{
      if(e.type==='shortcut'&&e.action==='sidebar')showLeft(v=>!v)
      if(e.type==='navigate'&&(!e.id||e.id===active))openTab(e.tab,{reveal:false})
      if(!pop&&e.type==='workspacePanel'&&e.id===active&&e.sid===(loaded?.sid||session?.sid||active)){
        let error
        if(!dock.current)error='当前会话没有可操作的面板'
        else if(native[active]&&['tree','agent'].includes(e.tab.kind))error='此视图需要桌面连接'
        else if(e.tab.kind==='monitor'&&!config?.plugins?.[e.tab.pluginId||'local-comfyui']?.panel)error='请先在配置与插件中启用此面板'
        else openTab(e.tab,{reveal:false})
        call('workspacePanelResult',{id:e.id,sid:e.sid,requestId:e.requestId,error}).catch(toast)
      }
    })
    async function command(e){
      const {id,name,tab}=e.detail,s=sessions.find(s=>s.id===id)
      if(!s)return
      switch(name){
        case 'new':newSibling(s);break
        case 'clear':if(await confirmAction('打开空白对话','打开空白对话并保留原有历史？'))newSibling(s);break
        case 'settings':settings({initialPage:'omp',initialSearch:e.detail.search});break
        case 'resume':historySearch();break
        case 'open':openTab(tab);break
      }
    }
    function key(e){
      if(e.isComposing||e.defaultPrevented||topicTarget!==null||tasks==='schedules')return
      if(e.key==='Escape'){settings(false);menu(false);center(false);return}
      if(pop||preferences||commands||tasks)return
      const k=e.key.toLowerCase()
      if(e.altKey&&!e.ctrlKey&&['ArrowLeft','ArrowRight'].includes(e.key)&&!e.target.closest('input,textarea,[contenteditable=true]')){e.preventDefault();e.key==='ArrowLeft'?nav.back():nav.forward()}
      if(!e.ctrlKey)return
      const shortcut=desktopShortcut(e)
      if(shortcut){
        e.preventDefault();if(e.repeat)return
        if(shortcut==='settings')settings(true)
        else if(shortcut==='tasks')center(true)
        else if(shortcut==='commands')menu(true)
        else if(shortcut==='new'){if(session?.cwd)newSibling(session);else document.querySelector('.on-new button')?.click()}
        else if(session?.cwd)openTab({kind:shortcut})
        else toast('请先打开项目对话')
      }
      if(k==='k'&&!left)historySearch()

    }
    function mouse(e){if(!pop&&!preferences&&!tasks&&topicTarget===null&&[3,4].includes(e.button)){e.preventDefault();e.button===3?nav.back():nav.forward()}}
    const jump=e=>locate(e.detail)
    const events={keydown:key,mouseup:mouse,'forge:command':command,'forge:select-session':jump}
    for(const [type,fn] of Object.entries(events))window.addEventListener(type,fn)
    return ()=>{off();for(const [type,fn] of Object.entries(events))window.removeEventListener(type,fn)}
  })
  const sourceLabel=info?.standalone===true?'Forge':'OMP'
  const showTopics=()=>openTopics(session?.source==='omp' ? session.sid||active : '')
  const palette=commands&&[['工作台设置',()=>settings(true)],['OMP 设置',()=>settings({initialPage:'omp'})],['管理插件',managePlugins],['定时任务',openSchedules],['配置与插件',()=>configure(session)],['运行状态',()=>settings({initialPage:'health'})],['全局任务中心',()=>center(true)],['话题组',showTopics],['搜索全部对话',historySearch,'Ctrl+K'],['刷新会话与占用状态',refresh],['切换项目栏',()=>showLeft(v=>!v),'Ctrl+B'],
    ...(session?[
      !childConversationId&&!session.held&&session.source==='omp'&&['OMP 斜杠命令',()=>requestAnimationFrame(()=>document.querySelector('.primary-view .oc-compose textarea')?.dispatchEvent(new Event('forge:commands'))),'/'],
      ...Object.entries({overview:'概览',files:'文件',diff:'修改审阅',changes:'修改时间线',artifacts:'产物',terminal:'终端',browser:'浏览器',memo:'会话备忘',agent:'子代理',job:'任务输出',context:'上下文',tree:'对话分支',service:'项目服务'}).filter(([kind])=>session.source==='hermes'?['overview','browser'].includes(kind):!(session.held||session.source!=='omp')||['overview','browser','memo','files'].includes(kind)).map(([kind,label])=>['打开'+label,()=>openTab({kind}),'工作区']),
      ...Object.entries({focus:'专注',code:'编程',media:'素材',default:'默认'}).map(([name,title])=>['布局 · '+title,()=>restoreLayout(name),'工作区']),
      ['保存当前布局',()=>{put('savedLayout.'+active,{left,width,layout:dock.current.snapshot()});toast('已保存当前会话布局')}],
      get('savedLayout.'+active,null)&&['恢复已保存布局',()=>{const saved=get('savedLayout.'+active);showLeft(saved.left);setWidth(saved.width);dock.current.restore(saved.layout)}]
    ]:[]),...listed.map(s=>[s.title||s.preview||'未命名对话',()=>select(s),s.source==='omp-legacy'?'OMP · 只读':s.source==='hermes'?'Hermes · 只读':base(s.cwd)])]
  function resize(e){e.currentTarget.setPointerCapture(e.pointerId);e.currentTarget.onpointermove=ev=>{if(ev.buttons===1)setWidth(Math.min(340,Math.max(215,ev.clientX)))}}
  function onLocateMemo({id}){
    const owner=listed.find(s=>s.id===id||s.sid===id)
    if(!owner){toast('未找到来源对话，请刷新列表并检查对话来源设置');return false}
    select(owner,{kind:'memo'})
    return true
  }
  const dockProps=session&&{session,sid:loaded?.sid||session.sid||active,readonly:session.held||session.source!=='omp',activate:loaded?.activate,archive:loaded?.archive,connected:session.source==='omp'&&!!loaded&&!loaded.offline&&!session.held&&!native[active],nativeMode:!!native[active],plugins,settings:managePlugins,renderChat,renderAgent,openAgent,childConversationId,toast,pop,
    onLocateSession:locate,memoSources,onLocateMemo}
  useEffect(()=>{if(pop&&session?.source==='agy')call('agyRead',{id:active}).then(archive=>setLoaded({archive})).catch(toast)},[active,session?.source])
  return <><WindowBar session={session} theme={displayTheme} pop={pop} openSettings={()=>settings(true)} openCommands={()=>menu(true)} openTasks={()=>center(true)} openTopics={showTopics} activity={workers.filter(w=>w.busy).length}/>
    {!pop&&info.shellFallback&&<aside className="shell-fallback" role="alert">
      <div><strong>当前为兜底启动</strong>　{info.shellFallback.permission?'权限切换未完成，请在设置 → 常规查看实际权限。':'正在使用原来的启动程序，已暂停自动切换同一版本。'}
        <div>{info.shellFallback.reason}</div>
        <div>启动日志　{info.shellFallback.log}</div>
      </div>
      <button onClick={()=>setInfo(old=>({...old,shellFallback:null}))}>知道了</button>
    </aside>}
    <main className="layout">
    <ScheduleIndicators enabled={!pop && info.ready}>
    <MotionCovered.Provider value={!!(preferences||tasks||topicTarget!==null||fuseEditor||continuation||commands)}>
    {!pop&&left&&<div className="rail" style={{width}}><HistoryBar {...nav} onSearch={historySearch} onToggle={()=>showLeft(false)} onHome={()=>select({id:''})}/>
      <Sidebar onSchedules={openSchedules} {...{tree,setTree,resolveProject,readArchiveList,agySidebar,hermesSidebar,sessions,workers,native,toast,activity,sourceLabel,topicIndex,openTopics}}
        standalone={info.standalone} catalog={projects} saved={sidebar} setLayout={setSidebar} sources={visibleSources}
        onDelete={deleteSession} onPlugins={managePlugins} refresh={refreshSources} activeId={active} onSelect={select} onConfigure={configure} onNew={(cwd,group,template)=>newSession(cwd,group,undefined,template)} onSplit={split} onRename={rename} onMove={move} onSettings={()=>settings(true)}/><i className="resize" onPointerDown={resize}/></div>}
    <SessionDirectory.Provider value={sessionById}>
    {!pop&&<section className="primary-view"><header className="titlebar">
      {!left&&<button className="icon" onClick={()=>showLeft(true)} title="项目 Ctrl+B"><PanelLeft/></button>}
      {session?<><button className="cwd" disabled={!session.cwd} title={session.cwd} onClick={()=>call('path',{action:'open',path:session.cwd,cwd:session.cwd}).catch(toast)}>{session.source==='agy'?'Antigravity':session.source==='hermes'?'Hermes':session.projectPath?.join(' / ')||base(session.cwd)}</button><span className="slash">/</span>{focus||selectedAgent?<div className="agent-path">
        <button style={{color:titleColor}} title={session.title} aria-label={focus?'返回一级指挥官':'返回主会话'} onClick={backToParent}>{session.title||'新对话'}</button>
        {focus&&<><span className="slash">/</span>{selectedAgent?<button title={focus.group.name} aria-label="返回二级指挥官" onClick={backFromFuse}>{focus.group.name}</button>:<strong title={focus.group.name}>{focus.group.name}</strong>}</>}
        {selectedAgent&&<><span className="slash">/</span><strong title={selectedAgent}>{selectedAgent}</strong></>}
      </div>:<strong style={{color:titleColor}} title={session.title}>{session.title||'新对话'}</strong>}</>:<strong>工作台</strong>}
      {!focus&&!selectedAgent&&session?.source==='omp'&&<ScheduleDot sid={session.sid||current?.sid||session.id}/>}
      <span className="stretch"/>{!selectedAgent&&(focus?workers.find(w=>w.id===focus.group.id):current)?.busy&&<span className="status">运行中</span>}{session?.held&&<span className="locked"><LockKeyhole/>外部占用 · 只读</span>}
      <div className="title-tools" ref={setToolsHost}/>
      {!focus&&!selectedAgent&&current&&!current.busy&&<button className="icon" title="释放当前会话给 CLI" onClick={()=>runWorkerAction(current,'close',toast)}><Unplug/></button>}
      {session&&<><button className="icon" onClick={()=>newSibling(session)} title="新建对话 Ctrl+N"><SquarePen/></button><button className="icon" onClick={()=>dock.current?.toggle()} title="切换工作面板 Ctrl+Shift+B"><PanelRight/></button></>}
    </header>{session?<TimelineToolbar value={{host:toolsHost,sid:selectedAgent?agentPrefix(focus?.group.id||active)+selectedAgent:focus?.group.sid||loaded?.sid||session.sid||active}}>{renderChat(active,true)}</TimelineToolbar>:ready?<Welcome sourceLabel={sourceLabel} sessions={listed} activity={activity} meta={sidebar.meta} topicIndex={topicIndex} select={select} toast={toast} onNew={newSession} info={info} settings={settings} sources={visibleSources}/>:<div className="center"><BusyDots/>读取本机会话…</div>}</section>}
    {session&&<Dock key={active} ref={dock} {...dockProps}/>}
    </SessionDirectory.Provider>
    </MotionCovered.Provider>
    </ScheduleIndicators>
    {preferences&&<Preferences tree={settingsTree} {...{sources,visibleSources,setSourcePrefs}} initialSection={preferences.initialSection} initialSearch={preferences.initialSearch} {...{info,theme,setTheme,plugins,toast}} session={preferences.session||session} initialPage={preferences.initialPage} initialScope={preferences.initialScope||'global'} openTab={tab=>{settings(false);openTab(tab)}} close={()=>settings(false)}/>}
    {fuseEditor&&<FuseSettings session={fuseEditor} toast={toast} onClose={()=>editFuse(null)}/>}
    {tasks==='schedules'?<ScheduleCenter {...{sessions,workers,active,select,toast,topicIndex}} close={()=>center(false)}/>:
      tasks&&<TaskCenter {...{sessions,workers,select,toast,openTab,activity}} close={()=>center(false)}/>}
    {topicTarget!==null&&<TopicPanel topics={{groups,sessions,workers,activity,run:runTopic,select}} sid={topicTarget} close={closeTopics} toast={toast}/>}
    {continuation&&<ContinueDialog key={continuation.id} dialog={continuation} projects={projectChoices(projects,sidebar.hiddenProjects)} {...{setTree,resolveProject}} save={continueArchive} close={()=>setContinuation(null)}/>}
    {commands&&<CommandPanel items={palette} close={()=>menu(false)}/>}
    {note&&<button className="notice" onClick={()=>setNote('')}>{note}</button>}
  </main></>
}
Promise.all([storageReady,windowStateReady]).then(()=>{
  if(query.has('draftsOnly'))return
  mountWindow(<App/>)
},error=>{
  createRoot(document.getElementById('root')).render(<div className="center">设置与草稿迁移未完成，原数据已保留。{clean(error)}<button onClick={()=>location.reload()}>重试</button></div>)
})
