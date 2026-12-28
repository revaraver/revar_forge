import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {Activity, AlertCircle, ArrowUpRight, Check, ChevronDown, Copy, Cpu, ExternalLink, FolderSearch, History, Images, Music2, Pause, Play, Power, RefreshCw, Search, ScrollText, Settings2, Trash2, Video} from 'lucide-react'
import BusyDots from './BusyDots.jsx'
import './monitor.css'

const PluginManager = React.lazy(() => import('./PluginManager.jsx'))
const {call} = window.forge
const views = {status:['概况',Activity], gallery:['画廊',Images], history:['历史',History], logs:['日志',ScrollText]}
const scopes = {session:'本会话', workspace:'本项目', all:'全部项目'}
const message = error => String(error?.message || error).replace(/^Error invoking remote method '.*?': Error: /,'')
const time = date => new Date(date).toLocaleTimeString('zh-CN',{hour12:false})
const stamp = date => new Date(date).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})
const unit = (value,suffix) => value == null ? '—' : `${Math.round(value)}${suffix}`
const nameOf = file => file.split(/[\\/]/).at(-1) || file

function Icon({icon:Glyph,label,...props}) {
  return <button className="om-icon" aria-label={label} title={label} {...props}><Glyph size={15}/></button>
}
function Empty({children, pending}) {
  return <div className="om-empty">{pending ? <BusyDots size={20}/> : <AlertCircle size={18}/>}{children}</div>
}

// The frame is inert. Build the allowed subset in a template so untrusted markup
// never gets a browsing context, a preload, a navigation target or a network URL.
function StaticPanel({entry}) {
  const srcDoc = useMemo(() => {
    const template = document.createElement('template')
    template.innerHTML = entry.html
    const allowed = new Set('style div section main header footer nav article h1 h2 h3 h4 h5 h6 span p br hr ol ul li table thead tbody tr th td pre code em strong i b u small blockquote dl dt dd details summary time'.split(' '))
    for (const element of template.content.querySelectorAll('*')) {
      if (!allowed.has(element.localName)) { element.remove(); continue }
      for (const name of element.getAttributeNames()) if (!['style','id','class','title','open','lang','dir'].includes(name)) element.removeAttribute(name)
    }
    return `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>body{font:14px/1.6 system-ui;overflow-wrap:anywhere;color-scheme:light dark}</style>${template.innerHTML}`
  }, [entry])
  return <iframe className="om-static" sandbox="" title={entry.title} referrerPolicy="no-referrer" srcDoc={srcDoc}/>
}

