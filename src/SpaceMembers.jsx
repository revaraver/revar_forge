import React, {useCallback, useLayoutEffect, useMemo, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import {useVirtualizer} from '@tanstack/react-virtual'
import {ChevronDown, ChevronRight, Folder, MessageSquare, Plus, X} from 'lucide-react'
import {includesItem, makeSpace, setMember} from './sidebarSpaces.mjs'
import './spaceMembers.css'

function MembersDialog({title, onClose, save, disabled, children}) {
  const dialog = useRef(null)
  useLayoutEffect(() => {
    const el = dialog.current
    el.showModal()
    el.querySelector('input[type=text]')?.focus()
    return () => el.close()
  }, [])
  return createPortal(<dialog ref={dialog} className="on-dialog on-space-members" aria-label={title}
    onCancel={event => { event.preventDefault(); onClose() }}>
    <form onSubmit={event => { event.preventDefault(); if (!disabled) save() }}>
      <header>{title}<button type="button" className="on-icon" aria-label="关闭" onClick={onClose}><X/></button></header>
      {children}
      <footer><button type="button" onClick={onClose}>取消</button><button type="submit" className="primary" disabled={disabled}>保存</button></footer>
    </form>
  </dialog>, document.body)
}

function MemberTree({rows, branches, closed, toggle, space, mixed, change}) {
  const scroll = useRef(null)
  const getItemKey = useCallback(index => rows[index].key, [rows])
  const virtual = useVirtualizer({count:rows.length, getScrollElement:() => scroll.current,
    getItemKey, estimateSize:() => 34, overscan:8})
  return <div className="on-member-tree" ref={scroll}>
    <div style={{height:virtual.getTotalSize(), position:'relative'}}>
      {virtual.getVirtualItems().map(row => {
        const item = rows[row.index]
        const {key, name, depth} = item
        const checked = includesItem(space, item)
        const partial = mixed.has(key)
        const folded = closed.has(key)
        const hint = partial ? (checked ? '已选，部分排除' : '仅选部分子项') :
          space.members[key] === false ? '已排除' : checked && !space.members[key] ? '继承' : ''
        return <div className="on-member-row" key={key} style={{height:row.size, transform:`translateY(${row.start}px)`, paddingInlineStart:Math.min(depth * 16, 112)}}>
          {branches.has(key) ? <button type="button" className="on-icon" aria-expanded={!folded}
            aria-label={`${folded ? '展开' : '折叠'}${name}`} onClick={() => toggle(key)}>
            {folded ? <ChevronRight/> : <ChevronDown/>}
          </button> : <span className="on-member-indent"/>}
          <label title={name}>
            <input type="checkbox" aria-label={name} checked={checked} ref={el => { if (el) el.indeterminate = partial }}
              onChange={event => change(item, event.target.checked)}/>
            {item.kind === 'project' ? <Folder/> : <MessageSquare/>}
            <span>{name}</span>{hint && <small>{hint}</small>}
          </label>
        </div>
      })}
    </div>
    {!rows.length && <p>没有匹配的项目或对话</p>}
  </div>
}

function ManageMembers({id, spaces, items, onSave, onClose}) {
  const [draft, setDraft] = useState(null)
  const [query, setQuery] = useState('')
  const [closed, setClosed] = useState(() => new Set())
  const [searchClosed, setSearchClosed] = useState(() => new Set())
  const space = draft || spaces.find(s => s.id === id)
  const text = query.trim().toLowerCase()
  const folded = text ? searchClosed : closed
  const fold = text ? setSearchClosed : setClosed
  const byKey = useMemo(() => {
    const index = new Map()
    for (const item of items) index.set(item.key, item)
    return index
  }, [items])
  // Only rules that change their parent's effective state create a mixed branch.
  const mixed = useMemo(() => {
    const result = new Set()
    for (const key of Object.keys(space.members)) {
      const chain = byKey.get(key)?.chain
      const parent = chain && byKey.get(chain[1])
      if (!parent || includesItem(space, parent) === space.members[key]) continue
      for (let i = 1; i < chain.length; i++) result.add(chain[i])
    }
    return result
  }, [byKey, space])
  const {matches, branches} = useMemo(() => {
    let matches = items
    if (text) {
      const found = new Set()
      for (const item of items) if (item.name.toLowerCase().includes(text)) {
        for (const key of item.chain) found.add(key)
      }
      matches = items.filter(item => found.has(item.key))
    }
    const branches = new Set()
    for (const item of matches) if (item.depth) branches.add(item.chain[1])
    return {matches, branches}
  }, [items, text])
  const rows = useMemo(() => folded.size ? matches.filter(item => !item.chain.some((key, i) => i && folded.has(key))) : matches, [matches, folded])
  function toggle(key) {
    const next = new Set(folded)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    fold(next)
  }
  function save() {
    onSave(spaces.map(s => s.id === id ? {...s, members:space.members} : s))
  }
  return <MembersDialog title="管理工作区成员" save={save} onClose={onClose}>
    <div className="on-member-name"><i style={{backgroundColor:space.color}}/><span title={space.name}>{space.name}</span></div>
    <p>勾选项目会包含子项目和今后新增的对话。可单独取消勾选，排除其中的项目或对话。</p>
    <div className="on-member-tools">
      <input autoFocus type="text" aria-label="搜索项目或对话" placeholder="搜索项目或对话" value={query}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault() }}
        onChange={event => { setQuery(event.target.value); setSearchClosed(new Set()) }}/>
      <button type="button" className="on-pick" disabled={!branches.size} onClick={() => fold(folded.size ? new Set() : branches)}>
        {folded.size ? '全部展开' : '全部折叠'}
      </button>
    </div>
    <MemberTree key={text} rows={rows} branches={branches} closed={folded} toggle={toggle} space={space} mixed={mixed}
      change={(item, enabled) => setDraft(setMember(space, item, enabled, rows))}/>
  </MembersDialog>
}

