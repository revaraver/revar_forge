import React,{useEffect,useMemo,useRef,useState} from 'react'
import {X,Settings2,SlidersHorizontal,MousePointer2,Monitor,Moon,Sun,Check,RotateCcw,RefreshCw,Search,LoaderCircle,Plus,Trash2,Blocks,FolderOpen,Activity,ChevronRight,SquareTerminal,MessageSquareText} from 'lucide-react'
import ModelPicker,{ModelSettingButton} from './ModelPicker.jsx'
import {keyOf} from './modelCatalog.mjs'
import {modelEffort,useSettingsCatalog} from './ModelEffort.jsx'
import ScopeSettings from './ScopeSettings.jsx'
import RecoveryOptions from './RecoveryOptions.jsx'
import ClientUpdate from './ClientUpdate.jsx'
import CommandRegistration from './CommandRegistration.jsx'
import MagpieSettings from './MagpieSettings.jsx'
import McpServices from './McpServices.jsx'
import {Network,HardDrive,Plug,Info,ExternalLink,BookOpen,CircleDot,Tags,Scale} from 'lucide-react'
import echo from '../artwork/brand/echo.svg'
import StorageSettings,{storageSize} from './StorageSettings.jsx'
import NotificationSounds from './NotificationSounds.jsx'
import {runWorkerAction,DesktopControls} from './ProcessControls.jsx'
import {localFonts,readUiFont,saveUiFont,subscribeUiFont} from './uiFont.js'
import './preferences.css'

