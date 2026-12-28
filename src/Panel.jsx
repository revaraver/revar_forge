import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  ChevronDown, ChevronRight, Copy, ExternalLink, File, FileCode2, FileImage,
  FileText, Folder, FolderOpen, FolderSearch, GitCompare, Pin, PinOff,
  RefreshCw, WrapText
} from 'lucide-react'
import { ContextBreakdown, Empty, Icon, Pending, Refresh, useResource } from './PanelTools.jsx'
import { Agent, Context, Jobs, Tree } from './PanelLive.jsx'
const Shell=React.lazy(()=>import('./PanelSurface.jsx').then(module=>({default:module.Shell})))
const Browser=React.lazy(()=>import('./PanelSurface.jsx').then(module=>({default:module.Browser})))
import { LinePreview, PatternPreview } from './ReferencePreview.jsx'
import { pathMessage } from './ReferenceLinks.jsx'
import Services from './Services.jsx'
import './panel.css'

const nameOf = path => path.split(/[\\/]/).filter(Boolean).pop() || path
const settled = (event, id) => event.id === id && (event.type === 'reload' ||
  (event.type === 'rpc' && event.frame.type === 'agent_end'))

// The storage event only reaches other windows. Notify split views in this window too.
function useNoteValue(id, sid, field, toast, locked) {
  const key = `forge:${sid || id}:${field}`
  const previous = `forge:${id}:${field}`
  const subscribe = useCallback(update => {
    function sync(event) { if (event.key === key || event.key === previous || !event.key) update() }
    window.addEventListener('storage', sync)
    window.addEventListener('forge-note', sync)
    return () => {
      window.removeEventListener('storage', sync)
      window.removeEventListener('forge-note', sync)
    }
  }, [key, previous])
  const value = useSyncExternalStore(subscribe, () => localStorage.getItem(key) ?? localStorage.getItem(previous))
  function save(text) {
    try {
      localStorage.setItem(key, text)
      window.dispatchEvent(new StorageEvent('forge-note', { key }))
    } catch (error) { toast(`无法保存到本机 · ${error.message}`) }
  }
  // New sessions can receive a persistent OMP id after the first edit.
  useEffect(() => {
    if (!locked && key !== previous && value != null && localStorage.getItem(key) == null) save(value)
  }, [key, previous, value, locked])
  return [value, save]
}

const panelSettings = props => (props.scope?.config ?? props.session.config)?.plugins
function memoEnabled(props) {
  const plugins = panelSettings(props)
  const legacy = plugins?.['conversation-memo']
  return plugins?.['builtin/memo']?.panel ?? (!!legacy?.path || legacy?.panel !== false)
}
const memoLocked = props => !!props.archive || props.readonly || props.session.held || (props.session.source || 'omp') !== 'omp'

function usePaths(props) {
  const { session: { id, cwd }, sid, openTab, toast } = props
  const locked = memoLocked(props) || !memoEnabled(props)
  const [raw, store] = useNoteValue(id, sid, 'pins', toast, locked)
  const pins = useMemo(() => {
    if (!raw) return []
    try {
      const list = JSON.parse(raw)
      if (Array.isArray(list) && list.every(file => typeof file === 'string')) return [...new Set(list)]
    } catch { /* Do not overwrite malformed legacy data. */ }
    return null
  }, [raw])
  function toggle(path) {
    store(JSON.stringify(pins.includes(path) ? pins.filter(item => item !== path) : [...pins, path]))
  }
  function preview(path) { openTab({ kind: 'file', path, title: nameOf(path) }) }
  const timeout = useRef()
  useEffect(() => () => clearTimeout(timeout.current), [cwd])
  function open(path, event) {
    clearTimeout(timeout.current)
    if (event.detail > 1 || window.getSelection()?.toString()) return
    const node = event.currentTarget
    timeout.current = setTimeout(() => {
      if (node.isConnected && !window.getSelection()?.toString()) act('open',path)
    }, 500)
  }
  async function act(action, path, event) {
    event?.preventDefault()
    try {
      const result = await window.forge.call('path', { action, path, cwd })
      if (result === 'preview') preview(path)
      if (action === 'copy') toast('已复制路径')
    } catch (error) { toast(error.message) }
  }
  return { cwd, pins: pins || [], invalidPins: !pins, locked: locked || !pins, toggle, preview, act, open }
}