function Logs({log}) {
  const output = useRef(null), follow = useRef(true)
  useEffect(() => {
    if (follow.current && output.current) output.current.scrollTop = output.current.scrollHeight
  }, [log?.output])
  return <div className="om-logs"><div className="om-row"><strong>ComfyUI 服务日志</strong><small>{log?.source}</small></div>
    <small>日志来自本机服务，包含所有项目。滚动到末尾可跟随最新输出。</small>
    <pre ref={output} onScroll={e => { const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24 }}>{log ? log.output || '暂无可显示的日志' : '正在读取日志…'}</pre>
  </div>
}
function Status({state, busy, run, openTab}) {
  const {hardware:gpu, lease, service, active, other, error, settings, now} = state
  const [confirm,setConfirm] = useState('')
  const offline = !!service.error
  const elapsed = active?.started ? Math.max(0,now/1000-active.started) : null
  const speed = active?.sampled && active.step > 0 ? Math.max(0,now/1000-active.sampled)/active.step : null
  const freeBlocked = !!(busy || offline || active || other || service.running || service.pending)
  const confirmDisabled = confirm === 'free' ? freeBlocked : !offline || busy
  return <>
    <article className="om-card">
      <div className="om-row"><strong><Cpu size={17}/>{gpu.name || 'GPU 读数不可用'}</strong><small>{unit(gpu.temperature,' °C')}</small></div>
      <div className="om-row"><span>显存占用</span><b>{gpu.total && gpu.used != null ? `${(gpu.used/1024).toFixed(1)} / ${(gpu.total/1024).toFixed(1)} GiB` : '—'}</b></div>
      {gpu.total > 0 && gpu.used != null && <progress aria-label="显存占用" max={gpu.total} value={gpu.used}/>}
      <div className="om-stats"><div>利用率<b>{unit(gpu.percent,'%')}</b></div><div title={`功耗上限 ${unit(gpu.limit,' W')}`}>功耗<b>{unit(gpu.power,' W')}</b></div><div>显存频率<b>{unit(gpu.clock,' MHz')}</b></div></div>
      {(lease || gpu.backgroundRunning != null) && <div className="om-row"><span>{lease ? `占用方 · ${lease.holder}` : '无活动租约'}</span>{gpu.backgroundRunning != null && <small>后台 GPU 进程{gpu.backgroundRunning ? '运行中' : '已停止'}</small>}</div>}
      {lease?.seconds != null && <small>空闲释放倒计时 {lease.seconds} 秒</small>}
    </article>
    <article className="om-card">
      <div className="om-row"><strong><Activity size={16}/>执行队列</strong><span>{offline ? '服务不可用' : `运行 ${service.running} · 排队 ${service.pending}`}</span></div>
      {active ? <><div className="om-row"><b>{active.workflow || '推理任务'}</b><small>{elapsed != null ? `已用 ${elapsed.toFixed(1)} 秒` : ''}</small></div>
        <span>{active.node || '正在准备'}</span>{active.max > 0 && <><progress value={active.step} max={active.max} aria-label="生成进度"/><div className="om-row"><span>{active.step} / {active.max} 步 · {Math.min(100,Math.round(active.step/active.max*100))}%</span>{speed != null && <small>{speed.toFixed(2)} 秒/步</small>}</div></>}
        {active.sessionId && <small>会话 · {active.sessionId}</small>}</> : <small>{other ? '其他范围有任务占用 GPU' : service.running ? '服务正在执行外部任务' : offline ? '仅显示本地插件记录' : '当前没有活动推理任务'}</small>}
      {error && <div className="om-warning">最近错误 · {error}</div>}
      <div className="om-actions"><button disabled={!offline || busy} onClick={() => setConfirm('start')}><Power/>启动服务</button>
        <button disabled={freeBlocked} onClick={() => setConfirm('free')} title="清空 ComfyUI 已加载模型并释放显存"><Trash2/>释放显存</button>
        <button disabled={offline} onClick={() => openTab({kind:'browser',title:'ComfyUI',url:'http://127.0.0.1:8188/'})}>节点图<ArrowUpRight/></button></div>
      {confirm && <div className="om-confirm" role="alert"><span>{confirm === 'free' ? '卸载本机 ComfyUI 已加载的模型？此操作影响所有项目，下次使用时需要重新加载。' : '在 Windows 终端中启动本机 ComfyUI 服务？这会运行本机启动脚本并使用系统资源。'}</span>
        <div className="om-actions"><button onClick={() => setConfirm('')}>取消</button><button autoFocus disabled={confirmDisabled} onClick={() => {run(confirm);setConfirm('')}}><Check/>{confirm === 'free' ? '确认释放' : '确认启动'}</button></div></div>}
    </article>
    <details className="om-card"><summary><Settings2 size={15}/>工作室策略<ChevronDown size={14}/></summary>
      {!Object.keys(settings).length && <small>当前没有可读取的策略记录</small>}
      {Object.entries(settings).map(([name,{source,value}]) => <div key={name} className="om-setting"><small>{name} · {source}</small><span>{value}</span></div>)}
    </details>
  </>
}