const {call,on}=window.forge
const pretty=error=>String(error.message||error).replace(/^Error invoking remote method '.*?': Error: /,'')
function Toggle({label,value,change,disabled}){
  return <button type="button" className="pf-switch" role="switch" aria-label={label} aria-checked={!!value} disabled={disabled} onClick={()=>change(!value)}><i/></button>
}
function Row({name,desc,children}){
  return <div className="pf-row"><div><strong>{name}</strong>{desc&&<p>{desc}</p>}</div><div className="pf-control">{children}</div></div>
}
function FontSettings({toast}){
  const {mode,custom}=React.useSyncExternalStore(subscribeUiFont,readUiFont)
  function change(patch){
    try{saveUiFont(patch)}catch(error){toast(error)}
  }
  return <>
    <Row name="界面字体" desc={<><span className="pf-font-sample">你好，世界！Hello, Forge 0123456789</span>{mode==='google'?'内置拉丁字体，中文沿用微软雅黑 UI。':'侧栏和对话即时更新。单独设置的对话字体优先。'}</>}>
      <select aria-label="界面字体" value={mode} onChange={e=>change({mode:e.target.value})}>
        <option value="default">微软雅黑 UI（默认）</option>
        <option value="smiley">得意黑（Smiley Sans）</option>
        {localFonts.map(([id,label])=><option key={id} value={id}>{label}</option>)}
        <option value="google">Google Sans Flex</option>
        <option value="segoe">Segoe UI（原版）</option>
        <option value="system">系统默认</option>
        <option value="custom">自定义</option>
      </select>
    </Row>
    {mode==='custom'&&<Row name="自定义界面字体" desc="填写本机已安装的字体名称。缺少的字符会使用默认字体。">
      <input aria-label="自定义界面字体" className="pf-font-input" placeholder="例如 Arial" maxLength={200} value={custom} onChange={e=>change({custom:e.target.value})}/>
    </Row>}
  </>
}
function TitleSettings({session,info,openSettings}){
  const [settings,setSettings]=useState(null),[busy,wait]=useState(true),[error,fail]=useState(''),[picking,pick]=useState(false)
  const omp=session?.source==='omp'&&!session.held
  const id=omp&&(!session.file||session.live)?session.id:undefined
  const restoreCwd=id?undefined:(omp&&session.cwd)||info?.defaultWork||info?.home
  const canPick=!!(id||restoreCwd)
  const {catalog,failed}=useSettingsCatalog(id,restoreCwd,!openSettings&&canPick&&!!settings?.model&&!settings.followCurrent)
  async function request(next,fromPicker=false){
    wait(true);fail('')
    try{
      const value=next?await call('titleSettings',next):await call('titleSettings')
      if(typeof value?.enabled!=='boolean'||typeof value.model!=='string')throw Error('不支持对话命名设置')
      if(next?.followCurrent && !value.followCurrent)throw Error('上一版后台不支持跟随当前对话模型')
      if(next && next.thinkingLevel!==value.thinkingLevel)throw Error('上一版后台不支持保存命名思考强度')
      setSettings(value)
    }catch(e){
      const message=pretty(e)
      const reason=/未知操作|上一版后台|不支持|unknown (method|operation)|unsupported|no handler registered/i.test(message)
        ?'当前后台不支持此命名设置，请在「运行状态」中完整重启后重试。':message
      if(fromPicker)throw Error(reason)
      fail(`${next?'保存':'读取'}对话命名设置失败。${reason}`)
    }finally{wait(false)}
  }
  useEffect(()=>{request()},[])
  if(!settings)return busy?<p role="status">正在读取对话命名设置…</p>:<>
    <p className="pf-title-error" role="alert">{error}</p><button className="minor" onClick={()=>request()}>重新读取</button>
  </>

  const {enabled,model,followCurrent=false,thinkingLevel}=settings
  const separator=model.indexOf('/')
  const current=!followCurrent&&separator>0?{provider:model.slice(0,separator),id:model.slice(separator+1)}:null
  const label=followCurrent?'跟随当前对话模型':model||'未配置'
  const note=enabled?'自动命名已开启，可能单独计费。':'自动命名已关闭。'
  const selected=current&&catalog?.find(row=>row.key===model)
  const missing=!canPick?'OMP 模型目录不可用。':catalog?'当前 OMP 目录中不可用，请刷新目录或选择其他模型。':
    failed||openSettings?'尚未取得模型档位，请在选择模型时刷新目录。':'正在检查可用性…'
  const effort=current&&modelEffort({name:'命名思考强度',selected,current:thinkingLevel,busy,fallback:'默认（未指定）',
    missing:<span role="status">{missing}</span>,onChange:level=>request({enabled,model,...(level&&{thinkingLevel:level})})})
  const picker=picking&&canPick&&<ModelPicker {...{id,restoreCwd,current,followCurrent,effort}} effortError={error} onClose={()=>pick(false)}
    onFollowCurrent={()=>request({enabled,model,followCurrent:true},true)}
    onSelect={m=>request({enabled,model:keyOf(m),...(!followCurrent&&thinkingLevel&&{thinkingLevel})},true)}/>
  if(openSettings)return <div className="os-field">
    <div><b>命名模型</b><small>全局独立设置</small></div>
    <div className="os-control">
      <div className="os-model">
        <div className="os-model-row">
          <ModelSettingButton name="命名模型" label={label} disabled={busy||!canPick} onClick={()=>pick(true)}/>
          {effort?<label>思考强度{effort.select}</label>:<p>{followCurrent?'思考强度沿用当前对话。':canPick?'请选择命名模型。':'OMP 模型目录不可用。'}{note}</p>}
        </div>
        {effort&&<p>{note}</p>}
        {effort?.detail&&<p>{effort.detail}</p>}
        {error&&<p role="alert">{error}</p>}
        {picker}
      </div>
      <button type="button" title="打开对话命名设置" aria-label="打开对话命名设置" onClick={openSettings}><ChevronRight/></button>
    </div>
  </div>
  return <section className="pf-title" aria-label="对话命名">
    <h3>全局设置</h3>
    <Row name="自动命名" desc="在新对话中首次发送有内容的消息后，命名模型会异步生成短标题。手动设置的标题不会被覆盖。">
      <Toggle label="自动命名" value={enabled} disabled={busy||(!enabled&&!model&&!followCurrent)} change={enabled=>request({...settings,enabled})}/>
    </Row>
    <Row name="命名模型" desc={<>
      <code>{label}</code>
      {followCurrent?'自动命名和 AI 建议标题都沿用对应对话的主模型和思考强度。':!canPick?'OMP 模型目录不可用。':!model?'请先选择命名模型，再开启自动命名。':
        selected&&<span role="status">可用</span>}
    </>}>
      <button className="minor" disabled={busy||!canPick} onClick={()=>pick(true)}>选择命名模型</button>
    </Row>
    {effort&&<Row name="命名思考强度" desc={effort.detail}>{effort.select}</Row>}
    <p>自动命名可能产生单独的模型费用。选择命名模型不会切换对话的主模型，也不会写入 OMP 配置。</p>
    {busy&&<p role="status">正在保存…</p>}
    {error&&<p className="pf-title-error" role="alert">{error}</p>}
    {picker}
  </section>
}
function NativeValue({item,busy,save}){
  const {key,label,type,value,options}=item
  const [text,edit]=useState(String(value??''))
  const commit=value=>save({key,value})
  return <>
    {item.custom&&<button className="icon" disabled={busy} onClick={()=>save({key,reset:true})} title="恢复 OMP 默认值" aria-label={`恢复 ${label} 默认值`}><RotateCcw/></button>}
    {type==='boolean'?<Toggle label={label} disabled={busy} value={value} change={commit}/>:type==='enum'?<select aria-label={label} disabled={busy} value={value??''} onChange={e=>commit(options.find(o=>String(o.value)===e.target.value).value)}>
      {!options.some(o=>o.value===value)&&<option value={value??''} disabled>{value??'默认'}</option>}
      {options.map(o=><option key={o.value} value={o.value}>{o.label||o.value}</option>)}</select>:
      <form onSubmit={e=>{e.preventDefault();if(text.trim()&&Number.isFinite(Number(text)))commit(Number(text))}}><input aria-label={label} type="number" step="any" required disabled={busy} value={text} onChange={e=>edit(e.target.value)}/><button className="icon" title="保存数值" disabled={busy||text===String(value??'')}><Check/></button></form>}
  </>
}
const OmpPreferences=React.memo(function OmpPreferences({initialSearch=''}){
  const [catalog,set]=useState(null),[busy,wait]=useState(false),[error,fail]=useState(''),[filter,search]=useState(initialSearch),[tab,choose]=useState(''),[changed,onlyChanged]=useState(false)
  const top=useRef()
  async function load(change){
    wait(true);fail('')
    try{set(await call(change?'setOmpSetting':'ompSettings',change))}catch(e){fail(pretty(e))}finally{wait(false)}
  }
  useEffect(()=>{load()},[])
  const items=catalog?.items||[]
  const tabs=useMemo(()=>Array.from(new Map(items.map(i=>[i.tab,i.tabLabel])).entries()),[items])
  const query=filter.trim().toLowerCase()
  const groups=useMemo(()=>{
    const results=items.filter(i=>(!changed||i.custom)&&(query?[i.key,i.label,i.description,i.tabLabel,i.groupLabel].join(' ').toLowerCase().includes(query):i.tab===(tab||tabs[0]?.[0])))
    return Map.groupBy(results,i=>`${query?i.tabLabel+' / ':''}${i.groupLabel}`)
  },[items,tabs,tab,query,changed])
  return <div className="pf-native">
    <div className="pf-search"><Search size={15}/><input spellCheck={false} placeholder="搜索中文名称、说明或配置键" aria-label="搜索 OMP 设置" value={filter} onChange={e=>{search(e.target.value);top.current.scrollTop=0}}/>
      <button aria-pressed={changed} onClick={()=>onlyChanged(!changed)}>已配置</button><button className="icon" title="重新读取 OMP 设置" onClick={()=>load()} disabled={busy}><RefreshCw className={busy?'spin':''}/></button></div>
    {!query&&tabs.length>0&&<nav>{tabs.map(([key,label])=><button key={key} aria-pressed={(tab||tabs[0][0])===key} onClick={()=>{choose(key);top.current.scrollTop=0}}>{label}</button>)}</nav>}
    {error&&<div role="alert">{error}</div>}
    <div className="pf-scroll" ref={top}>
      {!catalog&&busy&&<p><LoaderCircle size={15} className="spin"/> 正在读取本机 OMP…</p>}
      {catalog&&!groups.size&&<p>没有匹配的桌面相关设置</p>}
      {[...groups].map(([group,rows])=><section key={group}><h3>{group}</h3>{rows.map(i=><Row key={i.key} name={i.label} desc={<>{i.description}<code>{i.key}</code></>}><NativeValue key={i.key+':'+i.value} item={i} busy={busy} save={load}/></Row>)}</section>)}
    </div>
    <small title={catalog?.path}>{catalog&&`${items.length} 项 · `}写入本机 OMP 全局配置，CLI 也会使用。项目可覆盖，已连接的会话不自动重启。</small>
  </div>
})
function workerStatus(worker){
  return `PID ${worker.pid??'—'} · ${worker.pending?.length?'等待确认':worker.busy?'运行中':'空闲'}`
}
function WorkerRow({worker,legacy,toast,refresh}){
  const [pending,setPending]=useState(false)
  async function act(action){
    setPending(true)
    try{await runWorkerAction(worker,action,toast)}finally{setPending(false);refresh()}
  }
  return <Row name={worker.title||'未命名对话'} desc={<><span className="pf-worker-status">{workerStatus(worker)}</span><br/>{worker.cwd}</>}>
    <div className="pf-process-actions" role="group" aria-label={`进程 ${worker.pid} 操作`} aria-busy={pending}>
      {worker.busy&&<button className="minor" disabled={legacy||pending} onClick={()=>act('stop')}>停止任务</button>}
      <button className="minor" disabled={legacy||pending} onClick={()=>act('restart')}>重启会话</button>
      <button className="minor" disabled={legacy||pending} onClick={()=>act('close')}>关闭并解锁</button>
    </div>
  </Row>
}
function StorageRow({status}){
  if(status.legacy)return <Row name="对话存储" desc="完整重启后加载新后台。">JSONL（旧后台）</Row>
  const {mode,chats,journals,databaseBytes,rawBytes,pending,error}=status
  const label={sqlite:'SQLite',jsonl:'JSONL',initializing:'初始化中',error:'错误'}[mode]
  const details=[]
  if(chats!=null)details.push(`${chats} 个对话`,`${journals} 个日志`, `数据库 ${storageSize(databaseBytes)}`,`归档原始大小 ${storageSize(rawBytes)}`)
  if(pending>0)details.push(`同步中（${pending} 项待处理）`)
  else if(pending===0&&mode==='sqlite'&&!error)details.push('同步完成')
  if(status.nativeClients!=null)details.push(`原生连接 ${status.nativeClients} 个`)
  if(error)details.push(`${error}`)
  const note=status.primary ? (mode==='sqlite'?'主存储，旧目录已冻结':'尚未确认主库可用') : '保留兼容文件'
  return <Row name="对话存储" desc={details.join(' · ')}>{label} · {note}</Row>
}
function useProcessPermissions(request){
  const [status,setStatus]=useState(null)
  useEffect(()=>{
    let active=true,disconnected=false
    const off=on(e=>{
      if(e.type==='disconnect'){
        disconnected=true
        setStatus(old=>old&&{desktop:old.desktop})
      }
    })
    call('processPermissions').then(value=>{
      if(active)setStatus(disconnected?{desktop:value.desktop}:value)
    },()=>{if(active)setStatus({})})
    return ()=>{active=false;off()}
  },[request])
  return status
}
function ProcessPermissions({status}){
  function row(name,process){
    const known=typeof process?.elevated==='boolean'
    const desc=process?.pid?`PID ${process.pid}`:status?'无法核实当前进程的权限':undefined
    return <Row name={name} desc={desc}><span className="pf-permission" data-elevated={known?process.elevated:undefined}>
      {!status?'查询中…':!known?'未知':process.elevated?'管理员权限':'普通权限'}
    </span></Row>
  }
  return <>{row('桌面端权限',status?.desktop)}{row('后台权限',status?.broker)}</>
}
function StartupPermissions({administrator,change,toast}){
  const status=useProcessPermissions()
  const [pending,wait]=useState(false)
  const mismatch=[status?.desktop,status?.broker].some(p=>typeof p?.elevated==='boolean'&&p.elevated!==administrator)
  const uacDisabled=status?.desktop?.uacDisabled
  async function save(value){
    wait(true)
    try{await change('administrator',value==='administrator')}finally{wait(false)}
  }
  async function restart(){
    wait(true)
    try{await call('requestDesktopAction',{action:'restartAll'})}catch(e){toast(e)}finally{wait(false)}
  }
  return <><h3>运行权限</h3>
    <Row name="启动权限" desc={uacDisabled?'Windows 用户账户控制（UAC）已关闭。Forge 沿用系统授予的权限，重新开启 UAC 后恢复原启动偏好。':'默认使用普通权限，兼容更多输入法。选择管理员权限后，Windows 可能会请求授权。新启动的后台继承桌面端权限，命令和终端继承后台权限。'}>
      <select aria-label="启动权限" disabled={!status||pending||uacDisabled} value={uacDisabled?'system':administrator?'administrator':'ordinary'} onChange={e=>save(e.target.value)}>
        {uacDisabled?<option value="system">跟随系统</option>:<><option value="ordinary">普通权限（默认）</option><option value="administrator">管理员权限</option></>}
      </select>
    </Row>
    <ProcessPermissions status={status}/>
    {status&&!uacDisabled&&<Row name={mismatch?'当前权限与启动设置不同':'应用启动设置'} desc={<>更改不会中断任务，完整重启后生效。有任务时可选择等待空闲。{!administrator&&'在 Windows 中手动选择「以管理员身份运行」会覆盖普通权限。若每次都提权，请检查快捷方式和兼容性设置。'}</>}>
      <button className="minor" disabled={pending} onClick={restart}><RefreshCw/>完整重启</button>
    </Row>}
  </>
}
function Health({session,info,toast}){
  const [data,set]=useState(null),[busy,wait]=useState(true),[request,update]=useState({details:true})
  const permissions=useProcessPermissions(request)
  const refresh=()=>update({details:false})
  useEffect(()=>{
    const off=on(e=>{
      if(e.type==='conversationStorage'||e.type==='worker'||e.type==='nativeMode'||e.type==='terminals'||(e.type==='term'&&e.exited))refresh()
    })
    window.addEventListener('forge:process-changed',refresh)
    return ()=>{off();window.removeEventListener('forge:process-changed',refresh)}
  },[])
  useEffect(()=>{
    let active=true
    async function load(){
      wait(true)
      try{
        const [workers,{legacy},terminals,modes,storage]=await Promise.all([call('workers'),call('brokerStatus'),call('liveTerminals'),call('nativeModes'),
          info.standalone && call('conversationStorageStatus').catch(e=>/未知操作|上一版后台/.test(pretty(e))?{legacy:true}:{mode:'error',error:pretty(e)})])
        if(!active)return
        const worker=workers.find(w=>w.id===session?.id)
        const snapshot={workers,worker,legacy,terminals,native:modes.length,storage}
        set(old=>worker&&old?.worker?.id===worker.id&&old.worker.pid===worker.pid?{...old,...snapshot}:snapshot)
        if(worker&&!legacy){
          const [health,state]=await Promise.all([call('sessionHealth',{id:worker.id}),
            request.details&&!worker.busy?call('rpc',{id:worker.id,cmd:{type:'get_state'}}):undefined])
          if(active)set(old=>({...old,health,state:state??old.state}))
        }
      }catch(e){if(active)toast(e)}finally{if(active)wait(false)}
    }
    load()
    return ()=>{active=false}
  },[session?.id,request])
  const model=data?.state?.model
  return <><h3>本机运行环境</h3><Row name="桌面端" desc={info.dataDir}>revar Forge {info.version}</Row><Row name="OMP" desc={info.ompPath}><button className="icon" title="刷新连接状态" onClick={()=>update({details:true})} disabled={busy}><RefreshCw className={busy?'spin':''}/></button></Row>
    <ProcessPermissions status={permissions}/>
    {data&&<><Row name="工作进程" desc="仅查询已建立的本地连接，不向模型发送请求。">{data.workers.length} 个 · {data.workers.filter(w=>w.busy).length} 个运行中</Row>
    <Row name="活动终端" desc={data.legacy?'上一版后台不支持单独管理会话。可在下方选择「完整重启」加载新版后台。':undefined}>{data.terminals} 个{data.native>0&&` · 原生模式 ${data.native} 个`}</Row>
    {data.storage&&<StorageRow status={data.storage}/>}
    {session&&<><h3>当前对话</h3><Row name={session.title||'新对话'} desc={session.cwd}>{data.worker?workerStatus(data.worker):'未连接'}</Row>{model&&<Row name="当前模型" desc={model.provider}>{model.id}</Row>}</>}
    {data.health?.updated&&<><Row name="最近响应模型" desc={new Date(data.health.updated).toLocaleString()}>{data.health.model}</Row>
      <Row name="最近响应" desc={data.health.ttft!=null?`首 Token ${data.health.ttft} ms`:undefined}>{data.health.end==='error'?'失败':data.health.end==='aborted'?'已中止':'已返回'} {data.health.duration!=null&&` · ${(data.health.duration/1000).toFixed(2)} s`}</Row>
      <Row name="本次连接 · 模型响应 / 自动重试">{data.health.requests} / {data.health.retries}</Row></>}
    <h3>全部工作进程</h3>
    {data.workers.length?data.workers.map(worker=><WorkerRow key={worker.id} worker={worker} legacy={data.legacy} toast={toast} refresh={refresh}/>):<p>暂无已连接的 OMP 工作进程。</p>}</>}
    <h3>重启与退出</h3><p>关闭窗口后，任务和终端仍可运行。后台没有活动任务、终端或原生会话时，会在所有窗口关闭约五分钟后退出。</p>
    <p>完整重启和全部退出会保留草稿和已保存的历史。选择等待空闲后，可在这里取消等待或重新选择操作。</p>
    <DesktopControls data={data} toast={toast}/></>
}
const authorUrl='https://github.com/revaraver'
const projectUrl=authorUrl+'/revar_forge'
const projectLinks=[['项目主页',projectUrl,BookOpen],['发布记录',projectUrl+'/releases',Tags],['反馈问题',projectUrl+'/issues',CircleDot],['许可证 · MITNC-1.0',projectUrl+'/blob/main/LICENSE',Scale]]
function About({info,toast}){
  const open=url=>call('path',{action:'open',path:url}).catch(toast)
  return <section className="pf-about" aria-label="关于 revar Forge">
    <header>
      <img src={echo} alt=""/>
      <div><strong>revar Forge</strong><p>Windows AI 桌面工作台</p></div>
      <button title={authorUrl} onClick={()=>open(authorUrl)}>作者 · revaraver<ExternalLink/></button>
    </header>
    {info.clientUpdates?<><h3>版本与更新</h3><ClientUpdate {...{Row,toast}}/></>:info.version&&<Row name="当前版本">v{info.version}</Row>}
    <h3>项目与支持</h3>
    <nav aria-label="项目与支持">{projectLinks.map(([label,url,Icon])=>
      <button key={url} title={url} onClick={()=>open(url)}><Icon/><span>{label}{url===projectUrl&&<small>github.com/revaraver/revar_forge</small>}</span><ExternalLink/></button>)}</nav>
    <footer>© 2026 revaraver</footer>
  </section>
}
const sections=[['general','常规',Settings2],['title','对话命名',MessageSquareText],['input','交互与快捷键',MousePointer2],['recovery','断流恢复',RefreshCw],['omp','OMP',SquareTerminal],['scopes','配置与插件',SlidersHorizontal],['services','MCP 与服务',Network],['magpie','Magpie',Plug],['directories','插件目录',FolderOpen],['web','网页面板',Blocks],['health','运行状态',Activity],['storage','存储管理',HardDrive],['about','关于',Info]]
import {Shortcuts,LocalOptions} from './DesktopControls.jsx'
export default function Preferences({tree,sources,visibleSources,setSourcePrefs,theme,setTheme,plugins,close,toast,info,session,initialSection,initialScope,initialPage,initialSearch,openTab}){
  const [page,choose]=useState(initialPage||'general'),[options,set]=useState(null),[list,edit]=useState(plugins),[gestures,mouse]=useState(null)
  const [notify,notifyState]=useState(localStorage.getItem('forge.notify')==='true')
  const [defaultTheme,showTheme]=useState(theme)
  useEffect(()=>{
    if(page==='general')call('scopeGet').then(({global})=>showTheme(global.theme||theme)).catch(toast)
  },[page,theme])
  async function applyTheme(value){
    try{await call('scopeUpdate',{scope:'global',patch:{theme:value}});setTheme(value);showTheme(value)}catch(e){toast(e)}
  }
  useEffect(()=>{
    call('gestures').then(mouse).catch(toast);call('desktopOptions').then(set).catch(toast)
    return on(e=>{if(e.type==='desktopOptions')set(e.value);if(e.type==='gestures')mouse(e.enabled)})
  },[])
  const change=(key,value)=>call('setDesktopOption',{[key]:value}).then(set).catch(toast)
  const toggle=(name,key,desc)=><Row name={name} desc={desc}><Toggle label={name} value={options[key]} change={v=>change(key,v)}/></Row>
  const website=(i,k,v)=>edit(list.map((item,j)=>i===j?{...item,[k]:v}:item))
  return <div className="pf-shade" onMouseDown={e=>e.target===e.currentTarget&&close()}><section className="pf" role="dialog" aria-label="工作台设置" aria-modal="true" onKeyDown={e=>{if(e.key!=='Escape')e.stopPropagation()}}>
    <aside><h2>设置</h2>{sections.map(([key,name,I])=>(info.standalone||key!=='storage'&&key!=='magpie')&&<button aria-current={page===key} key={key} onClick={()=>choose(key)}><I/>{name}{key==='omp'&&<ChevronRight/>}</button>)}</aside>
    <main><header><h2>{page==='plugins'?'配置与插件':sections.find(([id])=>id===page)?.[1]}</h2><button className="icon" title="关闭设置" onClick={close}><X/></button></header>
      {page==='omp'?<OmpPreferences initialSearch={initialSearch}/>:<div className="pf-scroll" key={page}>
      {page==='general'&&options&&<><h3>外观</h3><Row name="默认主题" desc="项目和会话可以单独指定主题。"><div className="pf-choices">{[['system',Monitor,'跟随系统'],['light',Sun,'浅色'],['dark',Moon,'深色']].map(([key,I,t])=><button aria-pressed={defaultTheme===key} key={key} onClick={()=>applyTheme(key)}><I/>{t}</button>)}</div></Row>
        <FontSettings toast={toast}/>
        <Row name="界面缩放"><select value={options.zoom} onChange={e=>change('zoom',Number(e.target.value))}>{[75,80,90,100,110,120,125,135,150].map(n=><option key={n} value={n}>{n}%</option>)}</select></Row>
        <Row name="界面动效"><select aria-label="界面动效" value={options.motion} onChange={e=>change('motion',e.target.value)}><option value="full">开启</option><option value="system">跟随系统</option><option value="reduce">减少动效</option></select></Row>
        {typeof options.administrator==='boolean'&&navigator.platform.startsWith('Win')&&<StartupPermissions administrator={options.administrator} change={change} toast={toast}/>}
        {info.standalone&&<><h3>侧栏对话来源</h3>
          {info.archiveSources?<p>自动显示检测到的本机来源。手动选择会保留，刷新侧栏可重新检测。</p>:<p>重启桌面端后可自动检测来源并查看 Hermes 历史。后台任务会保留。</p>}
          {sources.map(([key,label,desc])=>{
            const checked=visibleSources.some(([id])=>id===key)
            const last=checked&&visibleSources.length===1
            const detected=info.archiveSources?.[key]
            const hint=detected===undefined?'':detected?'已检测到。':'未检测到。'
            return <Row key={key} name={label} desc={(last?'至少保留一个来源。':'')+hint+desc}>
              <Toggle label={'显示 '+label} value={checked} disabled={last} change={value=>setSourcePrefs(old=>({...old,[key]:value}))}/>
            </Row>
          })}
          {info.archiveSources&&<button className="minor" onClick={()=>setSourcePrefs({})}><RotateCcw/>恢复自动显示</button>}
        </>}
        <h3>应用</h3>
        {info.standalone&&<CommandRegistration toast={toast}/>}
        {toggle('硬件加速','acceleration',<>当前{options.enabled?'已启用':'未启用'}。只影响桌面渲染，完全退出桌面端后重新启动生效。{options.startupAcceleration!==options.acceleration&&<b>等待重启</b>}</>)}
        {toggle('保留在系统托盘','tray','关闭所有窗口后，可从托盘恢复桌面端。')}
        {toggle('任务运行时防止休眠','keepAwake','桌面端开启期间，OMP 有任务时保持系统唤醒。')}
        <Row name="下载文件夹" desc={options.download||'系统默认'}>{options.download&&<button className="icon" title="恢复默认下载目录" onClick={()=>change('download','')}><RotateCcw/></button>}<button className="minor" onClick={async()=>{const dir=await call('pick',{kind:'folder'});if(dir)change('download',dir)}}><FolderOpen/>选择</button></Row>
      </>}
      {page==='input'&&<><h3>鼠标</h3><Row name="右键组合手势" desc="按住右键滚动切换标签，加左键关闭。双击右键可暂停三秒，使用全局手势时可关闭。"><Toggle label="右键组合手势" value={gestures} disabled={gestures==null} change={enabled=>call('setGestures',{enabled}).catch(toast)}/></Row>
        <h3>通知</h3><Row name="桌面通知" desc="后台任务完成、失败或等待处理时提醒。"><Toggle label="桌面通知" value={notify} change={v=>{localStorage.setItem('forge.notify',String(v));notifyState(v)}}/></Row>
        {options&&<NotificationSounds {...{options,change,toast,Row,Toggle}}/>}
        <LocalOptions Row={Row}/><Shortcuts Row={Row} toast={toast}/></>}
      {page==='title'&&<TitleSettings {...{session,info}}/>}
      {page==='services'&&<McpServices key={session?.id} {...{session,openTab,toast,choose}}/>}
      {page==='magpie'&&info.standalone&&<MagpieSettings pretty={pretty}/>}
      {(page==='plugins'||page==='scopes')&&<ScopeSettings defaultWork={info.defaultWork || info.home} projects={tree?.nodes} {...{session,toast,openTab,Toggle}}
        initialScope={page==='plugins'?(session?.source==='omp'?'session':'global'):initialScope} initialSection={page==='plugins'?'plugins':initialSection}
        titleSettings={<TitleSettings {...{session,info}} openSettings={()=>choose('title')}/>}/>}
      {page==='recovery'&&<RecoveryOptions {...{session,toast,Row,Toggle,pretty}}/>}
      {page==='directories'&&<ScopeSettings defaultWork={info.defaultWork || info.home} projects={tree?.nodes} session={session} initialSection="directories" toast={toast}/>}
      {page==='web'&&<><h3>右侧网页</h3><p>网页在隔离环境中打开。原生插件请在「配置与插件」中管理。</p>
        {list.map((p,i)=><div className="pf-web" key={i}><input value={p.name} placeholder="名称" onChange={e=>website(i,'name',e.target.value)}/><input placeholder="http://127.0.0.1:8188" value={p.url} onChange={e=>website(i,'url',e.target.value)}/><button className="icon" title="移除" onClick={()=>edit(list.filter((_,j)=>j!==i))}><Trash2/></button></div>)}
        <div className="pf-web"><button className="minor" onClick={()=>edit([...list,{name:'',url:''}])}><Plus/>添加网页</button><button className="primary" onClick={()=>call('setPlugins',{list}).then(()=>toast('已保存网页面板')).catch(toast)}>保存网页</button></div></>}
      {page==='health'&&<Health {...{session,info,toast}}/>}
      {page==='about'&&<About {...{info,toast}}/>}
      {page==='storage'&&info.standalone&&<StorageSettings {...{StorageRow,pretty,toast,visibleSources}}/>}</div>}
    </main></section></div>
}
