import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import {
  Archive, ArchiveRestore, ArrowDownWideNarrow, BellRing, Check, ChevronDown, ChevronRight, CircleAlert, Columns2, Copy,
  ArrowLeft, Ellipsis, Folder, FolderInput, FolderMinus, FolderOpen, FolderPlus, Folders, GitBranch, GitFork, House, LoaderCircle, MessagesSquare,
  ListFilter, LockKeyhole, Pencil, Puzzle, Pin, PinOff, Plus, Power, RefreshCw, RotateCw, Search, Settings, SlidersHorizontal, Square, SquarePen, Trash2, X,
} from 'lucide-react'
import { runWorkerAction } from './ProcessControls.jsx'
import ProjectDialog from './ProjectDialog.jsx'
import ScopeChanges from './ScopeChanges.jsx'
import { visibleActivity } from './activityState.js'
import {
  defaultFilters, displaySlots, folderOrder, linkFuseEntries, matchesSidebarFilters, moveFolder, moveWithinGroup, projectForest, promptTime, saveOrder,
  agyFolderOrder, sidebarCompare, sidebarOrder, updatedTime,
} from './sidebarSort.mjs'
import { bindProjectKeys, projectKey, folderName } from './projectCatalog.mjs'
import { hermesRows } from './hermesSidebar.mjs'
import './sidebar.css'
import './scope.css'

const dragType = 'application/x-forge-session'
const referenceType = 'application/x-revar-forge-session'
const rowHeight = 33
const previewLimit = 6
const projectDrag = 'application/x-revar-forge-project'
const groupLabels = { default: '默认模式', project: '项目模式', none: '对话模式' }
const groupHints = { default:'各层文件夹顺序固定，排序只影响文件夹内的对话', project:'按整棵子树的对话时间逐层排序，手动排序时固定文件夹顺序', none:'只显示对话，隐藏项目文件夹' }
const sortLabels = { default: '默认排序', created: '按时间排序', last_updated: '最新排序', custom: '手动排序', last_user_prompt: '最新提示词' }
const timeSortLabels = Object.fromEntries(Object.entries(sortLabels).filter(([key]) => key !== 'custom'))
const sortHints = { default:'按最近更新，项目模式下子项目的更新也计入上级', created:'按创建时间从新到旧，回复旧对话不改变创建时间', last_updated:'按最后更新时间从新到旧', last_user_prompt:'按最后一次用户输入时间排序', custom:'拖动同组对话调整顺序，新对话排在已排序对话之前' }
const pinnedGroup = { key: 'pinned', name: '已置顶' }

const sessionTitle = session => session.title?.trim() || session.preview?.trim() || '新对话'
const estimateSize = () => rowHeight

function relativeTime(timestamp, now) {
  if (!timestamp) return ''
  const minutes = Math.floor((now - timestamp) / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes}分`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}时`
  if (minutes < 10080) return `${Math.floor(minutes / 1440)}天`
  const date = new Date(timestamp)
  return `${date.getMonth() + 1}/${date.getDate()}`
}

function IconButton({ icon: Icon, title, ...props }) {
  return <button type="button" className="on-icon" title={title} aria-label={title} {...props}><Icon /></button>
}