function Thumbnail({item}) {
  const [url,setUrl] = useState(null)
  const ref = useRef(null)
  useEffect(() => {
    if (item.kind === 'audio') return
    let mounted = true
    const observer = new IntersectionObserver(entries => {
      if (!entries[0].isIntersecting) return
      observer.disconnect()
      call('monitorThumbnail',{path:item.path, mtime:item.mtime}).then(src => {if(mounted)setUrl(src)}, () => {if(mounted)setUrl(null)})
    })
    observer.observe(ref.current)
    return () => {mounted=false;observer.disconnect()}
  },[item.path,item.mtime,item.kind])
  const Glyph = item.kind === 'audio' ? Music2 : item.kind === 'video' ? Video : Images
  return <span ref={ref} className="om-thumb">{url ? <img src={url} alt=""/> : <Glyph size={24}/>}<small>{item.name.split('.').at(-1).toUpperCase()}</small></span>
}
function Library({data, view, openTab, toast, scope}) {
  const [folder,setFolder] = useState(''), [query,setQuery] = useState('')
  const folders = useMemo(() => [...new Set(data?.items?.map(item => item.dir))], [data])
  const selected = folders.includes(folder) ? folder : ''
  const needle = query.trim().toLowerCase()
  const preview = file => openTab({kind:'file',path:file,title:nameOf(file)})
  const action = (action,path) => call('path',{action,path}).then(() => {if(action === 'copy')toast('已复制媒体路径')}).catch(toast)
  if (!data) return <Empty pending>正在读取本地记录…</Empty>
  if (view === 'history') return data.history.length ? data.history.map((row,i) => <article key={`${i}-${row.timestamp}`} className="om-card">
    <div className="om-row"><strong>{row.workflow || '工作流'}</strong><small className={row.status === 'success' ? 'om-good' : 'om-bad'}>{row.status === 'success' ? '成功' : row.status || '未知'}</small></div>
    <small>{[row.timestamp && stamp(row.timestamp*1000),row.duration && `${row.duration} 秒`,row.model].filter(Boolean).join(' · ')}</small>
    {row.sessionId && <small>会话 · {row.sessionId}</small>}{row.preview && <span>{row.preview}</span>}
    {row.outputs.map(file => <button key={file} className="om-output" title={file} onClick={() => preview(file)}><span>{nameOf(file)}</span><ArrowUpRight/></button>)}
  </article>) : <Empty>{scopes[scope]}没有近期生成记录</Empty>
  const filtered = data.items.filter(item => (!selected || item.dir === selected) && item.name.toLowerCase().includes(needle))
  return <>
    <div className="om-filter"><Search size={14}/><input type="search" value={query} placeholder="按文件名筛选" onChange={e => setQuery(e.target.value)}/><small>{filtered.length} / {data.total}</small></div>
    {!!folders.length && <select className="om-folders" aria-label="媒体目录" value={selected} onChange={e => setFolder(e.target.value)}><option value="">全部目录</option>{folders.map(dir => <option key={dir} value={dir}>{dir}</option>)}</select>}
    {data.total > data.items.length && <small>显示最近 {data.items.length} 份媒体</small>}
    {filtered.length ? <div className="om-grid">{filtered.map(item => <article key={`${item.path}-${item.mtime}`} className="om-item">
      <button title={`预览 · ${item.path}`} onClick={() => preview(item.path)}><Thumbnail item={item}/><span className="om-filename">{item.name}</span></button>
      <small>{stamp(item.mtime)} · {item.size > 1048576 ? `${(item.size / 1048576).toFixed(1)} MiB` : `${Math.ceil(item.size/1024)} KiB`}</small>
      <div className="om-actions"><Icon icon={FolderSearch} label="在文件夹中显示" onClick={() => action('reveal',item.path)}/><Icon icon={Copy} label="复制路径" onClick={() => action('copy',item.path)}/><Icon icon={ExternalLink} label="用默认程序打开" onClick={() => action('open',item.path)}/></div>
    </article>)}</div> : <Empty>{query || folder ? '没有匹配的媒体' : `${scopes[scope]}暂无媒体。可切换范围查看其他生成记录。`}</Empty>}
  </>
}

