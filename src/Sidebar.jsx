import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import {
  Archive, ArchiveRestore, ArrowDownWideNarrow, BellRing, Bookmark, BookmarkMinus, CalendarClock, Check, ChevronDown, ChevronRight, CircleAlert, Columns2, Copy,
  ArrowLeft, Ellipsis, Folder, FolderInput, FolderMinus, FolderOpen, FolderPlus, Folders, GitFork, Network,
  ListFilter, LocateFixed, LockKeyhole, Palette, Pencil, Puzzle, Pin, PinOff, Plus, Power, RefreshCw, RotateCw, Search, Settings, SlidersHorizontal, Square, SquarePen, Trash2, X,
} from 'lucide-react'
import BusyDots from './BusyDots.jsx'
import { runWorkerAction } from './ProcessControls.jsx'
import ProjectDialog from './ProjectDialog.jsx'
import ScopeChanges from './ScopeChanges.jsx'
import { visibleActivity } from './activityState.js'
import { toggleReadLater, useReadingMarks } from './readingMarks.js'
import { fuseStatuses } from './agentStatus.mjs'
import {
  defaultFilters, displaySlots, folderOrder, linkFuseEntries, matchesSidebarFilters, moveFolder, moveWithinGroup, projectForest, promptTime, saveOrder,
  agyFolderOrder, captureFolderOrder, fixedProjectOrder, sidebarCompare, sidebarOrder, updatedTime,
} from './sidebarSort.mjs'
import { bindProjectKeys, projectKey, folderName } from './projectCatalog.mjs'
import { hermesRows } from './hermesSidebar.mjs'
import { copySpacePins, makeSpace, pinScopeFor, remapSpaces, removeSpacePins, setMember, setPinScope, spaceLayout, writeSpaceLayout } from './sidebarSpaces.mjs'
import PinRange, { pinDescription, togglePinSpace } from './PinRange.jsx'
import SidebarSubmenu from './SidebarSubmenu.jsx'
import RecentChats from './RecentChats.jsx'
import ScheduleDot from './ScheduleDot.jsx'
import { spaceIndex, visibleSpaceTree } from './spaceTree.mjs'
import SpaceBar from './SpaceBar.jsx'
import SpaceMembers from './SpaceMembers.jsx'
import SpaceLinks from './SpaceLinks.jsx'
import { locateMessage } from './TimelineNavigation.jsx'
import { BodyResult, entryTitle, highlighted, searchBatch, searchModes, searchRows, useSidebarSearch } from './SidebarSearch.jsx'
import './sidebar.css'
import './scope.css'

const dragType = 'application/x-forge-session'
const referenceType = 'application/x-revar-forge-session'
const rowHeight = 33
const previewLimit = 6
const projectDrag = 'application/x-revar-forge-project'
const pinDrag = 'application/x-revar-forge-pinned-project'
const groupLabels = { default: '固定项目', project: '动态项目', none: '对话模式' }
const groupHints = { default:'各层文件夹顺序固定，排序只影响文件夹内的对话', project:'按整棵子树的对话时间逐层排序，手动排序时固定文件夹顺序', none:'只显示对话，隐藏项目文件夹' }
const sortLabels = { default: '默认排序', created: '按时间排序', last_updated: '最新排序', custom: '手动排序', last_user_prompt: '最新提示词' }
const timeSortLabels = Object.fromEntries(Object.entries(sortLabels).filter(([key]) => key !== 'custom'))
const sortHints = { default:'按最近消息时间排序，动态项目会计入子项目的消息', created:'按创建时间从新到旧，回复旧对话不改变创建时间', last_updated:'按最近一次用户消息或助手正式回复的时间从新到旧', last_user_prompt:'按最后一次用户输入时间排序', custom:'拖动调整同级项目和同组对话的顺序，新对话排在已排序对话之前' }
const pinnedGroup = { key: 'pinned', name: '已置顶' }
const recentSlot = { key:'recent-chats' }
const projectSlot = { key:'project-tree' }
const chatTitle = entry => entryTitle(entry) || sessionTitle(entry.session)
const searchScopes = { current: '当前来源', all: '全部已启用来源' }
const emptySpaces = []
const spaceScopes = { all:'所有工作区', current:'当前工作区' }

function hiddenSession({ session, sid }) {
  return session.id.startsWith('agent:') || sid.startsWith('agent:') || (session.agyHidden ?? (session.source === 'agy' && session.parent))
}

const sessionTitle = session => session.title?.trim() || session.preview?.trim() || '新对话'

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
    const escape = e => {
      if (e.key !== 'Escape') return
      close()
      if (menu.view === 'search') menu.anchor.parentElement.querySelector('input').focus()
    }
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
      const current = e.target.closest('[role=menu]')
      const buttons = [...current.querySelectorAll('button:enabled')].filter(button => button.closest('[role=menu]') === current)
      buttons[(buttons.indexOf(document.activeElement) + (e.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length]?.focus()
    }}>
    {children || items.map(item => {
      if (React.isValidElement(item)) return item
      const [Icon, label, action, className] = item
      return <button key={label} role="menuitem" className={className} onClick={() => { close(); action() }}><Icon />{label}</button>
    })}
  </div>, document.body)
}