function PinFile({ paths, path }) {
  if (paths.locked) return null
  const pinned = paths.pins.includes(path)
  return <Icon icon={pinned ? PinOff : Pin} title={pinned ? '取消固定' : '固定到会话备忘录'}
    aria-pressed={pinned} onClick={() => paths.toggle(path)} />
}

function FileIcon({ name }) {
  const Glyph = /\.(png|jpg|jpeg|webp|gif|bmp|svg|avif)$/i.test(name) ? FileImage
    : /\.(js|ts|jsx|tsx|py|c|cpp|rs|go|html|css|java|json|yml|yaml|toml|sh|ps1)$/i.test(name) ? FileCode2
    : /\.(txt|md|log|rst|pdf|docx?)$/i.test(name) ? FileText : File
  return <Glyph size={15} />
}

function Directory({ path, paths, depth = 0, epoch }) {
  const [expanded, setExpanded] = useState(() => new Set())
  const listing = useResource(`${paths.cwd}:${path}:${epoch}`, () => window.forge.call('paths', { cwd: paths.cwd, path }))
  if (!listing.data) return <Pending resource={listing} />
  if (!listing.data.length) return <div className="op-dim op-inset" style={{ paddingLeft: 22 + depth * 15 }}>空文件夹</div>
  return listing.data.map(item => {
    const show = expanded.has(item.path)
    function activate() {
      const next = new Set(expanded)
      if (show) next.delete(item.path)
      else next.add(item.path)
      setExpanded(next)
    }
    const Arrow = show ? ChevronDown : ChevronRight
    const FolderIcon = show ? FolderOpen : Folder
    return <React.Fragment key={item.path}>
      <div className="op-item" style={{ paddingLeft: 7 + depth * 15 }} onContextMenu={e => paths.act('menu', item.path, e)}>
        {item.dir && <button className="op-toggle" title={show?'收起目录':'展开目录'} aria-expanded={show} onClick={activate}><Arrow size={13}/></button>}
        <button className="op-name" title={item.path} onClick={e=>paths.open(item.path,e)}>
          {item.dir ? <FolderIcon className="op-folder" size={15} /> : <><span className="op-indent" /><FileIcon name={item.name} /></>}
          <span className="op-cut">{item.name}</span>
        </button>
        <div className="op-hover">
          {!item.dir && <PinFile paths={paths} path={item.path} />}
          {!item.dir && <Icon icon={FileText} title="内置预览" onClick={() => paths.preview(item.path)} />}
        </div>
      </div>
      {item.dir && show && <Directory path={item.path} paths={paths} depth={depth + 1} epoch={epoch} />}
    </React.Fragment>
  })
}

function Files(props) {
  const paths = usePaths(props)
  const [epoch, refresh] = useState(0)
  return <>
    <div className="op-bar" onContextMenu={e => paths.act('menu', paths.cwd, e)}>
      <button className="op-name" onClick={() => paths.act('open', paths.cwd)} title={paths.cwd}>
        <FolderOpen size={16} /><strong className="op-cut">{nameOf(paths.cwd)}</strong>
      </button>
      <Icon icon={Copy} title="复制工作目录" onClick={() => paths.act('copy', paths.cwd)} />
      <Icon icon={RefreshCw} title="刷新目录" onClick={() => refresh(value => value + 1)} />
    </div>
    <div className="op-scroll op-files"><Directory paths={paths} path={paths.cwd} epoch={epoch} /></div>
  </>
}

function Preview(props) {
  return props.tab.pattern ? <PatternPreview {...props}/> : <FilePreview {...props}/>
}