function MonitorView({entry, params, visible, tab, openTab, toast, reload}) {
  const [view,setView] = useState(() => Object.hasOwn(views,tab.view) ? tab.view : 'status')
  const [scope,setScope] = useState('session'), [paused,pause] = useState(false), [busy,setBusy] = useState(false)
  const [state,update] = useState(null), [library,setLibrary] = useState(null), [error,fail] = useState(''), [epoch,refresh] = useState(0)
  const logs = view === 'logs'
  const resources = useMemo(() => ({...params,scope,logs}),[params,scope,logs])
  const showLibrary = view === 'gallery' || view === 'history'
  const [directories,include] = useState(false)
  const libraryQuery = useMemo(() => ({...params,scope,historyOnly:view === 'history',includeDirectories:scope === 'session' && directories}),[params,scope,view,directories])
  const results = library?.query === libraryQuery ? library.data : null
  const reloadState = useCallback(() => refresh(x => x+1),[])
  useEffect(() => {
    if (!visible) return
    let alive = true, timer
    async function poll() {
      try {
        const next = await call('monitorState',resources)
        if (alive) {update(next);fail('')}
      } catch (error) {if (alive) {fail(message(error));update(null)}}
      if (alive && !paused) timer = setTimeout(poll,2500)
    }
    poll()
    return () => {alive=false;clearTimeout(timer)}
  },[resources,visible,paused,epoch])
  useEffect(() => {
    if (!visible || !showLibrary) return
    let alive=true, timer
    async function readLibrary() {
      try {
        const data = await call('monitorLibrary',libraryQuery)
        if (alive) setLibrary({query:libraryQuery,data})
      } catch (error) {
        if (alive) setLibrary({query:libraryQuery,data:{error:message(error),diagnostics:[]}})
      }
      if (alive && !paused) timer = setTimeout(readLibrary,8000)
    }
    readLibrary()
    return () => {alive=false;clearTimeout(timer)}
  },[libraryQuery,showLibrary,visible,paused,epoch])
  async function run(action) {
    setBusy(true)
    try { toast(await call('monitorAction',{...params,action,confirmed:true})) }
    catch (error) {toast(error)}
    finally {setBusy(false);reloadState()}
  }
  const diagnostics = [...new Set([...(state?.diagnostics || []), ...(results?.diagnostics || [])])]
  const online = state && !state.service.error
  return <>
    <div className="om-head"><strong>ComfyUI</strong><span className={`om-signal${online ? ' om-good' : ''}`}>{!state ? '未连接' : online ? '在线' : '离线'}</span>
      <small>{paused ? '已暂停' : state && time(state.now)}</small><Icon icon={paused ? Play : Pause} label={paused ? '继续更新' : '暂停更新'} onClick={() => pause(!paused)}/><Icon icon={RefreshCw} label="立即刷新" onClick={reloadState}/></div>
    <div className="om-nav">{Object.entries(views).map(([id,[label,Glyph]]) => <button key={id} aria-pressed={id === view} onClick={() => setView(id)}><Glyph size={15}/>{label}</button>)}</div>
    <div className="om-scroll" key={view}>
      {view !== 'logs' && <div className="om-scope"><select value={scope} aria-label="显示范围" onChange={e => {setScope(e.target.value);update(null);setLibrary(null)}}>{Object.entries(scopes).map(([id,label]) => <option key={id} value={id}>{label}</option>)}</select>
        <small title={scope === 'session' ? params.sid : params.cwd}>{scope === 'session' ? params.sid : scope === 'workspace' ? params.cwd : '本机全部生成记录'}</small></div>}
      {error && <div className="om-warning" role="alert">{error}</div>}
      {!state && !error && !showLibrary && <Empty pending>正在读取本机状态…</Empty>}
      {state && view === 'status' && <Status {...{state,busy,run,openTab}}/>}
      {state && view === 'logs' && <Logs log={state.log}/>}
      {view === 'gallery' && scope === 'session' && (results?.hasDirectories || directories) && <label className="om-check"><input type="checkbox" checked={directories} onChange={e => include(e.target.checked)}/>包含会话已配置目录中的其他媒体</label>}
      {showLibrary && (results?.error ? <div className="om-warning" role="alert">{results.error}</div> : <Library key={scope} data={results} {...{view,scope,openTab,toast}}/>)}
      <details className="om-card om-details"><summary><ScrollText size={14}/>连接与诊断{diagnostics.length ? ` · ${diagnostics.length}` : ''}<ChevronDown size={14}/></summary>
        {diagnostics.map(item => <div className="om-warning" key={item}>{item}</div>)}
        <small>服务 · {entry.endpoint}</small><small>状态目录 · {entry.data}</small><small>日志 · {entry.logFile}</small>
        <small>revar_forge 直接读取本机服务和插件记录。仅在面板可见时自动刷新。</small>
        <button className="om-reload" onClick={reload}><RefreshCw/>重新载入面板</button>
      </details>
    </div>
  </>
}