function Menu({ menu, close, items, children }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const el = ref.current
    function place() {
      el.style.left = `${Math.max(6, Math.min(menu.x, innerWidth - el.offsetWidth - 6))}px`
      el.style.top = `${Math.max(6, Math.min(menu.y, innerHeight - el.offsetHeight - 6))}px`
    }
    place()
    el.scrollTop = 0
    const observer = new ResizeObserver(place)
    observer.observe(el)
    return () => observer.disconnect()
  }, [menu, items?.length])
  useLayoutEffect(() => {
    const el = ref.current
    el.querySelector('button')?.focus({ preventScroll: true })
    const outside = e => { if (!el.contains(e.target) && !menu.anchor?.contains(e.target)) close() }
    const escape = e => { if (e.key === 'Escape') close() }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
    }
  }, [menu])
  return createPortal(<div ref={ref} className={`on-menu${menu.view ? ' on-view-menu' : ''}`} role="menu" onContextMenu={e => e.preventDefault()}
    onKeyDown={e => {
      if (e.target.tagName === 'INPUT' || !['ArrowUp', 'ArrowDown'].includes(e.key)) return
      e.preventDefault()
      const buttons = [...ref.current.querySelectorAll('button:enabled')]
      buttons[(buttons.indexOf(document.activeElement) + (e.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length]?.focus()
    }}>
    {children || items.map(([Icon, label, action, className]) => <button key={label} role="menuitem" className={className} onClick={() => { close(); action() }}><Icon />{label}</button>)}
  </div>, document.body)
}

function Choices({ title, labels, value, onChange, hints }) {
  return <div role="group" aria-label={title}>
    <div className="on-menu-label">{title}</div>
    {Object.entries(labels).map(([key, label]) => <button key={key} role="menuitemradio" aria-checked={key === String(value)}
      title={hints?.[key]} onClick={() => onChange(key)}><Check />{label}</button>)}
  </div>
}

function Toggle({ checked, onChange, children }) {
  return <button role="menuitemcheckbox" aria-checked={checked} onClick={() => onChange(!checked)}><Check />{children}</button>
}

function ViewMenu({ view, close, layout, patch, archive, setArchive, filter, setFilter, filtered, changeSort }) {
  const { source, groupBy, sortBy, pinSortBy, filters } = layout
  const setFilters = changes => patch({ filters: { ...filters, ...changes } })
  if (view === 'group') return <Choices title="分组方式" labels={groupLabels} hints={groupHints} value={groupBy}
    onChange={value => { patch({ groupBy:value }); close() }} />
  if (view === 'sort' || view === 'pins') return <Choices title={view === 'pins' ? '置顶排序方式' : '排序方式'} labels={source === 'hermes' ? timeSortLabels : sortLabels}
    hints={sortHints} value={view === 'pins' ? pinSortBy : sortBy} onChange={value => changeSort(value, view === 'pins')} />
  return <>
    <Choices title="最近活动" labels={{ 0: '全部时间', 7: '最近 7 天', 14: '最近 14 天', 30: '最近 30 天', range: '指定日期' }}
      value={filters.days} onChange={days => setFilters(days === 'range' ? { days } : { days:Number(days), start:'', end:'' })} />
    {filters.days === 'range' && <div className="on-dates">
      <label>开始日期<input aria-label="开始日期" type="date" value={filters.start} max={filters.end || undefined}
        onChange={e => setFilters({ start:e.target.value })}/></label>
      <label>结束日期<input aria-label="结束日期" type="date" value={filters.end} min={filters.start || undefined}
        onChange={e => setFilters({ end:e.target.value })}/></label>
      {filters.end && filters.start > filters.end && <small role="alert">结束日期不能早于开始日期</small>}
    </div>}
    {source === 'omp' ? <Choices title="对话状态" labels={{'':'全部状态', unread:'未读', waiting:'等待处理', error:'失败', busy:'运行中'}} value={filter} onChange={setFilter}/> : source === 'agy' && <>
      <Choices title="环境" labels={{ all: '全部', local: '本机', remote: '远程' }} value={filters.environment}
        onChange={environment => setFilters({ environment })} />
      <div role="group" aria-label="对话类型">
        <Toggle checked={filters.automations} onChange={automations => setFilters({ automations })}>显示自动化</Toggle>
        <Toggle checked={filters.plugins} onChange={plugins => setFilters({ plugins })}>显示插件</Toggle>
      </div>
    </>}
    <div role="group" aria-label="归档和重置">
      {source !== 'hermes' && <Toggle checked={archive} onChange={setArchive}>仅归档</Toggle>}
      <button role="menuitem" disabled={!filtered && !filter && !archive} onClick={() => { patch({ filters: defaultFilters }); setFilter(''); setArchive(false) }}><RotateCw />重置筛选器</button>
    </div>
  </>
}

function Activity({ state }) {
  if (state?.waiting) return <BellRing className="os-waiting" aria-label="等待处理" />
  if (state?.busy) return <i className="on-busy os-busy" title="运行中" aria-label="运行中" />
  if (state?.error) return <CircleAlert className="os-failed" aria-label="任务失败" />
  if (state?.unread) return <i className="os-unread" title="有未读回复" aria-label="有未读回复" />
}

function groupActivity(entries) {
  return {
    waiting: entries.some(entry => entry.waiting), error: entries.some(entry => entry.error),
    busy: entries.some(entry => entry.busy), unread: entries.some(entry => entry.unread),
  }
}

function EditDialog({ dialog, projects, hiddenProjects, save, close, toast, standalone }) {
  const ref = useRef(null)
  const { entry, group, mode } = dialog
  const moving = mode === 'move'
  const creating = mode === 'create'
  const choosing = moving || creating
  const [text, setText] = useState(choosing ? '' : group?.name || sessionTitle(entry.session))
  const [target, setTarget] = useState(choosing ? group : null)
  const [relocate, setRelocate] = useState(false)
  const [suggesting, setSuggesting] = useState(false)
  const [suggestionError, setSuggestionError] = useState('')
  async function suggest() {
    setSuggesting(true)
    setSuggestionError('')
    try { setText(await window.forge.call('suggestTitle', { id:entry.worker.id, sid:entry.sid })) }
    catch (error) { setSuggestionError(error.message.replace(/^Error invoking remote method '.*?': Error: /, '')) }
    finally { setSuggesting(false) }
  }
  const [pending, setPending] = useState(false)
  const [templates, setTemplates] = useState([])
  const [templateId, setTemplateId] = useState('')
  const [preview, setPreview] = useState(null)
  const template = templates.find(item => item.id === templateId)
  const changeCwd = moving && target?.cwd && entry.session.source === 'omp' && projectKey(entry.session.cwd) !== projectKey(target.cwd)
  const to = changeCwd && relocate ? target.cwd : ''
  const treeMove = moving && target && (standalone || target.projectId || entry.project.projectId)
  const reviewCwd = treeMove ? target.key + ':' + to : to || (template && target?.key)
  useEffect(() => {
    if (!creating) return
    let live = true
    window.forge.call('scopeGet').then(data => { if (live) setTemplates(data.templates) }, error => toast(error.message))
    return () => { live = false }
  }, [creating])
  useEffect(() => {
    if (!reviewCwd) { setPreview(null); return }
    let live = true
    const params = moving ? { id: entry.sid, cwd: entry.session.cwd, to:to || (standalone && !target.projectId ? target.cwd : undefined), toProjectId:target.projectId || null } :
      { cwd:target.cwd, projectId:target.projectId, patch:template.config, scope:'session' }
    window.forge.call('scopePreview', params).then(
      result => { if (live) setPreview({ reviewCwd, template, ...result }) },
      error => { if (live) setPreview({ reviewCwd, template, error: error.message }) },
    )
    return () => { live = false }
  }, [reviewCwd, entry, to, template, standalone])
  const reviewed = preview?.reviewCwd === reviewCwd && preview?.template === template
  const canSubmit = choosing ? target && (!reviewCwd || (reviewed && !preview.error)) : text.trim()
  const title = moving ? '移动到项目' : creating ? '选择新对话的项目' : group ? '重命名项目' : '重命名对话'
  useLayoutEffect(() => {
    const el = ref.current
    el.showModal()
    el.querySelector('input[type=text]')?.select()
    return () => el.close()
  }, [])
  async function pick() {
    try {
      const cwd = await window.forge.call('pick', { kind: 'folder' })
      if (cwd) setTarget(projects.get(projectKey(cwd)) || { key: projectKey(cwd), cwd, name: folderName(cwd) })
    } catch (error) { toast(error.message) }
  }
  async function submit(e) {
    e.preventDefault()
    if (pending || suggesting || !canSubmit) return
    setPending(true)
    try {
      if (await save(dialog, target, text.trim(), Boolean(to), template) !== false) close()
    } catch (error) { toast(error.message) }
    finally { setPending(false) }
  }
  const options = choosing && !target ? [...projects.values()].filter(p => !p.agy && p.cwd && (p.projectId || p.listed) && !hiddenProjects[p.key] && `${p.title || p.name} ${p.cwd}`.toLowerCase().includes(text.trim().toLowerCase())) : []
  return createPortal(<dialog ref={ref} className="on-dialog" aria-label={title} onCancel={e => { e.preventDefault(); if (!pending) close() }}>
    <form onSubmit={submit}>
      <header>{title}<IconButton title="关闭" icon={X} disabled={pending} onClick={close} /></header>
      {moving && <div className="on-sub" title={sessionTitle(entry.session)}>{sessionTitle(entry.session)}</div>}
      {creating && <label className="os-create-template">会话模板<select disabled={pending} value={templateId} onChange={e => {
        const choice = templates.find(item => item.id === e.target.value)
        setTemplateId(e.target.value)
        if (choice?.cwd) setTarget(projects.get(projectKey(choice.cwd)) || { key: projectKey(choice.cwd), name: folderName(choice.cwd), cwd: choice.cwd })
      }}><option value="">普通对话 · 继承项目设置</option>
        {templates.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>}
      {template && <p>模板覆盖项目中对应的设置。{!target && template.config.instructions}</p>}
      {!target && <input type="text" aria-label={choosing ? '筛选项目' : title} placeholder={choosing ? '按名称或路径查找项目' : '名称'} value={text} disabled={pending || suggesting}
        onChange={e => setText(e.target.value)} />}
      {mode === 'rename' && entry?.worker && !entry.root && <>
        <button type="button" className="on-pick" disabled={pending || suggesting} onClick={suggest}>{suggesting ? '正在生成…' : 'AI 建议标题'}</button>
        {suggestionError ? <p role="alert">{suggestionError}</p> : <p>使用命名模型概括最近的用户发言，可能产生费用。点击保存后生效。</p>}
      </>}
      {choosing && (target ? <>
        <button type="button" className="on-choice" disabled={pending} onClick={() => { setTarget(null); setRelocate(false); setText('') }}>
          <Folder /><span>{target.title || target.name}<small>{target.cwd}</small></span><ChevronDown />
        </button>
        {changeCwd && <label><input type="checkbox" disabled={pending || entry.busy || entry.session.held} checked={relocate} onChange={e => setRelocate(e.target.checked)} />同时更改 OMP 工作目录</label>}
        {moving && <p>{treeMove ? '保留对话独立设置，其余设置随项目变更。运行中的进程下次启动时加载新配置。' : to ? '项目文件保留在原处。会话独立设置会保留，其余项继承新项目。' : entry.busy && changeCwd ? '对话运行中，只能调整分组。' : '仅调整侧栏分组，保留原工作目录及继承设置。'}</p>}
        {reviewCwd && (!reviewed ? <p>正在比较项目设置…</p> : preview.error ? <p role="alert">{preview.error}</p> : <ScopeChanges {...preview}/>)}
      </> : <>
        <div className="on-options">
          {options.map(p => <button type="button" className="on-choice" key={p.key} onClick={() => setTarget(p)}><Folder /><span>{p.title || p.name}<small>{p.cwd}</small></span>{entry?.project.key === p.key && <Check />}</button>)}
          {!options.length && <p>没有匹配的项目</p>}
        </div>
        <button type="button" className="on-pick" onClick={pick}><FolderPlus />选择其他文件夹…</button>
      </>)}
      <footer><button type="button" disabled={pending} onClick={close}>取消</button>
        <button className="primary" type="submit" disabled={pending || suggesting || !canSubmit}>{pending ? '处理中…' : moving ? '移动' : creating ? '新建对话' : '保存'}</button></footer>
    </form>
  </dialog>, document.body)
}

function deleteBlockReason(entry, native, workers) {
  if (!entry) return '找不到这条对话，请刷新会话列表。'
  const { session, sid, busy, waiting } = entry
  if (native[session.id] || native[sid] || Object.values(native).some(mode => mode?.sid === sid)) {
    return '对话正在原生模式下打开，请先退出原生终端再删除。'
  }
  if (session.held || workers.some(w => w.held && (w.id === session.id || w.id === sid || w.sid === sid))) {
    return '对话正被其他进程占用，请先在对应的终端或应用中释放会话。'
  }
  if (busy || waiting) return '对话仍有任务在运行或等待处理，请先停止任务或等待任务结束。'
}

function DeleteDialog({ session, project, count, blocked, remove, close }) {
  const ref = useRef(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  useLayoutEffect(() => {
    const el = ref.current
    el.showModal()
    el.querySelector('button[type=submit]:enabled')?.focus()
    return () => el.close()
  }, [])
  async function submit(e) {
    e.preventDefault()
    if (pending || blocked) return
    setPending(true)
    setError('')
    try {
      await remove()
      close()
    } catch (err) {
      setError(err?.message || (typeof err === 'string' && err) || '删除对话失败，请刷新会话列表后重试。')
      setPending(false)
    }
  }
  return createPortal(<dialog ref={ref} className="on-dialog" aria-labelledby="on-delete-title" aria-describedby="on-delete-name on-delete-info"
    onCancel={e => { e.preventDefault(); if (!pending) close() }}>
    <form onSubmit={submit}>
      <header id="on-delete-title">{project ? '从列表移除项目？' : '删除对话？'}</header>
      <div id="on-delete-name">{project ? project.title || project.cwd : sessionTitle(session)}</div>
      <p id="on-delete-info">{project
        ? project.projectId ? '移除此项目及本层设置。子项目与对话上移一级，顶层对话恢复按工作目录分组。保留磁盘文件和全部对话历史。' : `此项目有 ${count} 条对话。移除后仍可搜索这些对话，正在运行的任务会继续，磁盘文件不会删除。重新添加此文件夹即可恢复项目分组。`
        : '对话记录、草稿和书签将永久删除，无法恢复。'}</p>
      {!pending && (blocked || error) && <p role="alert">{blocked || error}</p>}
      <footer>
        <button type="button" disabled={pending} onClick={close}>取消</button>
        <button type="submit" className="on-danger" disabled={pending || !!blocked}>{project ? '移除项目' : pending ? '正在删除…' : '删除对话'}</button>
      </footer>
    </form>
  </dialog>, document.body)
}

function useFuseLinks(workers) {
  const [links, setLinks] = useState([])
  const ids = JSON.stringify(workers.map(w => w.id).sort())
  useEffect(() => {
    let stale = false, timer, pending = false, again = false
    const read = async () => {
      timer = undefined
      if (pending) { again = true; return }
      pending = true
      try {
        let groups
        try { groups = await window.forge.call('fuseLinks') }
        catch {
          // A window-only reload may still have the previous desktop host.
          groups = (await Promise.all(JSON.parse(ids).map(id => window.forge.call('fuseState', {id})
            .then(s => s.groups || [], () => [])))).flat()
        }
        if (!stale && Array.isArray(groups)) {
          const next = [...new Map(groups.map(({sid,rootSid,name,status}) => [sid,{sid,rootSid,name,status}])).values()]
          setLinks(old => JSON.stringify(old) === JSON.stringify(next) ? old : next)
        }
      } finally {
        pending = false
        if (!stale && again) { again = false; void read() }
      }
    }
    void read()
    const off = window.forge.on(e => {
      if (e.type === 'fuse' && !timer) timer = setTimeout(read, 250)
    })
    return () => { stale = true; clearTimeout(timer); off() }
  }, [ids])
  return links
}

export default function Sidebar({ tree, setTree, catalog, resolveProject, readArchiveList, standalone, saved, setLayout, agySidebar, hermesSidebar, sources, sourceLabel, sessions, activeId, workers, native, activity, onSelect, onNew, onRename, onMove, onDelete, onSplit, onSettings, onPlugins, onConfigure, toast, refresh }) {
  const source = sources.some(([id]) => id === saved.source) ? saved.source : sources[0]?.[0] || 'omp'
  const agyView = source === 'agy' && agySidebar
  const hermesView = source === 'hermes' && hermesSidebar
  const nativeView = agyView || hermesView
  const [entered, enter] = useState(null)
  // Only explicit local overrides belong in storage. Read native defaults again on refresh.
  const layout = useMemo(() => {
    if (!nativeView) return saved
    const local = saved[source] || {}
    return { ...saved, groupBy:nativeView.groupBy, sortBy:nativeView.sortBy, pinSortBy:nativeView.pinSortBy,
      filters:defaultFilters, ...local, closed:{...nativeView.closed,...local.closed}, expanded:{...nativeView.expanded,...local.expanded} }
  }, [saved, nativeView, source])
  const [archive, setArchive] = useState(false)
  const [filter, setFilter] = useState('')
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState(null)
  const [promptTimes, setPromptTimes] = useState({})
  const [cursor, setCursor] = useState(null)
  const [menu, setMenu] = useState(null)
  const [dialog, setDialog] = useState(null)
  const [dropKey, setDropKey] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [now, setNow] = useState(Date.now)
  const input = useRef(null)
  const scroll = useRef(null)
  const projectScroll = useRef(null)
  const movedSession = useRef(null)
  const dragging = useRef(null)
  const folderDrag = useRef(null)
  const savingMove = useRef(false)
  const displayed = useRef({ main: new Map(), filtered: new Map() })
  const [dragSource, setDragSource] = useState(null)
  const [hoverOpen, setHoverOpen] = useState(null)
  const [placement, setPlacement] = useState(null)
  const fuseLinks = useFuseLinks(workers)
  const [openFamilies, setOpenFamilies] = useState(() => new Set())
  function toggleFamily(sid) {
    setOpenFamilies(previous => {
      const next = new Set(previous)
      if (!next.delete(sid)) next.add(sid)
      return next
    })
  }
  const hermes = source === 'hermes'
  const readonly = source === 'omp-legacy' || hermes
  const localSearch = source === 'agy' || hermes
  const { groupBy, pinSortBy, filters, meta, expanded, hiddenProjects } = layout
  const sortBy = hermes && layout.sortBy === 'custom' ? 'default' : layout.sortBy
  const closed = useMemo(() => hoverOpen ? {...layout.closed, ...hoverOpen} : layout.closed, [layout.closed, hoverOpen])
  const fixedFolders = groupBy === 'default' || sortBy === 'custom'
  useEffect(() => { setArchive(!!agyView?.archivedOnly); setFilter(''); setMenu(null) }, [source, agyView?.archivedOnly])
  useEffect(() => { enter(null) }, [source, groupBy])
  const filtered = !!filters.days || (source === 'agy' && (filters.environment !== 'all' || !filters.plugins || !filters.automations))
  const text = query.trim().toLowerCase()
  const searching = text && !localSearch && (matches?.text !== text || matches?.source !== source)
  const patch = changes => setLayout(prev => {
    if (!nativeView) return { ...prev, ...changes }
    const next = { ...prev, [source]:{...prev[source]} }
    for (const [field, value] of Object.entries(changes)) {
      if (field === 'closed' || field === 'expanded') {
        const overrides = { ...next[source][field] }
        for (const [key, flag] of Object.entries(value)) if (layout[field][key] !== flag) overrides[key] = flag
        next[source][field] = overrides
      } else if (['groupBy','sortBy','pinSortBy','filters'].includes(field)) next[source][field] = value
      else next[field] = value
    }
    return next
  })
  const updateEntry = (entry, changes) => setLayout(prev => ({ ...prev, meta: { ...prev.meta, [entry.key]: { ...prev.meta[entry.key], ...changes } } }))

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000)
    const shortcut = e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && !document.querySelector('dialog[open]')) {
        e.preventDefault()
        setMenu(null)
        input.current?.focus()
        input.current?.select()
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => { clearInterval(timer); window.removeEventListener('keydown', shortcut) }
  }, [])
  useEffect(() => {
    setMatches(null)
    if (!text || localSearch) return
    let stale = false
    const timer = setTimeout(async () => {
      try {
        const ids = await window.forge.call(source === 'omp-legacy' ? 'legacySearch' : 'search', { text })
        if (!stale) setMatches({ source, text, ids: new Set(ids) })
      } catch (error) {
        if (!stale) { setMatches({ source, text, ids: new Set() }); toast(`正文搜索失败：${error.message}`) }
      }
    }, 300)
    return () => { stale = true; clearTimeout(timer) }
  }, [text, source])

  // Search merges pins into the main list. Include file revisions so refreshing
  // an externally edited journal also refreshes its last prompt.
  const separatePins = !text && !archive
  const promptFiles = useMemo(() => {
    if (localSearch || (sortBy !== 'last_user_prompt' && (!separatePins || pinSortBy !== 'last_user_prompt'))) return ''
    const files = []
    for (const session of sessions) {
      if ((session.source || 'omp') !== source || session.fresh || session.lastPrompt) continue
      const id = session.sid || session.id
      const data = meta[`session:${id}`] || meta[`session:${session.id}`]
      if ((separatePins && data?.pinned ? pinSortBy : sortBy) === 'last_user_prompt') files.push([id, session.changed ?? session.updated])
    }
    return files.length ? JSON.stringify(files) : ''
  }, [source, sortBy, pinSortBy, separatePins, sessions, meta])
  useEffect(() => {
    if (!promptFiles) return
    let stale = false
    window.forge.call('promptTimes', { source, ids: JSON.parse(promptFiles).map(([id]) => id) }).then(
      times => { if (!stale) setPromptTimes(times) },
      error => { if (!stale) toast(`无法读取历史提示词时间：${error.message}`) },
    )
    return () => { stale = true }
  }, [promptFiles, source])

  const { projects, entries, active } = useMemo(() => {
    const projects = new Map(catalog)
    const entries = new Map()
    function project(cwd, name) {
      const key = projectKey(cwd)
      if (!projects.has(key)) projects.set(key, { key, cwd, name: name || folderName(cwd) })
      return projects.get(key)
    }
    for (const p of agySidebar?.projects || []) projects.set(p.key, { ...p, agy:true })
    for (const p of hermesSidebar?.projects || []) projects.set(p.key, p)
    const live = new Map()
    for (const worker of workers) {
      if (native[worker.id] || worker.held) continue
      live.set(worker.id, worker)
      if (worker.sid) live.set(worker.sid, worker)
    }
    for (const session of sessions) {
      const worker = (session.source || 'omp') === 'omp' && !session.held && !native[session.id]
        ? live.get(session.id) || live.get(session.sid) : undefined
      const referenceId = session.source && session.source !== 'omp' ? session.id : session.sid || worker?.sid || (!session.fresh && session.id)
      const sid = referenceId || session.id
      const key = `session:${sid}`
      const local = meta[key] || meta[`session:${session.id}`] || {}
      const data = session.hermesMeta || (session.agyMeta ? { ...session.agyMeta, ...local } : local)
      if (session.agyProject && !projects.has(session.agyProject)) {
        projects.set(session.agyProject, { key:session.agyProject, agy:true, standalone:session.agyStandalone,
          cwd:session.agyStandalone ? '' : session.cwd, name:session.agyName || folderName(session.cwd) })
      }
      const group = projects.get(session.hermesProject || session.agyProject) || projects.get('project:' + session.projectId) || project(data.cwd || session.cwd)
      const status = visibleActivity(activity?.[worker?.id || session.id] || activity?.[sid], worker)
      entries.set(session.id, { key, sid, referenceId, data, session, worker, project: group, busy: status.busy, waiting: status.waiting,
        updated: updatedTime(session, status), lastPrompt: promptTime(session, status, promptTimes[sid]),
        error: status.error, unread: status.unread, preview: status.preview || session.preview })
    }
    linkFuseEntries(entries, fuseLinks)
    return { projects, entries, active: entries.get(activeId) }
  }, [sessions, workers, native, activeId, catalog, meta, activity, promptTimes, fuseLinks, agySidebar, hermesSidebar])

  const order = useMemo(() => {
    const keys = source === 'omp' ? layout.projects.map(p => projectKey(p.cwd)) : []
    if (source === 'omp') for (const p of projects.values()) if (p.projectId) keys.push(p.key)
    for (const entry of entries.values()) if ((entry.session.source || 'omp') === source) keys.push(entry.project.key)
    const savedOrder = layout.projectOrder[source]
    return folderOrder(agyView && !savedOrder?.some(k => k.startsWith('agy-project:')) ? agyView.order : savedOrder, keys)
  }, [entries, projects, layout.projectOrder, layout.projects, source, agyView])
  useEffect(() => {
    if (!hermes && source !== 'agy' && order.length && order !== layout.projectOrder[source]) patch({projectOrder:{...layout.projectOrder, [source]:order}})
  }, [order, source, layout.projectOrder])

  // A freshly created tab receives its durable history ID when the worker connects.
  useEffect(() => {
    let next
    for (const { id, sid } of workers) {
      if (!sid || sid === id || !meta[`session:${id}`]) continue
      next ||= { ...meta }
      next[`session:${sid}`] ||= next[`session:${id}`]
      delete next[`session:${id}`]
    }
    if (next) patch({ meta: next })
  }, [workers, meta])

  const { all, allPins, archived } = useMemo(() => {
    const all = [], allPins = []
    let archived = 0
    for (const entry of entries.values()) {
      const { session, data } = entry
      if ((session.source || 'omp') !== source || (session.agyHidden ?? (source === 'agy' && session.parent))) continue
      if (data.archived) archived++
      if (archive ? !data.archived : !text && data.archived) continue
      ;((entry.root || entry).data.pinned && separatePins ? allPins : all).push(entry)
    }
    all.sort(sidebarCompare(hermesView?.manual && groupBy === 'none' && sortBy === 'default' ? 'custom' : sortBy))
    allPins.sort(sidebarCompare(hermesView && pinSortBy === 'default' ? 'custom' : pinSortBy, 'pinOrder'))
    return { all, allPins, archived }
  }, [entries, source, archive, separatePins, groupBy, sortBy, pinSortBy, hermesView])

  const temporary = !!(text || filter || filtered || archive)
  const view = temporary ? JSON.stringify([source, archive, text, filter, filters]) : source
  const mainScope = `${groupBy}:${view}`, pinScope = `pinned:${view}`
  const { rows, count, groups, lines, families, mainOrder, pinOrder } = useMemo(() => {
    const history = temporary ? displayed.current.filtered : displayed.current.main
    const mainOrder = sidebarOrder(hermesView ? 'custom' : sortBy, history.get(mainScope))
    const pinOrder = sidebarOrder(hermesView ? 'custom' : pinSortBy, history.get(pinScope))
    const rows = [], groups = new Map(), lines = new Map()
    const hits = matches?.source === source && matches.text === text ? matches.ids : null
    function visible(entry) {
      if (filter && !entry[filter]) return false
      if (filtered && !matchesSidebarFilters(entry, filters, now)) return false
      return !text || hits?.has(entry.sid) || hits?.has(entry.session.id) || sessionTitle(entry.session).toLowerCase().includes(text) || entry.preview?.toLowerCase().includes(text)
    }
    const list = text || filter || filtered ? all.filter(visible) : all
    const pins = filter || filtered ? allPins.filter(visible) : allPins
    const count = list.length + pins.length
    // Keep each visible Fuse family together, including under a pinned root.
    // Filtering never adds an unrelated or out-of-range message back to the list.
    const present = new Set([...list, ...pins]), families = new Map()
    for (const entry of present) if (entry.root && present.has(entry.root)) {
      if (!families.has(entry.root)) families.set(entry.root, [])
      families.get(entry.root).push(entry)
    }
    // The ledger is append-only by first dispatch. Activity ticks may update
    // badges and timestamps but cannot shuffle the captains within a family.
    for (const members of families.values()) members.sort((a,b) => a.fuseRank - b.fuseRank)
    const primary = entry => !entry.root || !present.has(entry.root)
    function append(entry) {
      rows.push(entry)
      const children = families.get(entry)
      if (!children || (!text && !openFamilies.has(entry.sid))) return
      lines.set(entry, 'first')
      for (const child of children) {
        lines.set(child, child === children.at(-1) ? 'last' : 'middle')
        rows.push(child)
      }
    }
    if (pins.length || (hermesView && separatePins && !filtered && list.length)) {
      groups.set('pinned', pinOrder.arrange('pinned', pins.filter(primary)))
      rows.push({ ...pinnedGroup, size: pins.length, ...groupActivity(pins) })
      if (!closed.pinned) {
        groups.get('pinned').forEach(append)
        if (!pins.length) rows.push({key:'hermes-pins-help',hint:'在 Hermes 置顶后刷新即可显示'})
      }
    }
    if (archive || groupBy === 'none' || text) {
      groups.set('none', mainOrder.arrange('none', list.filter(primary)))
      const items = groups.get('none')
      if (agyView && !archive && !text && items.length) {
        rows.push({ key:'agy-main', name:'对话', size:items.length, agy:true })
        if (!closed['agy-main']) {
          const key = 'agy-project:all', limit = 30
          items.slice(0, expanded[key] ? items.length : limit).forEach(append)
          if (items.length > limit) rows.push({ key:'more:agy-all', more:key, size:items.length, limit })
        }
      } else items.forEach(append)
    } else if (hermesView) {
      hermesRows({projects:hermesView.projects, list, groups, closed, expanded, active, entered, filtered, groupBy, append, rows})
    } else {
      if (source === 'omp') {
        for (const p of projects.values()) if (p.projectId) groups.set(p.key, [])
        for (const p of layout.projects) groups.set(projectKey(p.cwd), [])
      }
      for (const entry of list) {
        if (!primary(entry)) continue
        const key = entry.project.key
        if (source === 'omp' && hiddenProjects[key]) continue
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(entry)
      }
      for (const [key, members] of groups) {
        if (key !== 'pinned') groups.set(key, mainOrder.arrange(key, members))
      }
      function appendFolder({key,entries:children,all,children:subfolders}) {
        if (!all.length && (filter || filtered)) return
        const members = all.flatMap(e => [e, ...(families.get(e) || [])])
        rows.push({ ...projects.get(key), size:members.length, ...groupActivity(members) })
        if (closed[key]) return
        subfolders.forEach(appendFolder)
        const limit = projects.get(key).standalone ? Infinity : previewLimit
        if (expanded[key] || children.length <= limit) children.forEach(append)
        else {
          children.slice(0, previewLimit).forEach(append)
          const selected = active?.root && present.has(active.root) ? active.root : active
          if (children.indexOf(selected) >= previewLimit) append(selected)
        }
        if (children.length > limit) rows.push({ key: `more:${key}`, more: key, size: children.length, depth:projects.get(key).depth })
      }
      if (agyView) {
        const manual = layout.projectOrder.agy
        const keys = agyFolderOrder(groups, projects, agyView, manual?.some(key => key.startsWith('agy-project:')) ? manual : null)
        const folders = keys.filter(key => !projects.get(key).standalone)
        if (folders.length) rows.push({ key:'agy-main', name:'项目', size:folders.length, agy:true })
        for (const key of keys) {
          if (!closed['agy-main'] || projects.get(key).standalone) appendFolder({key, entries:groups.get(key), all:groups.get(key), children:[]})
        }
      } else projectForest(groups, projects, groupBy, sortBy, order, mainOrder).forEach(appendFolder)
    }
    return { rows, count, groups, lines, families, mainOrder, pinOrder }
  }, [all, allPins, source, text, matches, archive, groupBy, sortBy, pinSortBy, temporary, mainScope, pinScope, order, active, closed, expanded, openFamilies, projects, layout.projects, layout.projectOrder, agyView, hermesView, entered, separatePins, hiddenProjects, filter, filtered, filters, now])

  useLayoutEffect(() => {
    const history = temporary ? displayed.current.filtered : displayed.current.main
    function remember(scope, snapshot) {
      history.delete(scope)
      if (snapshot.size) history.set(scope, snapshot)
    }
    remember(mainScope, mainOrder.next)
    remember(pinScope, pinOrder.next)
    // Bound search and filter history without evicting the unfiltered views.
    while (temporary && history.size > 16) history.delete(history.keys().next().value)
  }, [temporary, mainScope, pinScope, mainOrder, pinOrder])

  function sectionKey(entry) {
    const head = entry.root || entry
    if (head.data.pinned) return 'pinned'
    return groupBy === 'none' ? 'none' : head.project.key
  }

  function reveal(key, entry) {
    const group = projects.get(key)
    if (hermesView && entered && entered !== key && key !== 'pinned') enter(null)
    const chain = hermesView && group && !group.messaging ? ['hermes-main',key,entry?.session.hermesLane?.key].filter(Boolean) :
      agyView && (key === 'none' || (group?.agy && !group.standalone)) ? ['agy-main',key] : group?.chain || [key]
    if (chain.some(k => closed[k])) patch({ closed: { ...closed, ...Object.fromEntries(chain.map(k => [k,false])) } })
  }
  const getItemKey = useCallback(index => rows[index].key, [rows])
  // Chromium cancels a native drag if virtualization unmounts the source row.
  const rangeExtractor = useCallback(range => {
    const visible = defaultRangeExtractor(range)
    if (dragSource) {
      const index = rows.findIndex(row => row.key === dragSource)
      if (index >= 0 && !visible.includes(index)) return [...visible, index].sort((a,b) => a-b)
    }
    return visible
  }, [rows, dragSource])
  const virtual = useVirtualizer({ count: rows.length, getScrollElement: () => scroll.current, estimateSize,
    getItemKey, rangeExtractor, overscan: 8 })
  const previousId = useRef(null)
  const sourceRequest = useRef(0)
  async function chooseSource(value) {
    const ticket = ++sourceRequest.current
    try {
      if (value !== 'omp') await readArchiveList(value)
      if (ticket !== sourceRequest.current) return
      patch({source:value}); setArchive(false); setFilter('')
    } catch (error) { if (ticket === sourceRequest.current) toast(error.message) }
  }
  useEffect(() => {
    if (!active || previousId.current === activeId) return
    previousId.current = activeId
    ++sourceRequest.current
    const key = sectionKey(active)
    reveal(key, active)
    if (source !== active.session.source && sources.some(([id]) => id === active.session.source)) patch({ source: active.session.source })
    setArchive(Boolean(active.data.archived))
  }, [active, activeId])
  useLayoutEffect(() => {
    const index = !text && active ? rows.indexOf(active.root && !lines.has(active) && rows.includes(active.root) ? active.root : active) : -1
    if (index >= 0) virtual.scrollToIndex(index, { align: 'auto' })
    else scroll.current.scrollTop = 0
  }, [activeId, source, groupBy, archive, text, filter, active?.project.key, active?.data.pinned])
  useLayoutEffect(() => {
    // The updated tree can arrive after projectEdit resolves.
    const moved = movedSession.current
    if (moved) {
      const index = rows.findIndex(row => row.key === moved.key && row.project?.key === moved.group)
      if (index >= 0) {
        movedSession.current = null
        virtual.scrollToIndex(index, {align:'auto'})
        return
      }
    }
    const target = projectScroll.current
    if (!target) return
    const index = rows.findIndex(row => target === 'first' ? row.projectId : row.key === target)
    if (index < 0 && target !== 'first') return
    projectScroll.current = null
    if (index < 0) scroll.current.scrollTop = 0
    else virtual.scrollToIndex(index, { align: target === 'first' ? 'start' : 'auto' })
  }, [rows])

  function choose(entry) {
    setQuery('')
    setFilter('')
    setCursor(null)
    if (text) {
      setArchive(Boolean(entry.data.archived))
      const key = sectionKey(entry)
      reveal(key, entry)
      input.current.blur()
    }
    onSelect(entry.session)
  }
  function searchKey(e) {
    if (e.key === 'Escape') { setQuery(''); input.current.blur() }
    if (!text || !rows.length) return
    const index = cursor ? rows.findIndex(item => item.key === cursor) : -1
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) choose(rows[Math.max(index, 0)])
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = e.key === 'ArrowDown' ? (index + 1) % rows.length : index <= 0 ? rows.length - 1 : index - 1
      setCursor(rows[next].key)
      virtual.scrollToIndex(next, { align: 'auto' })
    }
  }
  function showMenu(e, item) {
    e.preventDefault()
    const box = e.currentTarget.getBoundingClientRect()
    setMenu({ ...item, x: e.type === 'contextmenu' ? e.clientX : box.right - 12, y: e.type === 'contextmenu' ? e.clientY : box.bottom })
  }
  function showView(e, view) {
    const anchor = e.currentTarget
    const box = anchor.getBoundingClientRect()
    setMenu(prev => prev?.anchor === anchor ? null : { view, anchor, x: box.left, y: box.bottom })
  }
  function changeSort(value, pinned) {
    const field = pinned ? 'pinOrder' : 'order'
    const items = pinned ? allPins : all
    const changes = { [pinned ? 'pinSortBy' : 'sortBy']: value }
    if (value === 'custom' && !items.some(item => item.data[field] != null)) changes.meta = saveOrder(meta, displaySlots(items, groups), field)
    patch(changes)
    setMenu(null)
    scroll.current.scrollTop = 0
  }
  function remember(group, name) {
    setLayout(prev => {
      const hiddenProjects = { ...prev.hiddenProjects }
      delete hiddenProjects[group.key]
      const pinned = prev.projects.some(p => projectKey(p.cwd) === group.key)
      const projects = pinned ? prev.projects.map(p => projectKey(p.cwd) === group.key ? {...p,name} : p) : [{ cwd:group.cwd, name }, ...prev.projects]
      const prior = prev.projectOrder.omp || []
      const projectOrder = prior.includes(group.key) && !prev.hiddenProjects[group.key] ? prev.projectOrder :
        {...prev.projectOrder, omp:[group.key, ...prior.filter(k => k !== group.key)]}
      return { ...prev, hiddenProjects, projectOrder, projects,
        closed: { ...prev.closed, [group.key]: false } }
    })
  }
  function projectCount(group) {
    return [...entries.values()].filter(e => e.project.key === group.key && e.session.source === 'omp').length
  }
  async function removeProject(group) {
    if (group.projectId) return window.forge.call('projectEdit', {action:'remove',projectId:group.projectId})
    const key = group.key, hasHistory = projectCount(group) > 0
    setLayout(prev => {
      const hiddenProjects = { ...prev.hiddenProjects }, closed = { ...prev.closed }, expanded = { ...prev.expanded }
      // Unregister empty folders. Also suppress automatic grouping for folders
      // populated by OMP history, without changing any conversation's cwd.
      if (hasHistory) hiddenProjects[key] = true
      delete closed[key]; delete expanded[key]
      return { ...prev, hiddenProjects, closed, expanded, projects: prev.projects.filter(p => projectKey(p.cwd) !== key) }
    })
    toast('已从列表移除项目，磁盘文件已保留')
  }
  async function createSession(group, template) {
    if (!group?.cwd) { setDialog({ mode: 'create' }); return }
    let id, projectId = group.projectId
    try {
      if (standalone && !projectId) projectId = await resolveProject(group)
      id = await onNew(group.cwd, projectId, template?.config)
    } catch (error) { toast(error.message); return false }
    if (id === false) return false
    if (!projectId && hiddenProjects[group.key]) remember(group, group.name)
    setFilter('')
    setQuery('')
    setArchive(false)
    patch({ source: 'omp' })
    reveal(projectId ? 'project:' + projectId : group.key)
    if (id && !projectId) updateEntry({ key: `session:${id}`, data: {} }, { cwd: group.cwd })
  }
  function showProjectTree(key = 'first') {
    projectScroll.current = key
    setQuery('')
    setCursor(null)
    setFilter('')
    setArchive(false)
    patch({ source: 'omp', groupBy: groupBy === 'none' ? 'default' : groupBy,
      filters: { ...filters, days: 0, start: '', end: '' } })
  }
  function adoption(group) {
    const ids = new Set()
    for (const entry of entries.values()) {
      if ((entry.session.source || 'omp') === 'omp' && entry.project.key === group.key) ids.add(entry.sid)
    }
    return {cwd:group.cwd, ids:[...ids]}
  }
  async function saveProject(target, adopt, directory, placementOrder) {
    if (adopt) target.adopt = adoption(adopt)
    if (directory) {
      // Older daemons ignore unknown fields on create/edit and would save at root.
      if (!tree.canAdoptParent) throw Error('请在后台任务结束后完整重启 Forge，以便将目录分组设为上级')
      target.adoptParent = {name:directory.name, cwd:directory.cwd, adopt:adoption(directory)}
    }
    const result = await window.forge.call('projectEdit', target)
    const {projectId,nodes,adoptedParentId} = result
    setTree(result)
    const replacements = new Map()
    if (adopt) replacements.set(adopt.key, 'project:' + projectId)
    if (directory) replacements.set(directory.key, 'project:' + adoptedParentId)
    const key = 'project:' + projectId
    setLayout(prev => {
      const next = bindProjectKeys(prev, replacements, result.members, placementOrder)
      const closed = next.closed
      const node = nodes.find(n => n.id === projectId)
      for (let p = node; p; p = nodes.find(n => n.id === p.parentId)) {
        if (!placementOrder || p !== node) delete closed['project:' + p.id]
      }
      return next
    })
    if (placementOrder) projectScroll.current = key
    else showProjectTree(key)
  }
  async function addProject() {
    try {
      const cwd = await window.forge.call('pick', { kind: 'folder' })
      if (!cwd) return
      const key = projectKey(cwd)
      if (standalone) {
        const group = catalog.get(key) || {key,cwd,name:folderName(cwd)}
        const id = await resolveProject(group)
        showProjectTree('project:' + id)
      } else {
        remember({ key, cwd }, projects.get(key)?.name)
        showProjectTree(key)
      }
    } catch (error) { toast(error.message) }
  }
  async function save({ mode, entry, group }, target, title, relocate, template) {
    if (mode === 'create') return createSession(target, template)
    if (mode === 'rename') {
      if (group?.projectId) return saveProject({action:'edit',projectId:group.projectId,parentId:group.parentId,cwd:group.directory,name:title})
      if (group) return standalone ? saveProject({action:'create',name:title,cwd:group.cwd},group) : remember(group, title)
      return onRename(entry.session, title)
    }
    const projectId = standalone ? await resolveProject(target) : target.projectId
    if (relocate && await onMove(entry.session, target.cwd) === false) return false
    if (entry.project.projectId || projectId) {
      const result = await window.forge.call('projectEdit', {action:'assign',id:entry.sid,projectId:projectId || null})
      if (projectId && result.members['sid:'+entry.sid] !== projectId) throw Error('没有确认对话归属，请刷新项目树')
      setTree(result)
    }
    if (!projectId && hiddenProjects[target.key]) remember(target, target.name)
    const key = projectId ? 'project:' + projectId : target.key
    const chain = entry.data.pinned ? ['pinned'] : target.chain || [key]
    movedSession.current = {key:entry.key, group:key}
    projectScroll.current = null
    setLayout(prev => ({...prev,
      meta:{...prev.meta,[entry.key]:{...prev.meta[entry.key],cwd:projectId ? undefined : target.cwd,
        order:target.key === entry.project.key ? entry.data.order : undefined}},
      closed:{...prev.closed,...Object.fromEntries(chain.map(k=>[k,false]))},
      expanded:{...prev.expanded,[key]:true}}))
    toast(`已移动到 ${target.title || target.name}${entry.data.pinned ? '，仍显示在已置顶' : ''}`)
  }
  async function deleteSession({ session, key, worker }) {
    await onDelete(session)
    setLayout(prev => {
      const meta = { ...prev.meta }
      delete meta[key]
      delete meta[`session:${session.id}`]
      if (worker) delete meta[`session:${worker.id}`]
      return { ...prev, meta }
    })
  }
  function pathAction(cwd, action) {
    window.forge.call('path', { action, path: cwd, cwd }).catch(error => toast(error.message))
  }
  async function copySessionId(id) {
    if (!id) return toast('对话尚未获得会话 ID')
    try {
      await navigator.clipboard.writeText(id)
      toast('已复制会话 ID')
    } catch (error) { toast(`复制会话 ID 失败：${error.message}`) }
  }
  function menuItems({ entry, group }) {
    if (entry) {
      const { session, data } = entry
      const worker = entries.get(session.id)?.worker
      return [
        entry.root ? [GitFork, '打开一级指挥官', () => onSelect(entry.root.session)] :
          !hermes && [data.pinned ? PinOff : Pin, data.pinned ? '取消置顶' : '置顶', () => updateEntry(entry, { pinned: !data.pinned, archived: false })],
        [Columns2, '分屏打开', () => onSplit(session)],
        !readonly && [Settings, '设置', () => onConfigure(session, 'session')],
        worker?.busy && [Square, '停止任务', () => runWorkerAction(worker, 'stop', toast)],
        worker && [RotateCw, '重启会话进程', () => runWorkerAction(worker, 'restart', toast)],
        worker && [Power, '关闭进程并解锁', () => runWorkerAction(worker, 'close', toast)],
        entries.has(session.parent) && [GitFork, '打开父会话', () => onSelect(entries.get(session.parent).session)],
        !readonly && [Pencil, '重命名', () => setDialog({ mode: 'rename', entry })],
        [Copy, '复制会话 ID', () => copySessionId(session.originalId || entry.referenceId)],
        session.source === 'omp' && !entry.root && [FolderInput, '移动到项目…', () => setDialog({ mode: 'move', entry })],
        session.cwd && [FolderOpen, '打开工作目录', () => pathAction(session.cwd, 'open')],
        session.cwd && [Copy, '复制工作目录路径', () => pathAction(session.cwd, 'copy')],
        !hermes && [data.archived ? ArchiveRestore : Archive, data.archived ? '取消归档' : '归档', () => updateEntry(entry, { archived: !data.archived, pinned: false })],
        (session.source || 'omp') === 'omp' && [Trash2, '删除对话', () => setDialog({ mode: 'delete', entry }), 'on-danger'],
      ]
    }
    return [
      [SquarePen, `新建 ${sourceLabel} 对话`, () => createSession(group)],
      [Settings, '设置', () => onConfigure({ cwd: group.cwd, projectId: group.projectId, sidebarProjectKey:group.key, projectPath:group.title?.split(' / ') }, 'project')],
      (group.projectId || standalone) && [FolderPlus, '新建子项目', () => setDialog({mode:'project',parent:group})],
      source === 'omp' && [Pencil, '编辑项目与上级', () => {
        setDialog({mode:'project', ...(group.projectId ? {group} : {adopt:group})})
      }],
      (standalone || !group.projectId) && [Pencil, '重命名项目', () => setDialog({ mode: 'rename', group })],
      [FolderOpen, '打开目录', () => pathAction(group.cwd, 'open')],
      [Copy, '复制路径', () => pathAction(group.cwd, 'copy')],
      [Folders, '在资源管理器中显示', () => pathAction(group.cwd, 'reveal')],
      !standalone && layout.projects.some(p => projectKey(p.cwd) === group.key) && [PinOff, '恢复自动分组', () => patch({ projects: layout.projects.filter(p => projectKey(p.cwd) !== group.key) })],
      source === 'omp' && [FolderMinus, '从列表移除项目', () => group.projectId || projectCount(group) ? setDialog({ mode: 'removeProject', group }) : removeProject(group)],
    ]
  }
  function startDrag(e, entry, title) {
    const { session, referenceId } = entry
    const source = session.source || 'omp'
    const transfer = e.dataTransfer
    const canReference = referenceId && !readonly
    transfer.effectAllowed = canReference ? 'copyMove' : 'move'
    dragging.current = session.id
    transfer.setData(dragType, session.id)
    if (canReference) transfer.setData(referenceType, JSON.stringify({ id: referenceId, title, source }))
  }
  function clearPlacement() {
    const drag = folderDrag.current
    if (drag) {
      clearTimeout(drag.timer)
      cancelAnimationFrame(drag.frame)
      drag.hover = drag.frame = null
    }
    setPlacement(null)
    setDropKey('')
  }
  function stopDrag() {
    clearPlacement()
    folderDrag.current = dragging.current = null
    setDragSource(null)
    setHoverOpen(null)
  }
  useEffect(() => {
    if (!dragSource) return
    function escape(e) { if (e.key === 'Escape') stopDrag() }
    window.addEventListener('keydown', escape, true)
    window.addEventListener('dragend', stopDrag)
    window.addEventListener('blur', stopDrag)
    return () => {
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('dragend', stopDrag)
      window.removeEventListener('blur', stopDrag)
      stopDrag()
    }
  }, [dragSource, source, groupBy, sortBy])
  function folderProps(row) {
    if (hermes || (!row.cwd && !row.projectId) || (source !== 'omp' && !fixedFolders)) return {}
    return {
      draggable:true,
      onDragStart(e) {
        if (savingMove.current) { e.preventDefault(); return }
        dragging.current = row.key
        folderDrag.current = {key:row.key, parentId:row.parentId ?? null}
        setDragSource(row.key)
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData(projectDrag, row.key)
      },
      onDragEnd:stopDrag,
    }
  }
  function scrollAtEdge(y) {
    const drag = folderDrag.current
    if (!drag || !scroll.current) return
    const {top,bottom} = scroll.current.getBoundingClientRect()
    drag.speed = y < top || y > bottom ? 0 : Math.round(Math.min(0,y-top-30)/4 + Math.max(0,y-bottom+30)/4)
    if (!drag.speed || drag.frame) return
    function tick() {
      drag.frame = null
      if (!scroll.current || !drag.speed || drag !== folderDrag.current) return
      const before = scroll.current.scrollTop
      scroll.current.scrollTop += drag.speed
      if (scroll.current.scrollTop !== before) drag.frame = requestAnimationFrame(tick)
    }
    drag.frame = requestAnimationFrame(tick)
  }
  function folderPlacement(e, key, onSession) {
    const drag = folderDrag.current, from = projects.get(drag?.key)
    if (!from || from.key === key) return
    if (!key) return from.parentKey && {from, zone:'root'}
    const target = projects.get(key)
    if (!target || target.chain?.includes(from.key)) return
    const box = e.currentTarget.getBoundingClientRect()
    const fraction = (e.clientY - box.top) / box.height
    const zone = onSession ? 'after' : source !== 'omp' ? (fraction < .5 ? 'before' : 'after') :
      fraction < .3 ? 'before' : fraction > .7 ? 'after' : 'inside'
    const parent = zone === 'inside' ? target : projects.get(target.parentKey)
    if (parent?.key === from.key || (!fixedFolders && from.parentKey === parent?.key)) return
    return {from, target, parent, zone}
  }
  function overFolder(e, key, onSession) {
    const drag = folderDrag.current
    const next = folderPlacement(e, key, onSession)
    if (!next) { clearPlacement(); return }
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    const hover = next.zone === 'inside' && closed[key] ? key : null
    if (drag.hover !== hover) {
      clearTimeout(drag.timer)
      drag.hover = hover
      if (hover) drag.timer = setTimeout(() => {
        if (drag === folderDrag.current && drag.hover === key) setHoverOpen(old => ({...old,[key]:false}))
      }, 500)
    }
    setPlacement(old => old?.target?.key === key && old?.zone === next.zone ? old : next)
    setDropKey(next.zone === 'inside' ? key : '')
  }
  async function dropFolder(e, key, onSession) {
    const drag = folderDrag.current
    if (!drag || e.dataTransfer.getData(projectDrag) !== drag.key) return
    e.preventDefault()
    const dest = folderPlacement(e, key, onSession)
    stopDrag()
    if (!dest || savingMove.current) return
    const {from, target, parent, zone} = dest
    if ((from.parentId ?? null) !== drag.parentId) return toast('项目上级已变化，请重新拖动')
    let next = order
    if (fixedFolders) {
      const edge = zone === 'before' || zone === 'after'
      const anchor = edge ? target.key : order.find(k => k !== from.key && projects.has(k) && projects.get(k).parentKey === parent?.key)
      if (anchor) next = moveFolder(order, from.key, anchor, zone === 'after')
    }
    if (from.parentKey === parent?.key) {
      if (next === order && !parent) return
      setLayout(prev => ({...prev, projectOrder:{...prev.projectOrder,[source]:next},
        closed:parent && prev.closed[parent.key] ? {...prev.closed,[parent.key]:false} : prev.closed}))
      return
    }
    if (source !== 'omp') return
    const operation = from.projectId ? {action:'move', projectId:from.projectId, expectedParentId:drag.parentId} :
      {action:'create', name:from.name, cwd:from.cwd}
    savingMove.current = true
    try {
      await saveProject({...operation,parentId:parent?.projectId || null}, from.projectId ? null : from,
        parent?.projectId ? null : parent, next)
    } catch (error) {
      toast(/未知项目操作/.test(error.message) ? '请在后台任务结束后完整重启 Forge，以便跨层拖动项目' : error.message)
    } finally { savingMove.current = false }
  }
  function dropProps(key, target) {
    if (hermes || text || archive) return {}
    const pinned = key === 'pinned'
    function dropAfter(e) {
      const box = e.currentTarget.getBoundingClientRect()
      return e.clientY >= box.top + box.height / 2
    }
    function canMove(entry) {
      // Antigravity history is read-only. Same-section ranks live in the local layout.
      return !filter && entry && (entry.session.source || 'omp') === source && !entry.root && (sectionKey(entry) === key || source === 'omp' && projects.get(key)?.cwd && entry.project.key !== key)
    }
    return {
      onDragOver(e) {
        if (e.dataTransfer.types.includes(projectDrag)) return overFolder(e, key, !!target)
        if (!e.dataTransfer.types.includes(dragType)) return
        const entry = entries.get(dragging.current)
        if (!canMove(entry)) { setDropKey(''); return }
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        if (sectionKey(entry) === key && target) {
          setDropKey(entry === target ? '' : `${dropAfter(e) ? 'after' : 'before'}:${target.key}`)
        } else setDropKey(key)
      },
      onDrop(e) {
        if (e.dataTransfer.types.includes(projectDrag)) return dropFolder(e, key, !!target)
        const entry = entries.get(e.dataTransfer.getData(dragType))
        if (!canMove(entry) || entry.session.id !== dragging.current) return
        e.preventDefault()
        setDropKey('')
        if (sectionKey(entry) !== key) { setDialog({ mode: 'move', entry, group: projects.get(key) }); return }
        const items = displaySlots(pinned ? allPins : all, groups)
        const next = moveWithinGroup(meta, items, groups.get(key), entry, target, target && dropAfter(e), pinned ? 'pinOrder' : 'order')
        if (!next) return
        patch({ meta: next, [pinned ? 'pinSortBy' : 'sortBy']: 'custom' })
        if ((pinned ? pinSortBy : sortBy) !== 'custom') toast(`${pinned ? '置顶对话' : '对话'}已切换为手动排序`)
      },
    }
  }
  function renderRow(row) {
    if (row.hint) return <div className="on-hermes-hint" title={row.hint}>{row.hint}</div>
    if (row.back) return <button className="on-hermes-back" title="返回全部项目" onClick={() => {enter(null);scroll.current.scrollTop=0}}><ArrowLeft/><span>{row.name}</span></button>
    if (row.more) return <button className="on-more" onClick={() => patch({ expanded: { ...expanded, [row.more]: !expanded[row.more] } })}>
      {expanded[row.more] ? '收起' : agyView ? `显示其余 ${row.size - (row.limit || previewLimit)} 项` : `查看全部 ${row.size} 个对话`}</button>
    if (!row.session) {
      const pinned = row.key === 'pinned'
      const Arrow = closed[row.key] ? ChevronRight : ChevronDown
      if (hermesView) {
        const toggle = () => patch({ closed:{...closed, [row.key]:!closed[row.key]} })
        const Icon = row.home ? House : row.auto || row.lane ? GitBranch : row.messaging ? MessagesSquare : pinned ? Pin : row.heading ? Folders : Folder
        const heading = pinned || row.heading
        const name = row.name
        return <div className={`on-group on-hermes-group${heading ? ' heading' : ''}`} data-hermes-group={row.key}>
          <button className="on-toggle" aria-label={`${closed[row.key] ? '展开' : '折叠'}${name}`} aria-expanded={!closed[row.key]} onClick={toggle}><Arrow/></button>
          <Icon/>
          <button className="on-name" title={row.overview ? `进入 ${name}${row.cwd ? '\n'+row.cwd : ''}` : name}
            aria-expanded={row.overview ? undefined : !closed[row.key]} onClick={row.overview ? () => {enter(row.key);scroll.current.scrollTop=0} : toggle}>{name}</button>
          <span className="on-count">{row.size}</span>
          {pinned && row.size > 1 && <IconButton title={`置顶排序方式 · ${sortLabels[pinSortBy]}`} icon={SlidersHorizontal} onClick={e=>showView(e,'pins')}/>}
        </div>
      }
      return <div className={`on-group${dropKey === row.key ? ' drop' : ''}`} data-project-id={row.projectId} {...folderProps(row)} {...dropProps(row.key)}
        onContextMenu={(row.cwd || row.projectId) && !readonly && !row.agy ? e => showMenu(e, { group: row }) : undefined}>
        <button className="on-toggle" title={row.title || row.cwd || row.name} aria-expanded={!closed[row.key]} onClick={() => patch({ closed: { ...closed, [row.key]: !closed[row.key] } })}><Arrow /></button>
        {row.cwd ? <IconButton title={`打开 ${row.cwd}`} icon={Folder} onClick={() => pathAction(row.cwd, 'open')} /> : pinned ? <Pin /> : <Folder />}
        <button className="on-name" title={row.title || row.cwd || row.name} aria-expanded={!closed[row.key]} onClick={() => patch({ closed: { ...closed, [row.key]: !closed[row.key] } })}>{row.projectId ? row.name : row.title || row.name}</button>
        {(closed[row.key] || (row.size > previewLimit && !expanded[row.key])) && <Activity state={row}/>}
        <span className="on-count">{row.size}</span>
        {pinned && <IconButton title={`置顶排序方式 · ${sortLabels[pinSortBy]}`} icon={SlidersHorizontal} aria-haspopup="menu" aria-expanded={menu?.view === 'pins'} onClick={e => showView(e, 'pins')} />}
        {(row.cwd || row.projectId) && !readonly && !row.agy && <div className="on-actions"><IconButton title="项目操作" icon={Ellipsis} onClick={e => showMenu(e, { group: row })} /><IconButton title={`新建 ${sourceLabel} 对话`} icon={Plus} onClick={() => createSession(row)} /></div>}
      </div>
    }
    const { session, data, busy, project, unread, waiting, error } = row
    const nested = !text && !archive && (agyView ? groupBy !== 'none' && !project.standalone && !data.pinned : groupBy !== 'none' || sectionKey(row) === 'pinned')
    const sort = sectionKey(row) === 'pinned' && separatePins ? pinSortBy : sortBy
    const timestamp = sort === 'last_user_prompt' ? row.lastPrompt : sort === 'created' ? session.created : row.updated
    const clock = sort === 'last_user_prompt' ? '最新提示词' : sort === 'created' ? '创建时间' : '最近更新'
    const line = lines.get(row)
    const family = text ? undefined : families.get(row)
    const running = family && family.filter(member => member.fuseActive).length
    const label = family && `${line ? '收起' : '展开'} Fuse · ${family.length} 位二级指挥官${running ? `，${running} 位运行中` : ''}`
    const selected = session.id === activeId || (!line && family?.includes(active))
    const status = waiting ? '待处理' : busy ? '运行中' : error ? '失败' : unread ? '未读' : ''
    const title = row.fuseName && (!session.title || session.title === '新对话' || session.title.startsWith('[Fuse ·')) ? `Fuse · ${row.fuseName}` : sessionTitle(session)
    const drop = dropKey === `before:${row.key}` ? ' drop-before' : dropKey === `after:${row.key}` ? ' drop-after' : ''
    return <div className={`on-session${nested ? ' nested' : ''}${selected ? ' active' : ''}${text && cursor === row.key ? ' cursor' : ''}${drop}`} draggable={!hermes}
      data-fuse={line} onDragStart={hermes ? undefined : e => startDrag(e, row, title)} onDragEnd={stopDrag}
      {...dropProps(sectionKey(row), row.root || row)} onContextMenu={e => showMenu(e, { entry: row })}>
      {line && <i className="on-fuse-line" aria-hidden="true"/>}
      {family && <button type="button" className="on-fuse-toggle" title={label} aria-label={label} aria-expanded={!!line}
        data-running={running > 0 || undefined} onClick={() => toggleFamily(row.sid)}>
        {line ? <ChevronDown/> : <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7 2.5H5a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2M8 5l3 3-3 3"/></svg>}
      </button>}
      <button className="on-open" title={[title, status, error, row.preview, project.name, session.cwd, timestamp && `${clock} · ${new Date(timestamp).toLocaleString()}`].filter(Boolean).join('\n')}
        aria-current={session.id === activeId ? 'page' : undefined} onClick={() => choose(row)}>
        <Activity state={row}/>
        {session.held ? <LockKeyhole title="由外部会话占用" /> : text && data.archived ? <Archive /> : null}
        {session.parent && <GitFork aria-label="分支会话"/>}
        <span>{title}</span>{unread && error && <i className="os-unread" aria-label="有未读回复"/>}
        <time>{status || relativeTime(timestamp, now)}</time>
      </button>
      <div className="on-actions"><IconButton title="对话操作" icon={Ellipsis} onClick={e => showMenu(e, { entry: row })} /></div>
    </div>
  }
  const unread = useMemo(() => [...entries.values()].filter(e => e.unread && (e.session.source || 'omp') === source && e.session.id !== activeId)
    .sort(sidebarCompare('last_updated')), [entries, source, activeId])
  const deleting = dialog?.mode === 'delete' && entries.get(dialog.entry.session.id)
  const first = rows.find(row => row.cwd || row.project?.cwd)
  const preferred = source !== 'omp' ? null : active?.project.cwd && active.session.source === source ? active.project : first?.project || first
  const current = hiddenProjects[preferred?.key] ? null : preferred
  async function reload() {
    setRefreshing(true)
    try { await refresh() } catch (error) { toast(error.message) }
    finally { setRefreshing(false) }
  }
  const filterActive = !!(filtered || filter || archive)
  const emptyTree = source === 'omp' && !tree.nodes.length && !layout.projects.length && groupBy !== 'none' && !text && !filterActive
  // Draw the insertion line after the full visible subtree, keeping hit areas stable.
  const rowFolder = row => row.project || (row.more ? projects.get(row.more) : row)
  function belongs(row, key) {
    const folder = rowFolder(row)
    return folder?.key === key || folder?.chain?.includes(key)
  }
  let insertAt = -1, hint = '拖到中央嵌套，上下边缘排序'
  if (placement) {
    const {target, parent, zone, from} = placement
    const path = parent?.title || parent?.name || '顶层'
    const where = !fixedFolders ? '按时间排列' : zone === 'before' ? `在「${target.name}」前` :
      zone === 'after' ? `在「${target.name}」后` : '首位'
    hint = `${path} / ${from.name} · ${where}`
    if (fixedFolders && target) {
      insertAt = rows.findIndex(row => row.key === target.key)
      if (insertAt >= 0 && zone !== 'before') {
        insertAt++
        if (zone === 'after') while (insertAt < rows.length && belongs(rows[insertAt], target.key)) insertAt++
      }
    }
  }
  const preserveSearch = e => { if (document.activeElement === input.current) e.preventDefault() }
  return <aside className="forge-nav" aria-label="会话导航" data-hermes={hermes || undefined}>
    <div className="on-tools">
      <div className="on-new"><button title={current?.cwd ? `在 ${current.cwd} 新建 ${sourceLabel} 对话` : `选择项目并新建 ${sourceLabel} 对话`} onClick={() => createSession(current)}><SquarePen />新建对话</button>
        <IconButton title={`选择项目并新建 ${sourceLabel} 对话`} icon={ChevronDown} onClick={() => setDialog({ mode: 'create' })} /></div>
      <button className="entry forge-plugin-manage" onClick={onPlugins}><Puzzle/><span>插件</span></button>
      <div className="on-search"><Search /><input ref={input} aria-label="搜索对话" placeholder={localSearch ? '搜索标题与摘要' : '搜索对话'} value={query}
        onChange={e => { setQuery(e.target.value); setCursor(null) }} onKeyDown={searchKey} />
        {query ? <IconButton icon={X} title="清空搜索" onClick={() => { setQuery(''); input.current.focus() }} /> : <kbd>Ctrl K</kbd>}</div>
      <div className="on-source">{sources.map(([value, label]) =>
        <button key={value} title={value === 'omp-legacy' ? '原版 OMP · 只读' : value === 'hermes' ? 'Hermes · 只读' : label} aria-pressed={source === value} onClick={() => chooseSource(value)}>{label}</button>)}</div>
    </div>
    <div className="on-section">
      {source === 'omp' && <div className="on-project-bar">
        <button className={`on-project-tree${placement?.zone === 'root' ? ' drop' : ''}`} title="显示项目树并清除筛选，拖入子项目可移回顶层" onMouseDown={preserveSearch}
          onDragOver={e => { if (folderDrag.current) overFolder(e) }} onDrop={e => dropFolder(e)}
          onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) clearPlacement() }}
          onClick={e => { e.currentTarget.focus(); showProjectTree() }}><Folders />{dragSource ? '顶层' : '项目树'}</button>
        {dragSource ? <span className="on-drop-hint" role="status">{hint}</span> :
          <button className="on-project-new" title="新建项目" aria-haspopup="dialog" onMouseDown={preserveSearch}
            onClick={e => { e.currentTarget.focus(); setDialog({ mode: 'project' }) }}><Plus />新建项目</button>}
      </div>}
      {emptyTree && <div className="on-project-empty">
        右键文件夹选择「编辑项目与上级」，或拖到另一文件夹中央成为子项目。
      </div>}
      <button className="on-group-mode" title={`分组方式 · ${groupHints[groupBy]}`} aria-haspopup="menu" aria-expanded={menu?.view === 'group'}
        onMouseDown={preserveSearch} onClick={e => showView(e, 'group')}>{groupLabels[groupBy]}<ChevronDown /></button>
      {text && <span title="搜索结果">{count}</span>}
      {!!unread.length && <button className="os-next" title="打开下一条未读对话" onClick={() => choose(unread[0])}>{unread.length} 未读</button>}
      {searching && <LoaderCircle className="on-spin" aria-label="正在搜索正文" />}
      <button className="on-icon on-sort" title={`排序方式 · ${sortLabels[sortBy]}`} aria-label="排序方式" aria-haspopup="menu"
        aria-expanded={menu?.view === 'sort'} onMouseDown={preserveSearch} onClick={e => showView(e, 'sort')}><ArrowDownWideNarrow /></button>
      <button className={`on-icon on-view${filterActive ? ' filtered' : ''}`} title={filterActive ? '筛选器 · 已启用' : '筛选器'} aria-label="筛选器" aria-haspopup="menu"
        aria-expanded={menu?.view === 'filters'} onMouseDown={preserveSearch} onClick={e => showView(e, 'filters')}><ListFilter /></button>
      {/* Keep the empty search field from collapsing and shifting this button between mouse down and click. */}
      {source === 'omp' && !text && !archive && !filter && <IconButton title="添加项目文件夹" icon={FolderPlus} onMouseDown={e => { if (document.activeElement === input.current) e.preventDefault() }} onClick={() => { input.current?.blur(); addProject() }} />}
      {archive && !text && <IconButton title="返回对话" icon={X} onClick={() => setArchive(false)} />}
    </div>
    <div ref={scroll} className="on-scroll" onScroll={() => { if (menu && (!menu.view || menu.view === 'pins')) setMenu(null) }}
      onDragOver={e => {
        if (!folderDrag.current) return
        if (!e.target.closest('.on-group,.on-session')) clearPlacement()
        scrollAtEdge(e.clientY)
      }} onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) clearPlacement() }}>
      <div style={{ height: virtual.getTotalSize(), position: 'relative' }}>
        {insertAt >= 0 && <div className="on-insertion" style={{top:insertAt * rowHeight, left:12 + Math.min(60, 12*((placement.parent?.depth ?? (placement.parent ? 0 : -1))+1))}}/>}
        {virtual.getVirtualItems().map(item => <div key={item.key} className={`on-row${dragSource && belongs(rows[item.index], dragSource) ? ' on-dragged' : ''}`} style={{ transform: `translateY(${item.start}px)`, height: item.size,
          paddingInlineStart:groupBy !== 'none' && !text && !archive ? Math.min(60, 12*(rows[item.index].depth ?? rows[item.index].project?.depth ?? 0)) : 0 }}>{renderRow(rows[item.index])}</div>)}
      </div>
      {!rows.length && <div className="on-empty">{searching ? '正在搜索正文…' : text || filter || filtered ? '没有匹配的对话' : archive ? '还没有已归档的对话' : hermes ? '没有 Hermes 历史对话' : source === 'agy' ? '没有 Antigravity 历史对话' : '还没有对话'}
        {filter ? <button onClick={() => setFilter('')}>清除状态筛选</button> : filtered ? <button onClick={() => patch({ filters: defaultFilters })}>重置筛选器</button> : !text && !archive && source === 'omp' && <button onClick={addProject}><FolderPlus />添加目录</button>}</div>}
    </div>
    <footer className="on-footer">{!hermes && <button aria-pressed={archive && !text} onClick={() => { setQuery(''); setArchive(!archive) }}><Archive />已归档{archived > 0 && <span>{archived}</span>}</button>}
      <IconButton icon={RefreshCw} title="刷新会话" disabled={refreshing} onClick={reload} /><IconButton icon={Settings} title="设置" onClick={onSettings} /></footer>
    {menu && <Menu menu={menu} close={() => setMenu(null)} items={menu.view ? null : menuItems(menu).filter(Boolean)}>
      {menu.view && <ViewMenu view={menu.view} close={() => setMenu(null)} layout={{...layout,source,sortBy}} patch={patch}
        {...{archive, setArchive, filter, setFilter, filtered, changeSort}} />}
    </Menu>}
    {dialog?.mode === 'project' ? <ProjectDialog projects={catalog} dialog={{...dialog,standalone,
      directories:[...catalog.values()].filter(p=>!p.projectId && p.listed && p.cwd && !hiddenProjects[p.key] && p.key!==dialog.adopt?.key)}}
      save={saveProject} close={() => setDialog(null)}/>
      : dialog?.mode === 'delete' ? <DeleteDialog session={deleting?.session || dialog.entry.session} blocked={deleteBlockReason(deleting, native, workers)}
      remove={() => deleteSession(deleting)} close={() => setDialog(null)} />
      : dialog?.mode === 'removeProject' ? <DeleteDialog project={dialog.group} count={projectCount(dialog.group)}
        remove={() => removeProject(dialog.group)} close={() => setDialog(null)} />
      : dialog && <EditDialog dialog={dialog} projects={catalog} standalone={standalone} hiddenProjects={hiddenProjects} save={save} toast={toast} close={() => setDialog(null)} />}
  </aside>
}
