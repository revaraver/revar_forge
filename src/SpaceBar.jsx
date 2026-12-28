import React, { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  BookOpen, Briefcase, ChevronDown, ChevronRight, Code, Copy, Ellipsis, FlaskConical, Folder,
  Folders, Inbox, Layers, LayoutGrid, Palette, Pencil, Plus, Search, Star, Trash2, X,
} from 'lucide-react'
import './spaceBar.css'

const builtins = [{ id: 'all', name: '全部', Icon: LayoutGrid }, { id: 'loose', name: '未分类', Icon: Inbox }]
const icons = {
  layers: [Layers, '图层'], folder: [Folder, '文件夹'], code: [Code, '代码'], star: [Star, '星标'],
  book: [BookOpen, '书籍'], briefcase: [Briefcase, '公文包'], flask: [FlaskConical, '实验'], palette: [Palette, '调色板'],
}
const colors = ['#5281d9', '#8770d5', '#c866a2', '#d45d55', '#d68a2e', '#7d9e38', '#2a9e86', '#56869c']
const spaceType = 'application/x-revar-forge-space'
const itemTypes = ['application/x-forge-session', 'application/x-revar-forge-project', 'application/x-revar-forge-pinned-project']
const accepts = transfer => transfer.types.includes(spaceType) || itemTypes.some(type => transfer.types.includes(type))