function FilePreview(props) {
  const paths = usePaths(props)
  const { path } = props.tab
  const [wrap, setWrap] = useState(false)
  const resource = useResource(`${paths.cwd}:${path}`, () => window.forge.call('readFile', { cwd: paths.cwd || '', path }),
    event => settled(event, props.session.id))
  const { text, url, mime, truncated } = resource.data || {}
  let body
  if (!resource.data) body = <Pending resource={resource.error ? { ...resource, error: pathMessage(resource.error) } : resource} />
  else if (url && mime?.startsWith('video/')) body = <video controls src={url} />
  else if (url && mime?.startsWith('audio/')) body = <audio controls src={url} />
  else if (url) body = <img src={url} alt={nameOf(path)} />
  else if (text && props.tab.selector) body = <LinePreview text={text} tab={props.tab} visible={props.visible} truncated={truncated} wrap={wrap}/>
  else if (text != null) body = text.length ? <pre className={'op-code' + (wrap ? ' op-wrap' : '')}>{text}</pre> : <Empty icon={FileText}>空文件</Empty>
  else body = <Empty icon={File}>无法在这里预览此格式。<button className="op-action" onClick={() => paths.act('open', path)}>外部打开</button></Empty>
  return <>
    <div className="op-bar" onContextMenu={e => paths.act('menu', path, e)}>
      <button className="op-name" title={path} onClick={() => paths.act('reveal', path)}><FileIcon name={path} /><span className="op-cut op-tail">{path}</span></button>
      {text != null && <Icon icon={WrapText} title="自动换行" aria-pressed={wrap} onClick={() => setWrap(!wrap)} />}
      <PinFile paths={paths} path={path} />
      <Icon icon={Copy} title="复制路径" onClick={() => paths.act('copy', path)} />
      <Icon icon={FolderSearch} title="在资源管理器中显示" onClick={() => paths.act('reveal', path)} />
      <Icon icon={ExternalLink} title="外部打开" onClick={() => paths.act('open', path)} />
      <Refresh resource={resource} />
    </div>
    {truncated && <div className="op-dim op-inset">预览已截断，可在外部查看完整文件。</div>}
    <div className="op-scroll op-preview">{body}</div>
  </>
}

function patchLines(text) {
  const runs = []
  let current = '', start = 0
  for (const match of text.matchAll(/^.*$/gm)) {
    const line = match[0]
    const type = /^(diff --git |--- |\+\+\+ |@@)/.test(line) ? 'head' : line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : ''
    if (type !== current) {
      if (match.index > start) runs.push(<span key={start} className={'op-' + current}>{text.slice(start, match.index)}</span>)
      current = type
      start = match.index
    }
  }
  runs.push(<span key={start} className={'op-' + current}>{text.slice(start)}</span>)
  return runs
}

function Diff(props) {
  const paths = usePaths(props)
  const resource = useResource(paths.cwd, () => window.forge.call('diff', { cwd: paths.cwd }), event => settled(event, props.session.id))
  const [wrap, setWrap] = useState(true)
  const { text, files } = resource.data || {}
  const patch = useMemo(() => text && patchLines(text), [text])
  if (!resource.data) return <Pending resource={resource} />
  return <>
    <div className="op-bar"><strong className="op-grow">{files.length} 个文件有改动</strong>
      <Icon icon={WrapText} title="自动换行" aria-pressed={wrap} onClick={() => setWrap(!wrap)} /><Refresh resource={resource} />
    </div>
    {files.length > 0 && <div className="op-change-list">{files.map(path => <div className="op-item" key={path} onContextMenu={e => paths.act('menu', path, e)}>
      <button className="op-name" title={path} onClick={e => paths.open(path,e)}><FileIcon name={path} /><span className="op-cut op-tail">{path}</span></button>
      <div className="op-hover"><PinFile paths={paths} path={path} /></div>
    </div>)}</div>}
    <div className="op-scroll">{patch ? <pre className={'op-code op-patch' + (wrap ? ' op-wrap' : '')}>{patch}</pre>
      : <Empty icon={GitCompare}>{files.length ? '没有可显示的文本差异' : '工作区没有改动'}</Empty>}</div>
  </>
}