function SpaceTargets({action, spaces, items, activeId, onSave, onClose}) {
  const moving = action.mode === 'move'
  const source = moving && spaces.find(s => s.id === activeId)
  const targets = moving ? spaces.filter(s => s !== source) : spaces
  const item = useMemo(() => items.find(node => node.key === action.key), [items, action.key])
  const [changes, setChanges] = useState({})
  const [target, setTarget] = useState('')
  const [creating, setCreating] = useState(!targets.length)
  const [name, setName] = useState('')
  function save() {
    const next = spaces.map(space => {
      if (space === source) return setMember(space, item, false, items)
      if (moving && space.id !== target) return space
      const enabled = moving ? true : changes[space.id]
      if (enabled === undefined || enabled === includesItem(space, item)) return space
      return setMember(space, item, enabled, items)
    })
    if (creating) next.push(setMember(makeSpace({name}), item, true, items))
    onSave(next)
  }
  return <MembersDialog title={moving ? '移动到工作区' : '添加到工作区'} save={save} onClose={onClose}
    disabled={!item || (creating ? !name.trim() : moving && !targets.some(s => s.id === target))}>
    <div className="on-origin"><strong>{item?.name || '项目或对话已不可用'}</strong></div>
    <p>{source ? `从「${source.name}」移出并加入所选工作区，其他工作区保持不变。` : moving ? '请选择目标工作区。' : '可同时加入多个工作区。取消勾选即可移出。'}</p>
    {item && targets.length > 0 && <div className="on-options">
      {targets.map(space => {
        const included = includesItem(space, item)
        return <label className="on-member-target" key={space.id} title={space.name}>
          <input type={moving ? 'radio' : 'checkbox'} name="workspace" aria-label={space.name}
            checked={moving ? target === space.id : changes[space.id] ?? included}
            onChange={event => {
              if (moving) { setCreating(false); setTarget(space.id) }
              else setChanges({...changes, [space.id]:event.target.checked})
            }}/>
          <i style={{backgroundColor:space.color}}/><span>{space.name}</span>
          {moving && included && <small>已加入</small>}
        </label>
      })}
    </div>}
    {item && (creating ? <div className="on-member-tools">
      <input autoFocus type="text" aria-label="工作区名称" placeholder="新建工作区名称" value={name} onChange={event => setName(event.target.value)}/>
      {targets.length > 0 && <button type="button" className="on-icon" aria-label="取消新建" onClick={() => setCreating(false)}><X/></button>}
    </div> : <button type="button" className="on-pick" onClick={() => { setTarget(''); setCreating(true) }}><Plus/>新建工作区</button>)}
  </MembersDialog>
}

export default function SpaceMembers({action, spaces, items, activeId, onSave, onClose}) {
  return action.mode === 'manage'
    ? <ManageMembers key={action.id} id={action.id} spaces={spaces} items={items} onSave={onSave} onClose={onClose}/>
    : <SpaceTargets key={action.mode + action.key} action={action} spaces={spaces} items={items} activeId={activeId} onSave={onSave} onClose={onClose}/>
}