function ProjectPlugins({params,session,toast,openTab}) {
  const [layers,setLayers] = useState(null), [error,fail] = useState('')
  const target = useMemo(() => ({id:params.sid, cwd:params.cwd, projectId:session.projectId}),[params,session.projectId])
  useEffect(() => {
    let version = 0
    function load() {
      const current = ++version
      call('scopeGet',target).then(data => {if (current === version) {setLayers(data);fail('')}}, err => {if(current === version)fail(message(err))})
    }
    load()
    const off = window.forge.on(event => {if(event.type === 'scopeChanged')load()})
    return () => {version++;off()}
  },[target])
  if ((!target.cwd && !target.projectId) || error) return <Empty>{error || '请先打开本地项目'}</Empty>
  if (!layers) return <Empty pending>正在读取项目配置…</Empty>
  return <div className="om-scroll"><div className="om-scope"><strong>项目插件</strong><small title={target.cwd}>{layers.projectPath?.join(' / ') || target.cwd}</small></div>
    <PluginManager session={{...session,sid:target.id}} scope="project" config={layers.projectConfig} layers={{global:layers.global,ancestor:layers.ancestorConfig,project:layers.project}} {...{toast,openTab}}
      update={patch => call('scopeUpdate',{...target,scope:'project',patch})}/></div>
}

export default function Monitor({session,sid,tab,visible=true,toast,openTab}) {
  const [entry,setEntry] = useState(null), [error,fail] = useState(''), [version,bump] = useState(0)
  const params = useMemo(() => ({id:session.id,sid:sid || session.sid || session.id,cwd:session.cwd,
    pluginId:tab.pluginId || 'local-comfyui',sidecarId:tab.sidecarId || 'comfy_monitor'}),[session.id,session.sid,sid,session.cwd,tab.pluginId,tab.sidecarId])
  const reload = useCallback(() => bump(n => n+1),[])
  useEffect(() => {
    let alive=true
    setEntry(null);fail('')
    call('sidecarOpen',params).then(next => {if(alive)setEntry(next)}, err => {if(alive)fail(message(err))})
    return () => {alive=false}
  },[params,version])
  useEffect(() => window.forge.on(event => {
    if ((event.type === 'reload' && event.id === params.id) ||
        (event.type === 'scopeChanged' && params.pluginId !== 'workspace-plugin-manager' && (event.scope === 'global' || event.scope === 'project' || event.id === params.sid || event.cwd === params.cwd))) reload()
  }),[params,reload])
  return <section className="forge-monitor" aria-label={entry?.title || '插件面板'}>
    {error ? <Empty>{error}<button className="om-reload" onClick={reload}><RefreshCw/>重新载入</button></Empty> : !entry ? <Empty pending>正在连接面板…</Empty> :
      entry.staticFile ? <><div className="om-head"><strong>{entry.title}</strong><small>只读静态页面</small><Icon icon={RefreshCw} label="重新载入" onClick={reload}/></div><StaticPanel entry={entry}/></> :
      entry.settings ? <ProjectPlugins key={params.sid} {...{params,session,toast,openTab}}/> :
      entry.kind !== 'monitor' ? <Empty><button className="om-reload" onClick={() => openTab({kind:entry.kind})}>打开{entry.title}<ArrowUpRight/></button></Empty> :
      <MonitorView key={`${params.sid}:${tab.viewRequest || ''}`} {...{entry,params,visible,tab,openTab,toast,reload}}/>}
  </section>
}