function SpaceDialog({ panel, close, children }) {
  const ref = useRef(null)
  const menu = panel.mode === 'menu'
  useLayoutEffect(() => {
    const el = ref.current
    el.showModal()
    if (menu) {
      el.style.left = `${Math.max(6, Math.min(panel.x, innerWidth - el.offsetWidth - 6))}px`
      el.style.top = `${Math.max(6, Math.min(panel.y, innerHeight - el.offsetHeight - 6))}px`
    } else el.querySelector('input')?.select()
    return () => el.close()
  }, [panel])
  function navigate(e) {
    if (!menu || !['ArrowUp', 'ArrowDown'].includes(e.key)) return
    e.preventDefault()
    const buttons = [...ref.current.querySelectorAll('button')]
    buttons[(buttons.indexOf(e.target) + (e.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length].focus()
  }
  return createPortal(<dialog ref={ref} className={menu ? 'on-menu space-menu' : 'space-dialog'}
    aria-label={panel.title} onKeyDown={navigate} onCancel={e => { e.preventDefault(); close() }}
    onClick={e => { if (e.target === e.currentTarget) close() }}>
    {children}
  </dialog>, document.body)
}

function SpaceForm({ panel, close, save }) {
  const { space, mode } = panel
  const [name, setName] = useState(space?.name || '')
  const [icon, setIcon] = useState(space?.icon || 'layers')
  const [color, setColor] = useState(space?.color || colors[0])
  const deleting = mode === 'delete'
  function submit(e) {
    e.preventDefault()
    if (!name.trim()) return
    save({ name: name.trim(), color, icon })
  }
  return <form onSubmit={submit}>
    <header>{panel.title}</header>
    {deleting ? <p>确定删除「{name}」吗？仅移除此工作区，项目和对话都会保留。</p> : <>
      <input type="text" aria-label="工作区名称" placeholder="工作区名称" value={name} onChange={e => setName(e.target.value)} />
      <div role="group" aria-label="工作区图标" className="space-options" style={{ '--space-color': color }}>
        {Object.entries(icons).map(([key, [Icon, label]]) => <button key={key} type="button" title={label} aria-label={label}
          aria-pressed={key === icon} onClick={() => setIcon(key)}><Icon /></button>)}
      </div>
      <div role="group" aria-label="工作区颜色" className="space-options">
        {colors.map(value => <button key={value} type="button" title={value} aria-label={value} aria-pressed={value === color}
          onClick={() => setColor(value)}><i style={{ background: value }} /></button>)}
        <input type="color" title="自定义颜色" aria-label="自定义颜色" value={color} onChange={e => setColor(e.target.value)} />
      </div>
    </>}
    <footer><button type="button" className="minor" onClick={close}>取消</button>
      <button type="submit" className={deleting ? 'space-danger' : 'primary'} disabled={!name.trim()}>
        {deleting ? '删除' : mode === 'edit' ? '保存' : '创建'}
      </button></footer>
  </form>
}

export default function SpaceBar({ spaces, activeId, stats, collapsed, onCollapse, onSelect, onCreate, onEdit, onCopy,
  onDelete, onManage, onOrder, onDropItem }) {
  const [panel, setPanel] = useState(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [target, setTarget] = useState('')
  const picker = useRef(null)
  const pickerId = useId()
  const active = builtins.find(s => s.id === activeId) || spaces.find(s => s.id === activeId) || builtins[0]
  const visible = spaces.slice(0, 4)
  if (!active.Icon && !visible.includes(active)) visible[visible.length - 1] = active
  const more = spaces.length > 4 || (collapsed && spaces.length > 0)
  const needle = query.trim().toLowerCase()
  const matches = open && [...builtins, ...spaces].filter(s => s.name.toLowerCase().includes(needle))
  const close = () => setPanel(null)
  function show(mode, title, space, position) {
    picker.current?.hidePopover()
    setPanel({ mode, title, space, ...position })
  }
  function save(values) {
    close()
    if (panel.mode === 'delete') onDelete(panel.space.id)
    else if (panel.mode === 'edit') onEdit(panel.space.id, values)
    else onCreate(values)
  }
  function drop(e, id) {
    const transfer = e.dataTransfer
    if (!accepts(transfer)) return
    e.preventDefault()
    e.stopPropagation()
    setTarget('')
    if (!transfer.types.includes(spaceType)) {
      picker.current?.hidePopover()
      onDropItem(id, transfer)
      return
    }
    const from = transfer.getData(spaceType)
    const ids = spaces.map(s => s.id)
    const i = ids.indexOf(from), j = ids.indexOf(id)
    if (i < 0 || i === j) return
    ids.splice(i, 1)
    ids.splice(j, 0, from)
    onOrder(ids)
  }
  function card(space) {
    const { id, name } = space
    const Icon = space.Icon || icons[space.icon]?.[0] || Layers
    const { count = 0, busy, unread, waiting } = stats.get(id) || {}
    const detail = [`${count} 个对话`, waiting && `${waiting} 等待处理`, busy && `${busy} 运行中`, unread && `${unread} 未读`].filter(Boolean).join(' · ')
    const drag = !space.Icon && {
      draggable: true,
      onContextMenu(e) {
        e.preventDefault()
        e.stopPropagation()
        const rect = e.currentTarget.getBoundingClientRect()
        show('menu', name, space, { x: e.clientX || rect.left, y: e.clientY || rect.bottom })
      },
      onDragStart(e) {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData(spaceType, id)
      },
      onDragOver(e) {
        if (!accepts(e.dataTransfer)) return
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = 'move'
        setTarget(id)
      },
      onDragLeave() { setTarget('') },
      onDragEnd() { setTarget('') },
      onDrop(e) { drop(e, id) },
    }
    return <button key={id} type="button" className="space-card" data-space-id={id} data-drop={target === id || undefined}
      aria-pressed={active.id === id} aria-label={name} aria-description={detail} title={`${name} · ${detail}`}
      style={{ '--space-color': space.Icon ? 'var(--accent)' : space.color || colors[0] }} {...drag}
      onClick={() => { picker.current?.hidePopover(); onSelect(id) }}>
      <Icon /><span>{name}</span>
      <small>{count > 999 ? '999+' : count}</small>
      <span className="space-status" aria-hidden="true">
        {!!waiting && <i className="space-waiting" />}{!!busy && <i className="space-busy" />}{!!unread && <i className="space-unread" />}
      </span>
    </button>
  }
  const add = <button type="button" className="on-icon" title="新建工作区" aria-label="新建工作区" aria-haspopup="dialog"
    onClick={() => show('create', '新建工作区')}><Plus /></button>
  const browse = more && <button type="button" className="space-more" popoverTarget={pickerId} aria-haspopup="dialog"
    aria-label="更多工作区" title="更多工作区" onDragEnter={e => { if (accepts(e.dataTransfer)) picker.current.showPopover() }}>
    <Ellipsis />{!collapsed && '更多'}
  </button>
  const menu = panel?.mode === 'menu' && panel.space
  return <section className="space-bar" aria-label="工作区">
    {!spaces.length ? <div className="space-empty">{builtins.map(card)}{add}</div> : <>
      <div className="space-head">
        <button type="button" className="space-fold" aria-label={collapsed ? '展开工作区' : '收起工作区'}
          aria-expanded={!collapsed} onClick={() => onCollapse(!collapsed)}>
          {collapsed ? <ChevronRight /> : <><ChevronDown />工作区</>}
        </button>
        {collapsed && <>{card(active)}{browse}</>}{add}
      </div>
      {!collapsed && <><div className="space-grid">{builtins.map(card)}{visible.map(card)}</div>{browse}</>}
    </>}
    {more && createPortal(<div id={pickerId} ref={picker} popover="auto" className="space-picker" role="dialog" aria-label="更多工作区"
      onToggle={e => {
        const shown = e.newState === 'open'
        setOpen(shown)
        if (shown) e.currentTarget.querySelector('input').focus()
        else setQuery('')
      }}>
      <header><Search /><input type="search" aria-label="搜索工作区" placeholder="搜索工作区" value={query}
        onChange={e => setQuery(e.target.value)} onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && matches[0]) { picker.current.hidePopover(); onSelect(matches[0].id) }
        }} />{add}<button type="button" className="icon" aria-label="关闭" popoverTarget={pickerId}><X /></button></header>
      {open && <div className="space-grid">{matches.length ? matches.map(card) : <p>没有匹配的工作区</p>}</div>}
    </div>, document.body)}
    {panel && <SpaceDialog key={panel.mode} panel={panel} close={close}>
      {menu ? <div role="menu" onContextMenu={e => e.preventDefault()}>
        <button role="menuitem" onClick={() => show('edit', '编辑工作区', menu)}><Pencil />编辑工作区</button>
        <button role="menuitem" onClick={() => { close(); onCopy(menu.id) }}><Copy />复制工作区</button>
        <button role="menuitem" onClick={() => { close(); onManage(menu.id) }}><Folders />管理工作区内容</button>
        <button role="menuitem" className="on-danger" onClick={() => show('delete', '删除工作区', menu)}><Trash2 />删除工作区</button>
      </div> : <SpaceForm panel={panel} close={close} save={save} />}
    </SpaceDialog>}
  </section>
}