const titleColors = [
  ['红色', 'light-dark(#b43239, #ff8585)'], ['橙色', 'light-dark(#aa4b00, #ffa865)'],
  ['金色', 'light-dark(#8b6100, #eac654)'], ['绿色', 'light-dark(#22713b, #75d48a)'],
  ['青色', 'light-dark(#007471, #54d5cd)'], ['蓝色', 'light-dark(#235ec5, #80b4ff)'],
  ['紫色', 'light-dark(#7543be, #bf9aff)'], ['粉色', 'light-dark(#ae337a, #fc94ca)'],
]
function TitleColor({ color, apply }) {
  const [hex, setHex] = useState(color?.startsWith('#') ? color : '')
  const value = '#' + hex.trim().replace(/^#/, '')
  const valid = /^#[a-f\d]{6}$/i.test(value)
  return <SidebarSubmenu icon={Palette} label="标题颜色" color={color}>
    <div role="group" className="on-color-options" aria-label="常用颜色">
      {titleColors.map(([name, shade]) => <button key={name} role="menuitemradio" aria-checked={color === shade}
        style={{color:shade}} onClick={() => apply(shade)}><i/>{name}<Check/></button>)}
    </div>
    <form className="on-color-custom" onSubmit={e => { e.preventDefault(); if (valid) apply(value) }}>
      <input aria-label="自定义标题颜色" placeholder="#RRGGBB" maxLength={7} spellCheck={false} value={hex}
        onChange={e => setHex(e.target.value)} style={{color:valid ? value : undefined}}/>
      <button type="submit" disabled={!valid}>应用</button>
    </form>
    <button role="menuitemradio" aria-checked={!color} onClick={() => apply(undefined)}><Check/>恢复默认颜色</button>
  </SidebarSubmenu>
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
    <Choices title="最近消息" labels={{ 0: '全部时间', 7: '最近 7 天', 14: '最近 14 天', 30: '最近 30 天', range: '指定日期' }}
      value={filters.days} onChange={days => setFilters(days === 'range' ? { days } : { days:Number(days), start:'', end:'' })} />
    {filters.days === 'range' && <div className="on-dates">
      <label>开始日期<input aria-label="开始日期" type="date" value={filters.start} max={filters.end || undefined}
        onChange={e => setFilters({ start:e.target.value })}/></label>
      <label>结束日期<input aria-label="结束日期" type="date" value={filters.end} min={filters.start || undefined}
        onChange={e => setFilters({ end:e.target.value })}/></label>
      {filters.end && filters.start > filters.end && <small role="alert">结束日期不能早于开始日期</small>}
    </div>}
    {source === 'omp' ? <Choices title="对话状态" labels={{'':'全部状态', unread:'未读', partial:'未读完', later:'待读', waiting:'等待处理', error:'失败', busy:'运行中'}} value={filter} onChange={setFilter}/> : source === 'agy' && <>
      <Choices title="环境" labels={{ all: '全部', local: '本机', remote: '远程' }} value={filters.environment}
        onChange={environment => setFilters({ environment })} />
      <div role="group" aria-label="对话类型">
        <Toggle checked={filters.automations} onChange={automations => setFilters({ automations })}>显示自动化</Toggle>
        <Toggle checked={filters.plugins} onChange={plugins => setFilters({ plugins })}>显示插件</Toggle>
      </div>
    </>}
    {source === 'omp' && <div role="group" aria-label="显示">
      <Toggle checked={layout.recentChats?.enabled !== false} onChange={enabled => patch({ recentChats:{...layout.recentChats,enabled} })}>显示最近对话</Toggle>
    </div>}
    <div role="group" aria-label="归档和重置">
      {source !== 'hermes' && <Toggle checked={archive} onChange={setArchive}>仅归档</Toggle>}
      <button role="menuitem" disabled={!filtered && !filter && !archive} onClick={() => { patch({ filters: defaultFilters }); setFilter(''); setArchive(false) }}><RotateCw />重置筛选器</button>
    </div>
  </>
}

function sessionStatus(row) {
  return row.waiting ? '待处理' : row.busy ? '运行中' : row.error ? '失败' :
    fuseStatuses[row.fuseStatus] || (row.later ? '待读' : row.unread ? '未读' : row.partial ? '未读完' : '')
}

function Activity({ state }) {
  const task = state.waiting ? <BellRing className="os-waiting" aria-label="等待处理" /> :
    state.busy ? <i className="on-busy os-busy" title="运行中" aria-label="运行中" /> :
    state.error ? <CircleAlert className="os-failed" aria-label="任务失败" /> : null
  const reading = state.later ? <i className="os-later" title="待读" aria-label="待读" /> :
    state.unread ? <i className="os-unread" title="有未读回复" aria-label="有未读回复" /> :
    state.partial ? <i className="os-partial" title="未读完" aria-label="未读完" /> : null
  return reading ? <>{task}{reading}</> : task
}

function groupActivity(entries) {
  return {
    waiting: entries.some(entry => entry.waiting), error: entries.some(entry => entry.error),
    busy: entries.some(entry => entry.busy), unread: entries.some(entry => entry.unread),
    later: entries.some(entry => entry.later), partial: entries.some(entry => entry.partial),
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
          const next = [...new Map(groups.map(({sid,rootSid,name,status,ticket,archived}) => [sid,{sid,rootSid,name,status,ticket,archived}])).values()]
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

export default function Sidebar({ tree, setTree, catalog, resolveProject, readArchiveList, standalone, saved:baseLayout, setLayout:setBaseLayout, agySidebar, hermesSidebar, sources, sourceLabel, sessions, activeId, workers, native, activity, topicIndex, openTopics, onSelect, onNew, onRename, onMove, onDelete, onSplit, onSettings, onPlugins, onSchedules, onConfigure, toast, refresh }) {
  const sourceLabels = useMemo(() => new Map(sources), [sources])
  const source = sourceLabels.has(baseLayout.source) ? baseLayout.source : sources[0]?.[0] || 'omp'
  const spaces = baseLayout.spaces || emptySpaces
  const currentSpace = source === 'omp' && spaces.find(space => space.id === baseLayout.spaceId)
  const spaceId = currentSpace?.id || (source === 'omp' && baseLayout.spaceId === 'loose' ? 'loose' : 'all')
  const scoped = spaceId !== 'all'
  const saved = useMemo(() => spaceLayout(baseLayout, spaceId), [baseLayout, spaceId])
  function setLayout(update) {
    setBaseLayout(prev => {
      const before = prev === baseLayout ? saved : spaceLayout(prev, spaceId)
      return writeSpaceLayout(prev, spaceId, update(before))
    })
  }
  const [spaceAction,setSpaceAction] = useState(null)
  const [searchSpace,setSearchSpace] = useState('all')
  const restoreScroll = useRef(null)
  const beforeSearch = useRef(null)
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
  const readingMarks = useReadingMarks()
  const [query, setQuery] = useState('')
  const text = query.trim().toLowerCase()
  const [limits, setLimits] = useState(searchBatch)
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
  const shortcutSelection = useRef(null)
  const [selectedPaths, setSelectedPaths] = useState(() => new Map())
  const selectionScope = `${spaceId}:${text ? 'search' : 'tree'}:`
  const preferredRow = selectedPaths.get(selectionScope + activeId)
  function selectPath(entry, key, scope = selectionScope) {
    const id = scope + entry.session.id
    const path = key === entry.key ? undefined : key
    setSelectedPaths(previous => {
      if (previous.get(id) === path) return previous
      const next = new Map(previous)
      if (path) next.set(id,path)
      else next.delete(id)
      return next
    })
  }
  const [location, setLocation] = useState(null)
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
  const hasPromptTimes = source === 'agy' || hermes
  const { groupBy, pinSortBy, filters, meta, expanded, hiddenProjects } = layout
  const sortBy = hermes && layout.sortBy === 'custom' ? 'default' : layout.sortBy
  const closed = useMemo(() => hoverOpen ? {...layout.closed, ...hoverOpen} : layout.closed, [layout.closed, hoverOpen])
  const fixedFolders = fixedProjectOrder(groupBy, sortBy)
  const projectPins = useMemo(() => new Set(layout.projectPins[source]), [layout.projectPins, source])
  // Reveal a cross-source selection only after the destination's layout is active.
  const searchTarget = useRef(null)
  useLayoutEffect(() => {
    const target = searchTarget.current
    searchTarget.current = null
    setArchive(target ? !!target.data.archived : !!agyView?.archivedOnly)
    if (target) reveal(sectionKey(target), target)
    setFilter('')
    setMenu(null)
  }, [source, agyView?.archivedOnly])
  useEffect(() => { enter(null) }, [source, groupBy])
  const filtered = !!filters.days || (source === 'agy' && (filters.environment !== 'all' || !filters.plugins || !filters.automations))
  const mode = Object.hasOwn(searchModes, saved.searchMode) ? saved.searchMode : 'both'
  const localSearch = scoped && searchSpace === 'current'
  const scope = !localSearch && standalone && saved.searchScope !== 'current' ? 'all' : 'current'
  const searchSources = useMemo(() => scope === 'all' ? [...sourceLabels.keys()] : [source], [scope, sourceLabels, source])
  const crossSource = !!text && searchSources.length > 1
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
  async function toggleArchive(entry) {
    const archived = !entry.data.archived
    if (entry.fuseLink && typeof entry.fuseLink.archived === 'boolean') {
      try {
        await window.forge.call('fuseArchive', { sid:entry.sid, ticket:entry.fuseLink.ticket, archived })
      } catch (error) { toast(error.message); return }
      // Clear any local-only archive flag from versions before Fuse managed it.
      if (baseLayout.meta[entry.key]?.pinned) setBaseLayout(prev => setPinScope(prev,entry.key,{global:false,ids:[]}))
      if (meta[entry.key]?.archived) updateEntry(entry, { archived:false })
    } else updateEntry(entry, { archived, pinned:false })
  }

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

  // Search merges pins into the main list. Include file revisions so refreshing
  // an externally edited journal also refreshes its last prompt.
  const separatePins = !text && !archive
  const recentSettings = {hours:24, ...saved.recentChats}
  const recentEnabled = source === 'omp' && separatePins && recentSettings.enabled !== false
  const recentSince = recentEnabled ? now - recentSettings.hours * 3600000 : Infinity
  const promptFiles = useMemo(() => {
    const byPrompt = sortBy === 'last_user_prompt'
    if (hasPromptTimes || (!byPrompt && (!separatePins || pinSortBy !== 'last_user_prompt'))) return ''
    const files = []
    for (const session of sessions) {
      if ((session.source || 'omp') !== source || session.fresh || session.lastPrompt) continue
      const id = session.sid || session.id
      if (!byPrompt && !(meta[`session:${id}`] || meta[`session:${session.id}`])?.pinned) continue
      files.push([id, session.changed ?? session.updated])
    }
    return files.length ? JSON.stringify(files) : ''
  }, [source, sortBy, pinSortBy, separatePins, sessions, meta, hasPromptTimes])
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
      const mark = readingMarks[session.id]
      entries.set(session.id, { key, sid, referenceId, data, session, worker, titleColor: local.titleColor, project: group, busy: status.busy, waiting: status.waiting,
        topic: (session.source || 'omp') === 'omp' ? topicIndex.get(sid) : undefined,
        updated: updatedTime(session, status), lastPrompt: promptTime(session, status, promptTimes[sid]) || (session.fresh ? session.updated : 0),
        error: status.error, unread: status.unread, partial: mark === 'partial', later: mark === 'later', preview: status.preview || session.preview })
    }
    linkFuseEntries(entries, fuseLinks)
    return { projects, entries, active: entries.get(activeId) }
  }, [sessions, workers, native, activeId, catalog, meta, activity, readingMarks, promptTimes, fuseLinks, agySidebar, hermesSidebar, topicIndex])

  const index = useMemo(() => source === 'omp' ? spaceIndex(catalog,entries,spaces,spaceId,hiddenProjects,
    entry => hiddenSession(entry) ? '' : chatTitle(entry)) : null,
    [source,catalog,entries,spaces,spaceId,hiddenProjects])
  const shownProjects = useMemo(() => scoped ? visibleSpaceTree(catalog,index) : projects, [scoped,catalog,index,projects])
  const links = saved.spaceLinks?.[spaceId]
  const spaceItems = useMemo(() => spaceAction && index ? index.flatten() : null, [spaceAction,index])
  const inSpace = entry => !scoped || index.has((entry.root || entry).key)
  const order = useMemo(() => {
    const keys = source === 'omp' ? layout.projects.map(p => projectKey(p.cwd)).filter(key => shownProjects.has(key)) : []
    if (source === 'omp') for (const p of shownProjects.values()) if (p.projectId) keys.push(p.key)
    for (const entry of entries.values()) if ((entry.session.source || 'omp') === source && shownProjects.has(entry.project.key)) keys.push(entry.project.key)
    const savedOrder = layout.projectOrder[source]
    return folderOrder(agyView && !savedOrder?.some(k => k.startsWith('agy-')) ? agyView.order : savedOrder, keys)
  }, [entries, shownProjects, layout.projectOrder, layout.projects, source, agyView])
  useEffect(() => {
    if (!hermes && (source !== 'agy' || (agyView && sortBy === 'custom')) && order.length && order !== layout.projectOrder[source]) patch({projectOrder:{...layout.projectOrder, [source]:order}})
  }, [order, source, layout.projectOrder, sortBy, agyView])

  // A freshly created tab receives its durable history ID when the worker connects.
  useEffect(() => {
    const replacements = new Map()
    for (const { id, sid } of workers) {
      if (sid && sid !== id) replacements.set(`session:${id}`, `session:${sid}`)
    }
    if (replacements.size) setBaseLayout(prev => remapSpaces(prev,replacements))
  }, [workers])

  const { all, allPins, archived } = useMemo(() => {
    const all = [], allPins = []
    let archived = 0
    for (const entry of entries.values()) {
      const { session, data } = entry
      const key = session.source || 'omp'
      if ((key !== source && !(crossSource && sourceLabels.has(key))) || hiddenSession(entry)) continue
      // A global shortcut never makes the conversation a member of this workspace.
      if (separatePins && !data.archived && (entry.root || entry).data.pinned) {
        allPins.push(entry)
        if (hermesView) continue
      }
      if ((!text || localSearch) && !inSpace(entry)) continue
      if (data.archived && key === source) archived++
      if (archive ? !data.archived : separatePins && data.archived) continue
      all.push(entry)
    }
    all.sort(sidebarCompare(hermesView?.manual && groupBy === 'none' && sortBy === 'default' ? 'custom' : sortBy))
    allPins.sort(sidebarCompare(hermesView && pinSortBy === 'default' ? 'custom' : pinSortBy, 'pinOrder'))
    return { all, allPins, archived }
  }, [entries, source, crossSource, sourceLabels, archive, separatePins, groupBy, sortBy, pinSortBy, hermesView, index, localSearch, !!text])

  const temporary = !!(text || filter || filtered || archive)
  const view = temporary ? JSON.stringify([source,spaceId,archive,text,filter,filters,text && mode,text && scope,text && searchSources,localSearch]) : `${source}:${spaceId}`
  useLayoutEffect(() => { setLimits(searchBatch); setCursor(null) }, [view])
  const mainScope = `${groupBy}:${view}`, pinScope = `pinned:${view}`
  const { list, pins } = useMemo(() => {
    function visible(entry) {
      if (filter && !entry[filter]) return false
      return !filtered || matchesSidebarFilters(entry, filters, now)
    }
    return filter || filtered ? { list: all.filter(visible), pins: allPins.filter(visible) } : { list: all, pins: allPins }
  }, [all, allPins, filter, filtered, filters, now])
  const { hits, nearHits, findTitle, legacyIds, incomplete, loading, error: searchError, retry } =
    useSidebarSearch(searchSources, text, mode, standalone, scope === 'current', list)
  const showRecent = recentEnabled && list.length > 0
  const recentScope = `recent:${view}`
  const { recentEntries, recentOrder } = useMemo(() => {
    if (!showRecent) return { recentEntries: [] }
    const recent = list.filter(entry => !entry.root && !hiddenProjects[entry.project.key] && entry.updated >= recentSince)
    if (sortBy !== 'default' && sortBy !== 'last_updated') recent.sort(sidebarCompare('last_updated'))
    // Keep the order across virtual unmounts, independently of the project tree's sort mode.
    const history = temporary ? displayed.current.filtered : displayed.current.main
    const order = sidebarOrder('last_updated', history.get(recentScope))
    return { recentEntries: order.arrange(recentSlot.key, recent), recentOrder: order.next }
  }, [showRecent,list,hiddenProjects,recentSince,sortBy,temporary,recentScope])
  const { rows, count, groups, pinGroups, lines, families, mainOrder, pinOrder, forest, boundaries } = useMemo(() => {
    const history = temporary ? displayed.current.filtered : displayed.current.main
    const mainOrder = sidebarOrder(hermesView ? 'custom' : sortBy, history.get(mainScope))
    const pinOrder = sidebarOrder(hermesView ? 'custom' : pinSortBy, history.get(pinScope))
    const rows = [], groups = new Map(), lines = new Map()
    let forest
    if (text) return { ...searchRows(list, text, mode, { hits, nearHits, findTitle, legacyIds }, limits, mainOrder, groups), groups, lines, mainOrder, pinOrder }
    const present = new Set(list), families = new Map(), pinGroups = new Map()
    const aliases = new Map()
    if (links && source === 'omp' && !archive && groupBy !== 'none') {
      for (const entry of list) {
        if (entry.root) continue
        for (const key of links[entry.key] || []) {
          if (key === entry.project.key || !shownProjects.has(key) || hiddenProjects[key]) continue
          if (!aliases.has(key)) aliases.set(key, [])
          aliases.get(key).push(entry)
        }
      }
    }
    const boundaries = new Map()
    for (const entry of pins) present.add(entry)
    const count = present.size
    for (const entry of present) if (entry.root && present.has(entry.root)) {
      if (!families.has(entry.root)) families.set(entry.root, [])
      families.get(entry.root).push(entry)
    }
    for (const members of families.values()) members.sort((a,b) => a.fuseRank - b.fuseRank)
    const primary = entry => !entry.root || !present.has(entry.root)
    // Only a shortcut needs a presentation key. Reuse the original object for
    // selection, actions and status, including when two pinned subtrees overlap.
    function push(entry, path, depth, shortcut) {
      const item = path ? {key:path + entry.key, entry, path, depth, shortcut} : entry
      rows.push(item)
      return item
    }
    function appendEntry(entry, path, depth) {
      const item = push(entry, path, depth, path === 'pin:' ? 'session' : 'child')
      const children = families.get(entry)
      if (!children || !openFamilies.has(familyKey(item, entry))) return
      lines.set(item, 'first')
      for (const child of children) {
        const member = push(child, path, depth, 'child')
        lines.set(member, child === children.at(-1) ? 'last' : 'middle')
      }
    }
    const append = entry => appendEntry(entry)
    function appendFolder({key, entries:children = groups.get(key) || [], all = children, children:subfolders}, path, depth = 0) {
      const linked = aliases.get(key)
      if (!all.length && !linked && (filter || filtered)) return
      const folder = shownProjects.get(key)
      const combined = linked ? all.concat(linked) : all
      const members = families.size ? combined.flatMap(e => [e, ...(families.get(e) || [])]) : combined
      const item = push({ ...folder, size:members.length, ...groupActivity(members) }, path, depth, depth ? 'child' : 'project')
      if (closed[item.key] ?? (item.shortcut === 'project')) return
      const firstChild = rows.length
      subfolders?.forEach(child => appendFolder(child, path, depth + 1))
      if (rows.length > firstChild && (children.length || linked)) boundaries.set(rows.length, 'folder')
      if (linked) for (const entry of linked) appendEntry(entry, `${path || ''}link:${JSON.stringify(key)}:`, depth)
      const limit = folder.standalone ? Infinity : previewLimit
      const more = expanded[item.key] || children.length <= limit
      for (let i = 0; i < (more ? children.length : limit); i++) appendEntry(children[i], path, depth)
      if (!more && active && !path && shortcutSelection.current !== active.session.id) {
        const selected = active.root && present.has(active.root) ? active.root : active
        if (children.indexOf(selected) >= limit) append(selected)
      }
      if (children.length > limit) push({key:`more:${key}`, more:item.key, size:children.length, depth:folder.depth}, path, depth, 'child')
    }
    function appendPins(nodes) {
      if (!separatePins) return
      const shortcuts = []
      if (projectPins.size && nodes) {
        const found = new Map()
        function collect(list) {
          for (const node of list) {
            if (projectPins.has(node.key) && (!(filter || filtered) || (node.all || groups.get(node.key)).length)) found.set(node.key, node)
            if (node.children?.length) collect(node.children)
          }
        }
        collect(nodes)
        for (const key of projectPins) if (found.has(key)) shortcuts.push(found.get(key))
      }
      if (!shortcuts.length && !pins.length) return
      const direct = pinOrder.arrange('pinned', pins.filter(primary))
      pinGroups.set('pinned', direct)
      const members = pins.slice()
      for (const node of shortcuts) {
        for (const entry of node.all || groups.get(node.key)) {
          members.push(entry)
          if (families.has(entry)) members.push(...families.get(entry))
        }
      }
      rows.push({...pinnedGroup, size:shortcuts.length + direct.length, ...groupActivity(members)})
      if (!closed.pinned) {
        for (const node of shortcuts) appendFolder(node, `pin:${JSON.stringify(node.key)}:`)
        if (shortcuts.length && direct.length) boundaries.set(rows.length, 'folder')
        for (const entry of direct) appendEntry(entry, 'pin:', 0)
      }
      boundaries.set(rows.length, 'pins')
    }
    function appendHeader(nodes) {
      appendPins(nodes)
      if (showRecent) rows.push(recentSlot)
    }
    if (archive || groupBy === 'none') {
      appendHeader()
      // Keep pinned slots in the underlying order even when showing a single flat list.
      groups.set('none', mainOrder.arrange('none', list.filter(entry => primary(entry) && !(separatePins && (entry.root || entry).data.pinned))))
      const items = groups.get('none')
      if (agyView && !archive && items.length) {
        rows.push({ key:'agy-main', name:'对话', size:items.length, agy:true })
        if (!closed['agy-main']) {
          const key = 'agy-project:all', limit = 30
          items.slice(0, expanded[key] ? items.length : limit).forEach(append)
          if (items.length > limit) rows.push({ key:'more:agy-all', more:key, size:items.length, limit })
        }
      } else items.forEach(append)
    } else {
      const single = []
      if (source === 'omp') {
        for (const p of shownProjects.values()) if (p.projectId || (scoped && p.listed)) groups.set(p.key, [])
        for (const p of layout.projects) if (shownProjects.has(projectKey(p.cwd))) groups.set(projectKey(p.cwd), [])
      }
      for (const key of projectPins) if (shownProjects.has(key) && !hiddenProjects[key] && !groups.has(key)) groups.set(key, [])
      for (const key of aliases.keys()) if (!groups.has(key)) groups.set(key, [])
      for (const entry of list) {
        if (!primary(entry)) continue
        const key = entry.project.key
        if (scoped && !shownProjects.has(key)) { single.push(entry); continue }
        if (source === 'omp' && hiddenProjects[key]) continue
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(entry)
      }
      for (const [key, members] of groups) groups.set(key, mainOrder.arrange(key, members))
      if (hermesView) {
        appendPins()
        hermesRows({projects:hermesView.projects, groups, closed, entered, filtered, groupBy, append, appendFolder, rows})
      } else if (agyView) {
        const manual = layout.projectOrder.agy
        const keys = sortBy === 'custom' ? order.filter(key => groups.has(key)) :
          agyFolderOrder(groups, projects, agyView, manual?.some(key => key.startsWith('agy-')) ? manual : null)
        if (sortBy === 'custom') keys.sort((a,b) => Number(!!projects.get(a).standalone) - Number(!!projects.get(b).standalone))
        forest = keys.map(key => ({key}))
        appendPins(forest)
        const folders = keys.filter(key => !projects.get(key).standalone)
        if (folders.length) rows.push({ key:'agy-main', name:'项目', size:folders.length, agy:true })
        for (const node of forest) {
          if (!closed['agy-main'] || projects.get(node.key).standalone) appendFolder(node)
        }
      } else {
        forest = projectForest(groups, shownProjects, groupBy, sortBy, order, mainOrder)
        appendHeader(forest)
        if (single.length) groups.set('none', mainOrder.arrange('none',single))
        const section = source === 'omp' && (single.length || forest.some(node => !(filter || filtered) || node.all.length || aliases.has(node.key)))
        if (section) rows.push(projectSlot)
        if (!section || !closed[projectSlot.key]) {
          groups.get('none')?.forEach(append)
          for (const node of forest) appendFolder(node)
        }
      }
    }
    return { rows, count, groups, pinGroups, lines, families, mainOrder, pinOrder, forest, boundaries }
  }, [list, pins, source, text, mode, hits, nearHits, findTitle, legacyIds, limits, archive, groupBy, sortBy, pinSortBy, temporary, mainScope, pinScope, order, active, closed, expanded, openFamilies, projects, shownProjects, links, layout.projects, layout.projectOrder, projectPins, agyView, hermesView, entered, hiddenProjects, filter, filtered, filters, now, showRecent])

  useLayoutEffect(() => {
    const history = temporary ? displayed.current.filtered : displayed.current.main
    function remember(scope, snapshot) {
      history.delete(scope)
      if (snapshot.size) history.set(scope, snapshot)
    }
    remember(mainScope, mainOrder.next)
    remember(pinScope, pinOrder.next)
    if (recentOrder) remember(recentScope, recentOrder)
    // Bound search and filter history without evicting the unfiltered views.
    while (temporary && history.size > 16) history.delete(history.keys().next().value)
  }, [temporary, mainScope, pinScope, mainOrder, pinOrder, recentScope, recentOrder])

  function familyKey(item, entry) {
    return item.shortcut && groupBy !== 'none' ? item.path + entry.sid : entry.sid
  }
  function sectionKey(entry) {
    const head = entry.root || entry
    if (head.data.pinned && (groupBy === 'none' || hermesView)) return 'pinned'
    return groupBy === 'none' || (scoped && !shownProjects.has(head.project.key)) ? 'none' : head.project.key
  }

  function reveal(key, entry) {
    const group = shownProjects.get(key)
    if (hermesView && entered && entered !== key && key !== 'pinned') enter(null)
    const chain = hermesView && group && !group.messaging ? [key,entry?.session.hermesLane?.key].filter(Boolean) :
      agyView && (key === 'none' || (group?.agy && !group.standalone)) ? ['agy-main',key] : group?.chain || [key]
    if (chain.some(k => closed[k])) patch({ closed: { ...closed, ...Object.fromEntries(chain.map(k => [k,false])) } })
  }
  // Activity belongs to the session, selection to exactly one of its visible entries.
  const selectedKey = useMemo(() => {
    if (!active) return null
    if (preferredRow === recentSlot.key && !recentSettings.collapsed && recentEntries.includes(active)) return recentSlot.key
    let fallback, parent
    for (const item of rows) {
      const entry = item.entry || item
      if (entry === active) {
        if (item.key === preferredRow || (!preferredRow && item === active)) return item.key
        if (!fallback || item === active) fallback = item.key
      } else if (entry === active.root && !lines.has(item) && families?.get(entry)?.includes(active)) {
        if (!parent || !item.shortcut) parent = item.key
      }
    }
    return fallback || parent
  }, [active, rows, preferredRow, recentSettings.collapsed, recentEntries, lines, families])
  const selectedShortcut = preferredRow && selectedKey === preferredRow && !text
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
  const virtual = useVirtualizer({ count: rows.length, getScrollElement: () => scroll.current,
    estimateSize: index => rows[index] === recentSlot ? (recentSettings.collapsed ? 31 : recentSettings.height || 150) : rows[index].hit ? 88 : rows[index].heading ? 26 : rowHeight,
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
    if (selectedShortcut || shortcutSelection.current === activeId || (active.session.source === 'omp' && !inSpace(active))) return
    shortcutSelection.current = null
    reveal(sectionKey(active), active)
    if (source !== active.session.source && sources.some(([id]) => id === active.session.source)) patch({ source: active.session.source })
    setArchive(Boolean(active.data.archived))
  }, [active, activeId])
  useLayoutEffect(() => {
    if (!text && beforeSearch.current != null) {
      scroll.current.scrollTop = beforeSearch.current
      beforeSearch.current = null
      return
    }
    if (activeId && shortcutSelection.current === activeId) return
    const index = !text && selectedKey ? rows.findIndex(item => item.key === selectedKey) : -1
    if (index >= 0) virtual.scrollToIndex(index, { align: 'auto' })
    else scroll.current.scrollTop = 0
  }, [activeId, source, groupBy, archive, text, filter, mode, scope, filters, active?.project.key])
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

  function switchSpace(id, {locating = false} = {}) {
    if (id === spaceId) return
    const prior = saved.spaceMemory?.[spaceId]
    const previous = {scroll:beforeSearch.current ?? scroll.current.scrollTop, filter, archive,
      lastKey:active && (active.session.source || 'omp') === 'omp' && inSpace(active) && !active.data.archived ? active.key : prior?.lastKey}
    const memory = saved.spaceMemory?.[id]
    setBaseLayout(prev => ({...prev,spaceId:id,spaceMemory:{...prev.spaceMemory,[spaceId]:previous}}))
    setQuery(''); setSearchSpace('all'); setMenu(null); setCursor(null); setLocation(null)
    setFilter(locating ? '' : memory?.filter || '')
    setArchive(locating ? false : !!memory?.archive)
    beforeSearch.current = null
    restoreScroll.current = locating ? null : memory?.scroll || 0
    projectScroll.current = movedSession.current = null
    if (locating || !memory?.lastKey || memory.archive) return
    const last = entries.get(memory.lastKey.slice('session:'.length)) || [...entries.values()].find(entry => entry.key === memory.lastKey)
    if (last && last.session.id !== activeId && !last.data.archived && index.has((last.root || last).key,id)) chooseShortcut(last)
  }
  useLayoutEffect(() => {
    if (restoreScroll.current == null) return
    scroll.current.scrollTop = restoreScroll.current
    restoreScroll.current = null
  }, [spaceId])
  function createSpace(fields, copy) {
    const space = makeSpace(fields)
    if (copy) space.members = {...copy.members}
    setBaseLayout(prev => {
      const next = {...prev,spaces:[...(prev.spaces || []),space]}
      if (copy && prev.spaceViews?.[copy.id]) next.spaceViews = {...prev.spaceViews,[space.id]:prev.spaceViews[copy.id]}
      if (copy && prev.spaceLinks?.[copy.id]) next.spaceLinks = {...prev.spaceLinks,[space.id]:prev.spaceLinks[copy.id]}
      return copy ? copySpacePins(next,copy.id,space.id) : next
    })
    switchSpace(space.id)
  }
  function copySpace(id) {
    const original = spaces.find(s => s.id === id)
    const base = `${original.name} 副本`
    let name = base
    for (let n=2; spaces.some(s => s.name === name); n++) name = `${base} ${n}`
    createSpace({name,icon:original.icon,color:original.color}, original)
  }
  function removeSpace(id) {
    if (id === spaceId) switchSpace('all')
    setBaseLayout(prev => {
      const next = {...prev,spaces:prev.spaces.filter(space => space.id !== id)}
      for (const field of ['spaceViews','spaceMemory','spaceLinks']) {
        if (!prev[field]?.[id]) continue
        next[field] = {...prev[field]}
        delete next[field][id]
      }
      return removeSpacePins(next,id)
    })
  }
  function membership(id, key, enabled) {
    const item = index.items.get(key)
    if (!item) return
    const allItems = item.kind === 'project' ? index.flatten() : []
    setBaseLayout(prev => ({...prev, spaces:prev.spaces.map(space => space.id === id ? setMember(space,item,enabled,allItems) : space)}))
  }
  function dropInSpace(id, transfer) {
    const entry = entries.get(transfer.getData(dragType))
    const key = entry ? (entry.root || entry).key : transfer.getData(projectDrag) || transfer.getData(pinDrag)
    if (!index.items.has(key)) return
    stopDrag()
    if (index.has(key,id)) return toast('已在该工作区中')
    membership(id,key,true)
    toast(`已添加到「${spaces.find(s => s.id === id).name}」`)
  }
  function saveLinks(key, folders) {
    const next = {...links}
    if (folders.length) next[key] = folders
    else delete next[key]
    patch({spaceLinks:{...saved.spaceLinks,[spaceId]:next}})
  }
  function includeNew(key, parentKey) {
    if (!currentSpace || index.has(key) || (parentKey && index.has(parentKey))) return
    setBaseLayout(prev => ({...prev,spaces:prev.spaces.map(space => space.id === spaceId ?
      {...space,members:{...space.members,[key]:true}} : space)}))
  }
  function locateResult(entry) {
    const head = entry.root || entry
    setQuery(''); setCursor(null); beforeSearch.current = null
    if (inSpace(entry) && !entry.data.archived) return locateOriginal(entry)
    if (entry === active) selectPath(entry,entry.key,'all:tree:')
    if (scoped) switchSpace('all', {locating:true})
    const folder = head.project
    const chain = folder.chain || [folder.key]
    setBaseLayout(prev => {
      const hiddenProjects = {...prev.hiddenProjects}
      delete hiddenProjects[folder.key]
      return {...prev, hiddenProjects,groupBy:prev.groupBy === 'none' ? 'default' : prev.groupBy,
        filters:defaultFilters,closed:{...prev.closed,[projectSlot.key]:false,...Object.fromEntries(chain.map(key => [key,false]))},
        expanded:{...prev.expanded,[folder.key]:true}}
    })
    if (entry.root) setOpenFamilies(previous => new Set(previous).add(head.sid))
    setFilter(''); setArchive(!!entry.data.archived)
    setLocation({key:entry.key})
  }
  function locateOriginal(entry, group) {
    if (entry && entry === active) selectPath(entry,entry.key,`${spaceId}:tree:`)
    const head = entry?.root || entry
    const folder = head ? shownProjects.get(head.project.key) || head.project : group
    const chain = [...(folder.chain || [folder.key])]
    if (!entry) chain.shift()
    if (agyView && !folder.standalone) chain.push('agy-main')
    if (source === 'omp') chain.push(projectSlot.key)
    const changes = {closed:{...closed, ...Object.fromEntries(chain.map(key => [key,false]))}}
    if (groupBy === 'none') changes.groupBy = 'default'
    if (filter) setFilter('')
    if (filtered) changes.filters = defaultFilters
    if (hiddenProjects[folder.key]) {
      changes.hiddenProjects = {...hiddenProjects}
      delete changes.hiddenProjects[folder.key]
    }
    if (entry && (text || groupBy === 'none' || filtered || filter || groups.get(folder.key)?.indexOf(head) >= previewLimit)) {
      changes.expanded = {...expanded, [folder.key]:true}
    }
    if (entry?.root) setOpenFamilies(previous => new Set(previous).add(head.sid))
    patch(changes)
    setLocation({key:entry?.key || folder.key})
  }
  useLayoutEffect(() => {
    if (!location) return
    const index = rows.findIndex(item => item.key === location.key)
    if (index >= 0) virtual.scrollToIndex(index, {align:'center'})
    else toast('原位置当前不可见')
    const timer = setTimeout(() => setLocation(null), 1600)
    return () => clearTimeout(timer)
  }, [location])

  function chooseShortcut(entry, key) {
    if (key) selectPath(entry,key)
    ++sourceRequest.current
    shortcutSelection.current = entry.session.id
    onSelect(entry.session)
  }
  function choose(entry, hit, key = entry.key) {
    selectPath(entry,key)
    const stay = text && source === 'omp' && spaces.length > 0 && (entry.session.source || 'omp') === 'omp'
    shortcutSelection.current = stay ? entry.session.id : null
    ++sourceRequest.current
    if (!stay) {
      setQuery('')
      setFilter('')
      setCursor(null)
    }
    if (text && !stay) {
      const target = entry.session.source || 'omp'
      if (target !== source) {
        searchTarget.current = entry
        patch({ source: target })
      } else {
        setArchive(Boolean(entry.data.archived))
        reveal(sectionKey(entry), entry)
      }
      input.current.blur()
    }
    if (stay) input.current.blur()
    onSelect(entry.session)
    // Let the selected tab commit first. locateMessage queues the target if its history is still loading.
    if (hit && !hit.preview) requestAnimationFrame(() => locateMessage({ sid: entry.sid, id: entry.session.id, searchText: hit.matchedText || query.trim(),
      eid: hit.eid, index: hit.index, timestamp: hit.timestamp, role: hit.role, snippet: hit.snippet }))
  }
  const expandedSearch = useRef(null)
  function moreResults(row) {
    expandedSearch.current = { heading: `heading:${row.next}`, shown: limits[row.next] }
    setLimits(prev => ({ ...prev, [row.next]: prev[row.next] + searchBatch[row.next] }))
    input.current.focus({ preventScroll: true })
  }
  useLayoutEffect(() => {
    const expanded = expandedSearch.current
    if (!expanded) return
    expandedSearch.current = null
    // Exact results may have been inserted above a suggestion section during pagination.
    const heading = rows.findIndex(row => row.key === expanded.heading)
    if (heading < 0 || rows[heading].size <= expanded.shown) return
    const index = heading + 1 + expanded.shown
    setCursor(rows[index].key)
    virtual.scrollToIndex(index, { align: 'auto' })
  }, [limits])
  function searchKey(e) {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Escape') { setQuery(''); input.current.blur(); return }
    if (!text || !rows.length || !['Enter', 'ArrowDown', 'ArrowUp'].includes(e.key)) return
    e.preventDefault()
    let index = cursor ? rows.findIndex(item => item.key === cursor) : -1
    if (e.key === 'Enter') {
      const row = index < 0 ? rows.find(item => !item.heading) : rows[index]
      if (row.next) moreResults(row)
      else choose(row.entry || row, row.hit, row.key)
      return
    }
    do {
      index = e.key === 'ArrowDown' ? (index + 1) % rows.length : index <= 0 ? rows.length - 1 : index - 1
    } while (rows[index].heading)
    setCursor(rows[index].key)
    virtual.scrollToIndex(index, { align: 'auto' })
  }
  function showMenu(e, item) {
    e.preventDefault()
    if (item.entry && (item.entry.session.source || 'omp') !== source) return
    const box = e.currentTarget.getBoundingClientRect()
    setMenu({ ...item, scrollTop: scroll.current.scrollTop, x: e.type === 'contextmenu' ? e.clientX : box.right - 12, y: e.type === 'contextmenu' ? e.clientY : box.bottom })
  }
  function showView(e, view) {
    const anchor = e.currentTarget
    const box = anchor.getBoundingClientRect()
    setMenu(prev => prev?.anchor === anchor ? null : { view, anchor, x: box.left, y: box.bottom })
  }
  function manualFolders() {
    if (layout.manualSources?.includes(source)) return
    const changes = {manualSources:[...(layout.manualSources || []), source]}
    if (forest && (!fixedFolders || agyView)) {
      changes.projectOrder = {...layout.projectOrder, [source]:captureFolderOrder(order, forest)}
    }
    return changes
  }
  function changeSort(value, pinned) {
    const field = pinned ? 'pinOrder' : 'order'
    const items = pinned ? allPins : all
    const changes = { [pinned ? 'pinSortBy' : 'sortBy']: value }
    if (value === 'custom') {
      if (!pinned) Object.assign(changes, manualFolders())
      const own = entry => (entry.session.source || 'omp') === source
      if (!items.some(item => own(item) && item.data[field] != null)) {
        const slots = displaySlots(items, pinned ? pinGroups || new Map() : groups)
        changes.meta = saveOrder(meta, crossSource ? slots.filter(own) : slots, field)
      }
    }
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
        {...prev.projectOrder, omp:prev.sortBy === 'custom' ? folderOrder(prior, [group.key]) : [group.key, ...prior.filter(k => k !== group.key)]}
      return { ...prev, hiddenProjects, projectOrder, projects,
        closed: { ...prev.closed, [projectSlot.key]: false, [group.key]: false } }
    })
  }
  function projectCount(group) {
    return [...entries.values()].filter(e => e.project.key === group.key && e.session.source === 'omp').length
  }
  async function removeProject(group) {
    if (group.projectId) {
      await window.forge.call('projectEdit', {action:'remove',projectId:group.projectId})
      if (projectPins.has(group.key)) toggleProjectPin(group.key)
      return
    }
    const key = group.key, hasHistory = projectCount(group) > 0
    setLayout(prev => {
      const hiddenProjects = { ...prev.hiddenProjects }, closed = { ...prev.closed }, expanded = { ...prev.expanded }
      // Unregister empty folders. Also suppress automatic grouping for folders
      // populated by OMP history, without changing any conversation's cwd.
      if (hasHistory) hiddenProjects[key] = true
      delete closed[key]; delete expanded[key]
      return { ...prev, hiddenProjects, closed, expanded, projects: prev.projects.filter(p => projectKey(p.cwd) !== key),
        projectPins:{...prev.projectPins, omp:prev.projectPins.omp?.filter(k => k !== key)} }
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
    if (id) includeNew(`session:${id}`,group.key)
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
      closed: { ...closed, [projectSlot.key]:false },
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
    if (target.action === 'create' && !adopt) includeNew(key, target.parentId && `project:${target.parentId}`)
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
        includeNew('project:' + id, group.key)
        showProjectTree('project:' + id)
      } else {
        remember({ key, cwd }, projects.get(key)?.name)
        includeNew(key)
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
    const chain = target.chain || [key]
    movedSession.current = {key:entry.key, group:key}
    projectScroll.current = null
    setLayout(prev => ({...prev,
      meta:{...prev.meta,[entry.key]:{...prev.meta[entry.key],cwd:projectId ? undefined : target.cwd,
        order:target.key === entry.project.key ? entry.data.order : undefined}},
      closed:{...prev.closed,[projectSlot.key]:false,...Object.fromEntries(chain.map(k=>[k,false]))},
      expanded:{...prev.expanded,[key]:true}}))
    toast(`已移动到 ${target.title || target.name}${entry.data.pinned ? '，仍显示在已置顶' : ''}`)
  }
  async function deleteSession({ session, key, worker }) {
    await onDelete(session)
    setBaseLayout(prev => {
      const keys = [key, `session:${session.id}`]
      if (worker) keys.push(`session:${worker.id}`)
      function clear(view) {
        if (!keys.some(id => view.meta?.[id])) return view
        const meta = {...view.meta}
        for (const id of keys) delete meta[id]
        return {...view,meta}
      }
      let result = clear(prev)
      for (const [id, view] of Object.entries(prev.spaceViews)) {
        const next = clear(view)
        if (next !== view) result = {...result,spaceViews:{...result.spaceViews,[id]:next}}
      }
      return result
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
  function canEnterProject(group) {
    return hermesView && !group.messaging && projects.has(group.key)
  }
  function toggleProjectPin(key) {
    setLayout(prev => {
      const pins = new Set(prev.projectPins[source])
      if (!pins.delete(key)) pins.add(key)
      return {...prev, projectPins:{...prev.projectPins, [source]:[...pins]}}
    })
  }
  function menuItems({ entry, group, shortcut }) {
    if (entry) entry = entries.get(entry.session.id) || entry
    const key = (entry?.root || entry || group).key
    const member = index?.items.has(key)
    const locate = entry && ((text && member) || (shortcut && source === 'omp')) ? [LocateFixed, '定位到原位置', () => locateResult(entry)] :
      shortcut && !hermes && [LocateFixed, '定位到原位置', () => locateOriginal(entry, group)]
    const spaceMenu = member && !entry?.root ? [
      [Folders, '添加到工作区', () => setSpaceAction({mode:'add',key})],
      currentSpace && index.has(key) && spaces.length > 1 && [FolderInput, '移动到工作区', () => setSpaceAction({mode:'move',key})],
      currentSpace && index.has(key) && [FolderMinus, '从当前工作区移除', () => membership(spaceId,key,false)],
      entry && index.has(key) && [FolderPlus,'添加到文件夹', () => setSpaceAction({mode:'links',key,entry})],
    ] : []
    if (entry) {
      const { session, data } = entry
      const worker = entries.get(session.id)?.worker
      const range = source === 'omp' && !entry.root && pinScopeFor(baseLayout,key)
      const change = scope => setBaseLayout(prev => setPinScope(prev,key,scope))
      const local = scoped && range && (range.global || range.ids.length > 0)
      const pin = () => change(local ? togglePinSpace(range,spaceId) : {global:true,ids:[]})
      return [
        locate,
        entry.root ? [GitFork, '打开一级指挥官', () => onSelect(entry.root.session)] :
          range ? !data.pinned && [Pin, local ? '在当前工作区置顶' : '置顶', pin] :
          !hermes && [data.pinned ? PinOff : Pin, data.pinned ? '取消置顶' : '置顶', () => updateEntry(entry, { pinned: !data.pinned, archived: false })],
        range && <PinRange key={key} scope={range} spaces={spaces} spaceId={spaceId} change={change} close={() => setMenu(null)}/>,
        source === 'omp' && [entry.later ? BookmarkMinus : Bookmark, entry.later ? '取消待读' : '待会儿再读', () => toggleReadLater(session.id)],
        <TitleColor key={`color:${entry.key}`} color={entry.titleColor} apply={titleColor => { updateEntry(entry, { titleColor }); setMenu(null) }}/>,
        (session.source || 'omp') === 'omp' && !entry.root && [Network, '话题组', () => openTopics(entry.sid)],
        ...spaceMenu,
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
        !hermes && [data.archived ? ArchiveRestore : Archive, data.archived ? '取消归档' : '归档', () => toggleArchive(entry)],
        (session.source || 'omp') === 'omp' && [Trash2, '删除对话', () => setDialog({ mode: 'delete', entry }), 'on-danger'],
      ]
    }
    const paths = group.cwd ? [
      [FolderOpen, '打开目录', () => pathAction(group.cwd, 'open')],
      [Copy, '复制路径', () => pathAction(group.cwd, 'copy')],
      [Folders, '在资源管理器中显示', () => pathAction(group.cwd, 'reveal')],
    ] : []
    const pinned = projectPins.has(group.key)
    const pinAction = !hermes && !group.standalone && [pinned ? PinOff : Pin, pinned ? '取消置顶项目' : '置顶项目', () => toggleProjectPin(group.key)]
    if (source !== 'omp') return [
      locate, pinAction,
      canEnterProject(group) && [Folders, '查看项目对话', () => { enter(group.key); scroll.current.scrollTop = 0 }],
      ...paths,
    ]
    return [
      locate,
      [SquarePen, `新建 ${sourceLabel} 对话`, () => createSession(group)],
      pinAction,
      ...spaceMenu,
      [Settings, '设置', () => onConfigure({ cwd: group.cwd, projectId: group.projectId, sidebarProjectKey:group.key, projectPath:group.title?.split(' / ') }, 'project')],
      (group.projectId || standalone) && [FolderPlus, '新建子项目', () => setDialog({mode:'project',parent:group})],
      [Pencil, '编辑项目与上级', () => {
        setDialog({mode:'project', ...(group.projectId ? {group} : {adopt:group})})
      }],
      (standalone || !group.projectId) && [Pencil, '重命名项目', () => setDialog({ mode: 'rename', group })],
      ...paths,
      !standalone && layout.projects.some(p => projectKey(p.cwd) === group.key) && [PinOff, '恢复自动分组', () => patch({ projects: layout.projects.filter(p => projectKey(p.cwd) !== group.key) })],
      [FolderMinus, '从列表移除项目', () => group.projectId || projectCount(group) ? setDialog({ mode: 'removeProject', group }) : removeProject(group)],
    ]
  }
  function startDrag(e, entry, title, path) {
    const { session, referenceId } = entry
    const source = session.source || 'omp'
    const transfer = e.dataTransfer
    const canReference = referenceId && !readonly
    transfer.effectAllowed = canReference ? 'copyMove' : 'move'
    dragging.current = {id:session.id, section:path ? 'pinned' : sectionKey(entry)}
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
  function dropAfter(e) {
    const box = e.currentTarget.getBoundingClientRect()
    return e.clientY >= box.top + box.height / 2
  }
  function pinnedFolderProps(item) {
    const key = item.entry.key
    return {
      draggable:true,
      onDragStart(e) {
        dragging.current = key
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData(pinDrag, key)
      },
      onDragOver(e) {
        if (!e.dataTransfer.types.includes(pinDrag) || dragging.current === key) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        setDropKey(`${dropAfter(e) ? 'after' : 'before'}:${item.key}`)
      },
      onDrop(e) {
        if (!e.dataTransfer.types.includes(pinDrag)) return
        e.preventDefault()
        const from = e.dataTransfer.getData(pinDrag)
        if (from !== dragging.current) return
        const pins = moveFolder(layout.projectPins[source], from, key, dropAfter(e))
        patch({projectPins:{...layout.projectPins, [source]:pins}})
        stopDrag()
      },
      onDragEnd:stopDrag,
    }
  }
  function folderProps(row) {
    if (hermes || (!row.cwd && !row.projectId && !(row.agy && !row.standalone && projects.has(row.key))) || (source !== 'omp' && !fixedFolders)) return {}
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
    const drag = folderDrag.current, from = shownProjects.get(drag?.key)
    if (!from || from.key === key) return
    if (!key) return !scoped && from.parentKey && {from, zone:'root'}
    const target = shownProjects.get(key)
    if (!target || target.chain?.includes(from.key)) return
    const box = e.currentTarget.getBoundingClientRect()
    const fraction = (e.clientY - box.top) / box.height
    const zone = onSession ? 'after' : source !== 'omp' ? (fraction < .5 ? 'before' : 'after') :
      fraction < .3 ? 'before' : fraction > .7 ? 'after' : 'inside'
    const parent = zone === 'inside' ? target : shownProjects.get(target.parentKey)
    // A scoped root may still have a real parent. Reordering visible siblings is local.
    if (scoped && from.parentKey !== parent?.key) return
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
    function canMove(entry) {
      // A shortcut drag must never move the underlying conversation out of its project.
      const section = dragging.current?.section
      return !filter && entry && (entry.session.source || 'omp') === source && !entry.root && (section === key || section !== 'pinned' && source === 'omp' && shownProjects.get(key)?.cwd && entry.project.key !== key)
    }
    return {
      onDragOver(e) {
        if (e.dataTransfer.types.includes(projectDrag)) return overFolder(e, key, !!target)
        if (!e.dataTransfer.types.includes(dragType)) return
        const entry = entries.get(dragging.current?.id)
        if (!canMove(entry)) { setDropKey(''); return }
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        if (dragging.current.section === key && target) {
          setDropKey(entry === target ? '' : `${dropAfter(e) ? 'after' : 'before'}:${pinned ? 'pin:' : ''}${target.key}`)
        } else setDropKey(key)
      },
      onDrop(e) {
        if (e.dataTransfer.types.includes(projectDrag)) return dropFolder(e, key, !!target)
        const entry = entries.get(e.dataTransfer.getData(dragType))
        if (!canMove(entry) || entry.session.id !== dragging.current.id) return
        e.preventDefault()
        setDropKey('')
        if (dragging.current.section !== key) {
          if (scoped) {
            const targets = new Set(links?.[entry.key])
            targets.add(key)
            saveLinks(entry.key,[...targets])
            toast('已添加到当前工作区的文件夹，原项目保持不变')
          } else setDialog({ mode: 'move', entry, group: projects.get(key) })
          return
        }
        const sections = pinned ? pinGroups : groups
        const items = displaySlots(pinned ? allPins : all, sections)
        const next = moveWithinGroup(meta, items, sections.get(key), entry, target, target && dropAfter(e), pinned ? 'pinOrder' : 'order')
        if (!next) return
        patch({ meta: next, [pinned ? 'pinSortBy' : 'sortBy']: 'custom', ...(!pinned && manualFolders()) })
        if ((pinned ? pinSortBy : sortBy) !== 'custom') toast(`${pinned ? '置顶对话' : '对话'}已切换为手动排序`)
      },
    }
  }
  function renderRow(item) {
    const {shortcut} = item
    const row = item.match || shortcut ? item.entry : item
    if (row.heading) return <div className="on-result-heading" data-near={row.near}>{row.heading}<span>{row.size}</span></div>
    if (row.next) return <button className={`on-result-more${cursor === row.key ? ' cursor' : ''}`} onClick={() => moreResults(row)}>
      <ChevronDown/>搜索更多{row.label}<span>剩余 {row.remaining}</span></button>
    if (row.hit) return <BodyResult entry={row.entry} hit={row.hit} title={entryTitle(row.entry) || sessionTitle(row.entry.session)} text={text}
      sourceLabel={scoped && !inSpace(row.entry) ? '区外' : sourceLabels.get(row.entry.session.source || 'omp')}
      time={relativeTime(row.hit.timestamp, now)} cursor={cursor === row.key} active={selectedKey === item.key}
      onClick={() => choose(row.entry, row.hit, item.key)} onContextMenu={e => showMenu(e, { entry: row.entry })} />
    if (row.hint) return <div className="on-hermes-hint" title={row.hint}>{row.hint}</div>
    if (row.back) return <button className="on-hermes-back" title="返回全部项目" onClick={() => {enter(null);scroll.current.scrollTop=0}}><ArrowLeft/><span>{row.name}</span></button>
    if (row.more) return <button className="on-more" onClick={() => patch({ expanded: { ...expanded, [row.more]: !expanded[row.more] } })}>
      {expanded[row.more] ? '收起' : agyView ? `显示其余 ${row.size - (row.limit || previewLimit)} 项` : `查看全部 ${row.size} 个对话`}</button>
    if (!row.session) {
      const pinned = row.key === 'pinned'
      const folded = closed[item.key] ?? (shortcut === 'project')
      const Arrow = folded ? ChevronRight : ChevronDown
      const toggle = () => patch({ closed: { ...closed, [item.key]: !folded } })
      const actions = row.cwd || (source === 'omp' && row.projectId) || (row.agy && !row.standalone && projects.has(row.key)) || canEnterProject(row) ? e => showMenu(e, { group: row, shortcut }) : undefined
      const drag = shortcut === 'project' ? pinnedFolderProps(item) : shortcut ? {} : {...folderProps(row), ...dropProps(row.key)}
      const drop = dropKey === item.key ? ' drop' : dropKey === `before:${item.key}` ? ' drop-before' : dropKey === `after:${item.key}` ? ' drop-after' : ''
      return <div className={`on-group${drop}`} data-project-id={row.projectId} {...drag} onContextMenu={actions}>
        <button className="on-toggle" title={row.title || row.cwd || row.name} aria-expanded={!folded} onClick={toggle}><Arrow /></button>
        {row.cwd ? <IconButton title={`打开 ${row.cwd}`} icon={Folder} onClick={() => pathAction(row.cwd, 'open')} /> : pinned ? <Pin /> : <Folder />}
        <button className="on-name" title={row.title || row.cwd || row.name} aria-expanded={!folded} onClick={toggle}>{row.projectId ? row.name : row.title || row.name}</button>
        {(folded || (row.size > previewLimit && !expanded[item.key])) && <Activity state={row}/>}
        <span className="on-count">{row.size}</span>
        {pinned && !!pins.length && <IconButton title={`置顶排序方式 · ${sortLabels[pinSortBy]}`} icon={SlidersHorizontal} aria-haspopup="menu" aria-expanded={menu?.view === 'pins'} onClick={e => showView(e, 'pins')} />}
        {actions && <div className="on-actions"><IconButton title="项目操作" icon={Ellipsis} onClick={actions} />
          {source === 'omp' && <IconButton title={`新建 ${sourceLabel} 对话`} icon={Plus} onClick={() => createSession(row)} />}</div>}
      </div>
    }
    const { session, data, project, error } = row
    const outside = text && scoped && !inSpace(row)
    const origin = session.source || 'omp'
    const own = origin === source
    const directPin = item.path === 'pin:'
    const nested = !text && !archive && !directPin && groupBy !== 'none' && !project.standalone && (shortcut || shownProjects.has(project.key))
    const line = lines.get(item)
    const family = text ? undefined : families.get(row)
    const running = family && family.filter(member => member.fuseActive).length
    const familyId = family && familyKey(item, row)
    const label = family && `${line ? '收起' : '展开'} Fuse · ${family.length} 位二级指挥官，${running ? `${running} 位运行中` : '无运行中的任务，保留会话供复用'}`
    const selected = item.key === selectedKey
    const status = sessionStatus(row)
    const title = chatTitle(row)
    const drop = dropKey === `before:${item.key}` ? ' drop-before' : dropKey === `after:${item.key}` ? ' drop-after' : ''
    return <div className={`on-session${nested ? ' nested' : ''}${selected ? ' active' : ''}${text && cursor === item.key ? ' cursor' : ''}${drop}`} draggable={own && !hermes}
      data-near={item.match ? 'title' : undefined}
      data-topic={row.topic?.style ? '' : undefined} style={row.topic?.style}
      data-fuse={line} data-source={origin} onDragStart={own && !hermes ? e => startDrag(e, row, title, item.path) : undefined} onDragEnd={stopDrag}
      {...(!shortcut || directPin ? dropProps(directPin ? 'pinned' : sectionKey(row), row.root || row) : {})} onContextMenu={e => showMenu(e, { entry: row, shortcut })}>
      {line && <i className="on-fuse-line" aria-hidden="true"/>}
      {family && <button type="button" className="on-fuse-toggle" title={label} aria-label={label} aria-expanded={!!line}
        data-running={running > 0 || undefined} onClick={() => toggleFamily(familyId)}>
        {line ? <ChevronDown/> : <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7 2.5H5a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2M8 5l3 3-3 3"/></svg>}
      </button>}
      <button className="on-open" title={[text && sourceLabels.get(origin), title, row.topic?.label, status, error, row.preview, project.name, session.cwd,
        origin === 'omp' && data.pinned && pinDescription(pinScopeFor(baseLayout,row.key),spaces),
        row.updated && `最近消息 · ${new Date(row.updated).toLocaleString()}`].filter(Boolean).join('\n')}
        aria-current={selected ? 'page' : undefined} onClick={() => shortcut ? chooseShortcut(row,item.key) : choose(row,undefined,item.key)}>
        {text && <small className="on-result-source">{outside ? '区外' : sourceLabels.get(origin)}</small>}
        <Activity state={row}/>
        {session.held ? <LockKeyhole title="由外部会话占用" /> : text && data.archived ? <Archive /> : null}
        {session.parent && <GitFork aria-label="分支会话"/>}
        <span style={{color:row.titleColor}}>{text ? highlighted(title, text, false, item.match) : title}</span>
        {origin === 'omp' && <ScheduleDot sid={row.sid}/>}
        <time>{status || relativeTime(row.updated, now)}</time>
      </button>
      {own && <div className="on-actions"><IconButton title="对话操作" icon={Ellipsis} onClick={e => showMenu(e, { entry: row, shortcut })} /></div>}
    </div>
  }
  const unread = useMemo(() => [...entries.values()].filter(e => inSpace(e) && e.unread && !e.fuseLink?.archived && (e.session.source || 'omp') === source && e.session.id !== activeId && !hiddenSession(e))
    .sort(sidebarCompare('last_updated')), [entries, source, activeId, index])
  const deleting = dialog?.mode === 'delete' && entries.get(dialog.entry.session.id)
  const firstRow = rows.find(row => (row.cwd || row.project?.cwd || row.entry) && (!crossSource || ((row.entry || row).session.source || 'omp') === source))
  const first = firstRow?.entry || firstRow
  const preferred = source !== 'omp' ? null : active?.project.cwd && active.session.source === source && inSpace(active) ? active.project : first?.project || first
  const current = hiddenProjects[preferred?.key] ? null : preferred
  async function reload() {
    setRefreshing(true)
    try { await refresh(); if (text) retry() } catch (error) { toast(error.message) }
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
  let insertAt = -1, hint = scoped ? '拖到同级边缘排序，编辑上级可更改真实归属' : '拖到中央嵌套，上下边缘排序'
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
  function changeSearch(changes) {
    patch(changes)
    setMenu(null)
    input.current.focus()
  }
  return <aside className="forge-nav" aria-label="会话导航">
    <div className="on-tools">
      <div className="on-new"><button title={current?.cwd ? `在 ${current.cwd} 新建 ${sourceLabel} 对话` : `选择项目并新建 ${sourceLabel} 对话`} onClick={() => createSession(current)}><SquarePen />新建对话</button>
        <IconButton title={`选择项目并新建 ${sourceLabel} 对话`} icon={ChevronDown} onClick={() => setDialog({ mode: 'create' })} /></div>
      <button className="entry forge-plugin-manage" onClick={onPlugins}><Puzzle/><span>插件</span></button>
      <button className="entry" onClick={onSchedules}><CalendarClock/><span>定时任务</span></button>
      <div className="on-search">
        <button className="on-search-mode" aria-label="搜索范围" title={`${searchScopes[scope]} · ${searchModes[mode]}`}
          aria-haspopup="menu" aria-expanded={menu?.view === 'search'} onClick={e => showView(e, 'search')}>
          <Search />{standalone && (scope === 'all' ? '全部' : '当前')}{mode !== 'both' && (mode === 'title' ? '标题' : '正文')}<ChevronDown />
        </button>
        <input ref={input} aria-label="搜索对话" placeholder={searchModes[mode]} value={query}
        onChange={e => {
          if (!text && e.target.value.trim() && spaces.length && source === 'omp') beforeSearch.current = scroll.current.scrollTop
          setQuery(e.target.value); setCursor(null)
        }} onKeyDown={searchKey} />
        {query ? <IconButton icon={X} title="清空搜索" onClick={() => { setQuery(''); input.current.focus() }} /> : <kbd>Ctrl K</kbd>}</div>
      <div className="on-source">{sources.map(([value, label]) =>
        <button key={value} title={value === 'omp-legacy' ? '原版 OMP · 只读' : value === 'hermes' ? 'Hermes · 只读' : label} aria-pressed={source === value} onClick={() => chooseSource(value)}>{label}</button>)}</div>
      {source === 'omp' && <SpaceBar spaces={spaces} activeId={spaceId} stats={index.stats} collapsed={!!saved.spacesCollapsed}
        onCollapse={value => patch({spacesCollapsed:value})} onSelect={id => switchSpace(id)} onCreate={fields => createSpace(fields)}
        onEdit={(id,fields) => patch({spaces:spaces.map(s => s.id === id ? {...s,...fields} : s)})}
        onCopy={copySpace} onDelete={removeSpace} onManage={id => setSpaceAction({mode:'manage',id})}
        onOrder={ids => {const byId = new Map(spaces.map(s => [s.id,s])); patch({spaces:ids.map(id => byId.get(id))})}}
        onDropItem={dropInSpace}/>}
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
      {text && scoped && <button className="on-search-space" title="切换工作区搜索范围" onClick={() => setSearchSpace(localSearch ? 'all' : 'current')}>{localSearch ? '本区' : '全区'}</button>}
      {text && <span title="搜索结果">{count}</span>}
      {!!unread.length && <button className="os-next" title="打开下一条未读对话" onClick={() => choose(unread[0])}>{unread.length} 未读</button>}
      {loading && <BusyDots aria-label={loading} />}
      <button className="on-icon on-sort" title={`排序方式 · ${sortLabels[sortBy]}`} aria-label="排序方式" aria-haspopup="menu"
        aria-expanded={menu?.view === 'sort'} onMouseDown={preserveSearch} onClick={e => showView(e, 'sort')}><ArrowDownWideNarrow /></button>
      <button className={`on-icon on-view${filterActive ? ' filtered' : ''}`} title={filterActive ? '筛选器 · 已启用' : '筛选器'} aria-label="筛选器" aria-haspopup="menu"
        aria-expanded={menu?.view === 'filters'} onMouseDown={preserveSearch} onClick={e => showView(e, 'filters')}><ListFilter /></button>
      {/* Keep the empty search field from collapsing and shifting this button between mouse down and click. */}
      {source === 'omp' && !text && !archive && !filter && <IconButton title="添加项目文件夹" icon={FolderPlus} onMouseDown={e => { if (document.activeElement === input.current) e.preventDefault() }} onClick={() => { input.current?.blur(); addProject() }} />}
      {archive && !text && <IconButton title="返回对话" icon={X} onClick={() => setArchive(false)} />}
    </div>
    {searchError && <div className="on-search-error" role="alert"><span>{searchError}</span><button onClick={retry}>重试</button></div>}
    {!!incomplete?.length && <div className="on-search-incomplete" role="status">
      {incomplete.map(key => sourceLabels.get(key)).join('、')} 的正文索引未建立或不完整。请前往设置 → 存储管理 → 搜索索引。
    </div>}
    <div ref={scroll} className="on-scroll" onScroll={event => {
      // A locate jump can deliver its scroll event after a right-click at the new position.
      if (menu && (!menu.view || menu.view === 'pins') && menu.scrollTop !== event.currentTarget.scrollTop) setMenu(null)
    }}
      onDragOver={e => {
        if (!folderDrag.current) return
        if (!e.target.closest('.on-group,.on-session')) clearPlacement()
        scrollAtEdge(e.clientY)
      }} onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) clearPlacement() }}>
      <div style={{ height: virtual.getTotalSize(), position: 'relative' }}>
        {insertAt >= 0 && <div className="on-insertion" style={{top:virtual.getTotalSize() - (rows.length-insertAt)*rowHeight, left:12 + Math.min(60, 12*((placement.parent?.depth ?? (placement.parent ? 0 : -1))+1))}}/>}
        {virtual.getVirtualItems().map(item => {
          const row = rows[item.index]
          const boundary = boundaries?.get(item.index)
          const transform = `translateY(${item.start}px)`
          if (row === recentSlot) return <div key={item.key} ref={virtual.measureElement} data-index={item.index}
            className="on-recent-slot" style={{transform}} data-boundary={boundary}>
            {boundary && <i role="separator" className="on-pin-divider"/>}
            <RecentChats key={spaceId} entries={recentEntries} settings={recentSettings} now={now} activeId={selectedKey === recentSlot.key ? activeId : null}
              patch={changes => patch({recentChats:{...saved.recentChats,...changes}})} viewportHeight={virtual.scrollRect?.height || 0}
              onSelect={entry => chooseShortcut(entry,recentSlot.key)} onMenu={(e,entry) => showMenu(e,{entry,shortcut:'recent'})}
              Activity={Activity} relativeTime={relativeTime} titleOf={chatTitle} statusOf={sessionStatus}/>
          </div>
          if (row === projectSlot) {
            const folded = !!closed[projectSlot.key]
            const Arrow = folded ? ChevronRight : ChevronDown
            return <div key={item.key} className="on-tree-slot" style={{transform,height:item.size}} data-boundary={boundary}>
              {boundary && <i role="separator" className="on-pin-divider"/>}
              <button className="on-tree-toggle" aria-expanded={!folded} aria-label="项目" title={folded ? '展开全部项目' : '收起全部项目'}
                onClick={() => patch({closed:{...layout.closed,[projectSlot.key]:!folded}})}>
                <Arrow/><Folders/><span>项目</span>
                {folded && <Activity state={groupActivity(list)}/>}
                <span className="on-count" title="项目区对话数">{list.length}</span>
              </button>
            </div>
          }
          const style = {transform,height:item.size}
          const depth = row.depth ?? shownProjects.get(row.project?.key)?.depth ?? 0
          if (depth && groupBy !== 'none' && !text && !archive) style['--tree-depth'] = Math.min(5, depth)
          return <div key={item.key} data-shortcut={row.path?.startsWith('link:') ? undefined : row.shortcut}
            data-boundary={boundary} data-end={boundaries?.has(item.index+1) || undefined}
            className={`on-row${location?.key === item.key ? ' on-located' : ''}${dragSource && belongs(row, dragSource) ? ' on-dragged' : ''}`} style={style}>
            {boundary && <i role="separator" className="on-pin-divider"/>}{renderRow(row)}</div>
        })}
      </div>
      {!rows.length && !searchError && <div className="on-empty">{loading ? `${loading}…` : text || filter || filtered ? '没有匹配的对话' : archive ? '还没有已归档的对话' : hermes ? '没有 Hermes 历史对话' : source === 'agy' ? '没有 Antigravity 历史对话' : '还没有对话'}
        {filter ? <button onClick={() => setFilter('')}>清除状态筛选</button> : filtered ? <button onClick={() => patch({ filters: defaultFilters })}>重置筛选器</button> : !text && !archive && source === 'omp' && (currentSpace ? <button onClick={() => setSpaceAction({mode:'manage',id:spaceId})}><FolderPlus/>添加项目或对话</button> : <button onClick={addProject}><FolderPlus />添加目录</button>)}</div>}
    </div>
    <footer className="on-footer">{!hermes && <button aria-pressed={archive && !text} onClick={() => { setQuery(''); setArchive(!archive) }}><Archive />已归档{archived > 0 && <span>{archived}</span>}</button>}
      <IconButton icon={refreshing ? BusyDots : RefreshCw} title="刷新会话" disabled={refreshing} onClick={reload} /><IconButton icon={Settings} title="设置" onClick={onSettings} /></footer>
    {menu && <Menu menu={menu} close={() => setMenu(null)} items={menu.view ? null : menuItems(menu).filter(Boolean)}>
      {menu.view === 'search' ? <>
        <Choices title="搜索范围" labels={searchModes} value={mode} onChange={searchMode => changeSearch({ searchMode })} />
          {scoped && <Choices title="工作区范围" labels={spaceScopes} value={searchSpace} onChange={value => {setSearchSpace(value); setMenu(null); input.current.focus()}}/>}
          {standalone && !localSearch && <Choices title="搜索来源" labels={searchScopes} value={scope} onChange={searchScope => changeSearch({ searchScope })} />}
      </>
        : menu.view && <ViewMenu view={menu.view} close={() => setMenu(null)} layout={{...layout,source,sortBy}} patch={patch}
        {...{archive, setArchive, filter, setFilter, filtered, changeSort}} />}
    </Menu>}
    {spaceAction && index && (spaceAction.mode === 'links' ?
      <SpaceLinks entry={spaceAction.entry} folders={[...shownProjects.values()].filter(p => index.items.has(p.key) && !hiddenProjects[p.key])}
        links={links?.[spaceAction.key]} onClose={() => setSpaceAction(null)} onSave={keys => {
          saveLinks(spaceAction.key,keys)
          setSpaceAction(null)
        }}/> :
      <SpaceMembers spaces={spaces} activeId={spaceId} items={spaceItems} action={spaceAction}
        onSave={next => { patch({spaces:next}); setSpaceAction(null) }} onClose={() => setSpaceAction(null)}/>)}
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