const ForgeMemo = React.lazy(() => import('./ForgeMemo.jsx'))
function Memo(props) {
  const { session, sid, toast } = props
  const paths = usePaths(props)
  const readonly = memoLocked(props)
  const [legacy, saveLegacy] = useNoteValue(session.id, sid, 'memo', toast, readonly)
  return <ForgeMemo {...props} {...{ paths, readonly, legacy, saveLegacy }} />
}

const Changes=React.lazy(()=>import('./Changes.jsx'))
import {Sidecar} from './PluginPanels.jsx'
const Monitor=React.lazy(()=>import('./Monitor.jsx'))
const panels = { changes: Changes, artifacts: Changes, monitor: Monitor, service: Services, files: Files, file: Preview, diff: Diff, memo: Memo, context: Context, tree: Tree, agent: Agent, job: Jobs, terminal: Shell, browser: Browser, plugin: Browser }

export default function Panel(props) {
  const { session, tab, readonly, renderChat } = props
  if (tab.kind === 'chat') return renderChat(tab.sessionId, false, props.visible)
  // Layouts and detached windows can restore tabs without going through the dock menu.
  if (session.source === 'hermes' && ['terminal', 'service', 'changes', 'artifacts', 'sidecar', 'monitor'].includes(tab.kind)) {
    return <Empty>Hermes 只读历史不支持此面板</Empty>
  }
  if (!session.cwd && ['files', 'diff'].includes(tab.kind)) return <Empty>此会话未关联工作目录</Empty>
  // A separately installed, explicitly selected sidecar can share the id.
  // Native and restored legacy memo tabs never need a sidecar process.
  const legacyMemo = tab.pluginId === 'conversation-memo' && (!tab.sidecarId ||
    (tab.sidecarId === 'memo_panel' && (memoLocked(props) || !panelSettings(props)?.['conversation-memo']?.path)))
  const memo = tab.kind === 'memo' || legacyMemo
  const disabled = memo ? !memoEnabled(props) : (tab.pluginId || tab.kind === 'monitor') && !session.config?.plugins?.[tab.pluginId || 'local-comfyui']?.panel
  if (disabled) return <Empty>面板未启用<button onClick={props.settings}>管理插件</button></Empty>
  if(!memo && (tab.kind==='sidecar'||(tab.kind==='monitor'&&!tab.compact&&(!tab.pluginId||tab.pluginId==='local-comfyui'))))return <Sidecar {...props} tab={{pluginId:'local-comfyui',sidecarId:'comfy_monitor',...tab}}/>
  const View = memo ? Memo : panels[tab.kind]
  if (!View) return null
  const needsWorker = ['context', 'tree', 'agent'].includes(tab.kind)
  if ((needsWorker || tab.kind === 'job') && (readonly || (session.source || 'omp') !== 'omp')) return <Empty>只读会话无法连接 OMP 实时进程</Empty>
  if(tab.kind==='context'&&props.nativeMode)return <div className="forge-panel"><div className="op-scroll"><ContextBreakdown id={session.id}/></div></div>
  if(needsWorker&&props.nativeMode)return <Empty>此视图需要桌面连接。请先在原生终端中输入 /quit。</Empty>
  if(needsWorker && props.activate) return <Empty>查看实时信息需要连接本机 OMP<button className="op-action" onClick={()=>props.activate().catch(props.toast)}>连接会话</button></Empty>
  if(props.pop&&!readonly&&tab.kind==='agent'&&tab.agentId)return <div className="chat-scope">{props.renderAgent(tab.agentId)}</div>
  return <div className="forge-panel" key={`${session.id}:${tab.key || tab.kind}:${tab.path || tab.agentId || tab.jobId || ''}`}>
    <React.Suspense fallback={<Empty>正在打开…</Empty>}><View {...props} /></React.Suspense>
  </div>
}
