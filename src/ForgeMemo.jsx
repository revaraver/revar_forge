import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Check, Circle, CircleCheck, Copy, ExternalLink, FileText, FolderOpen, Link2, NotebookPen,
  ChevronRight, ListFilter, LocateFixed, MessageSquare, Paperclip, Pencil, Pin, PinOff,
  Plus, RefreshCw, Search, Trash2, X
} from 'lucide-react'
import { Empty, Icon, Pending, useResource } from './PanelTools.jsx'
import { confirmAction } from './confirmAction.js'
import './forge-memo.css'

const types = { note: '笔记', todo: '待办', file: '文件', link: '链接' }
const filters = { '': '全部', pinned: '置顶', file: '文件', note: '笔记', todo: '待办', link: '链接' }
const glyphs = { note: NotebookPen, todo: Circle, file: Paperclip, link: Link2 }
const text = value => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value)
const list = value => Array.isArray(value) ? value : []
const basename = path => path.split(/[\\/]/).at(-1)
const fileKey = file => file.replaceAll('\\', '/').toLowerCase()
const clean = error => String(error.message || error).replace(/^Error invoking remote method '.*?': Error: /, '')
const isAI = item => ['agent', 'ai', 'assistant'].includes(item.source) || item.ai === true
const safeLink = url => /^https?:\/\//i.test(url) && URL.canParse(url)

function time(value) {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(+date) ? text(value) : date.toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
}

// The archive's raw document is also available to inspect. Never feed this
// display projection back to the writer as a replacement document.
function entryRow(raw, index, resolved) {
  const item = raw && typeof raw === 'object' ? raw : { content: text(raw) }
  const files = [...new Set((resolved ?? [...list(item.paths), item.path]).filter(p => typeof p === 'string' && p))]
  const type = text(item.type) || (files.length ? 'file' : item.url ? 'link' : 'note')
  const tags = [...new Set([item.tags].flat().map(text).filter(Boolean))]
  const search = [item.title, item.content, item.url, item.source, item.createdAt, item.updatedAt,
    Object.hasOwn(types, type) ? types[type] : text(raw), isAI(item) && 'AI', item.done && '已完成', item.pinned && '置顶',
    ...tags.map(tag => '#' + tag), ...files, ...Object.values(item.copySources || {})].filter(Boolean).map(text).join(' ').toLowerCase()
  return { item, index, files, type, tags, search }
}

function rowsFor(data, archive) {
  const doc = archive ? archive.memoData : data?.memo
  return list(Array.isArray(doc) ? doc : doc?.items).map((raw, index) => entryRow(raw, index, archive?.memoPaths?.[index]))
    .sort((a, b) => Number(!!b.item.pinned) - Number(!!a.item.pinned) ||
      (Date.parse(b.item.updatedAt || b.item.createdAt) || 0) - (Date.parse(a.item.updatedAt || a.item.createdAt) || 0))
}

function Attachment({ file, name, paths, copy, size, children }) {
  const label = name || basename(file)
  const hint = [file, size != null && `${size.toLocaleString()} B`].filter(Boolean).join(' · ')
  return <div className="fm-file" onContextMenu={e => paths.act('menu', file, e)}>
    <button type="button" className="op-name" title={`内置预览 · ${hint}`} onClick={() => paths.preview(file)}>
      <FileText size={15}/><span className="op-cut">{label}</span>
    </button>
    {copy && <span className="fm-badge" title={typeof copy === 'string' ? `原件 · ${copy}` : undefined}>独立副本</span>}
    <Icon icon={FolderOpen} title="在文件夹中显示" onClick={() => paths.act('reveal', file)} />
    <Icon icon={ExternalLink} title="外部打开" onClick={() => paths.act('open', file)} />
    {children}
  </div>
}

function Entry({ row, paths, copies, managed, locked, busy, compact, onEdit, onPatch, onRemove, onTag, onLocate }) {
  const [expanded, expand] = useState(false)
  const { item, type, files, tags } = row
  const known = Object.hasOwn(types, type)
  const Glyph = item.done ? CircleCheck : known ? glyphs[type] : NotebookPen
  const title = text(item.title) || (files.length ? basename(files[0]) + (files.length > 1 ? ` 等 ${files.length} 个文件` : '') : '')
  const canEdit = !locked && known && !!item.id
  const markedCopy = item.managedCopy && !files.some(file => managed.has(fileKey(file)) || Object.hasOwn(copies, file))
  const url = text(item.url)
  const created = time(item.createdAt), updated = time(item.updatedAt)
  return <article className={'fm-entry' + (item.pinned ? ' is-pinned' : '') + (item.done ? ' is-done' : '')}
    data-memo-id={item.id} data-source={row.owner?.source} data-session-id={row.owner?.id}>
    {row.owner && <div className="fm-row fm-origin">
      <button className="fm-source" type="button" disabled={!onLocate || busy} title={`定位来源 · ${row.owner.title}`} onClick={onLocate}>
        <LocateFixed size={13}/><span className="op-cut">{row.owner.title}</span>
      </button>
      <span>{row.owner.source === 'agy' ? 'Antigravity' : 'Forge'}{locked && ' · 只读'}</span>
    </div>}
    <div className="fm-row fm-meta">
      {canEdit && type === 'todo' ? <Icon icon={Glyph} title={item.done ? '恢复待办' : '标记完成'} aria-pressed={!!item.done} disabled={busy}
        onClick={() => onPatch({ id: item.id, done: !item.done })}/> : <Glyph size={14}/>}
      <span className="fm-type" data-type={type}>{known ? types[type] : text(type)}</span>
      {isAI(item) && <span className="fm-badge">AI</span>}
      {markedCopy && <span className="fm-badge">独立副本</span>}
      {item.done && <span className="fm-done">已完成</span>}
      <span className="op-grow op-cut" title={[created && `创建于 ${created}`, updated && `更新于 ${updated}`].filter(Boolean).join('\n')}>{updated || created}</span>
      {canEdit ? <div className="fm-tools">
        <Icon icon={item.pinned ? PinOff : Pin} aria-pressed={!!item.pinned} title={item.pinned ? '取消置顶' : '置顶'} disabled={busy} onClick={() => onPatch({ id: item.id, pinned: !item.pinned })}/>
        <Icon icon={Pencil} title="编辑" disabled={busy} onClick={() => onEdit(item)}/>
        <Icon icon={Trash2} title="删除" disabled={busy} onClick={() => onRemove(item)}/>
      </div> : item.pinned && <span className="fm-badge"><Pin size={12}/> 置顶</span>}
    </div>
    {compact ? <button className="fm-summary" aria-expanded={expanded} onClick={() => expand(!expanded)}>
      <ChevronRight size={14}/><strong className="op-cut op-grow">{title || text(item.content) || url || '无标题'}</strong>
      {files.length > 0 && <span className="fm-badge"><Paperclip size={12}/>{files.length}</span>}
      {url && <Link2 size={13}/>}
    </button> : title && <strong className="fm-title">{title}</strong>}
    {(!compact || expanded) && <>
      {item.content != null && text(item.content) && <div className="fm-text">{text(item.content)}</div>}
      {url && (safeLink(url) ? <div className="fm-row fm-url">
        <button className="op-cut op-grow" title={url} onClick={() => paths.act('open', url)}>{url}</button>
        <Icon icon={Copy} title="复制链接" onClick={() => paths.act('copy', url)}/>
      </div> : <div className="fm-text">{url}</div>)}
      {files.length > 0 && <div className="fm-attachments">{files.map(file =>
        <Attachment key={file} file={Object.hasOwn(copies, file) ? copies[file] : file} paths={paths}
          copy={Object.hasOwn(copies, file) ? item.copySources?.[file] || true : managed.has(fileKey(file))} />
      )}</div>}
      {tags.length > 0 && <div className="fm-tags">{tags.map(tag => <button key={tag} onClick={() => onTag(tag)}>#{tag}</button>)}</div>}
      {!known && !row.owner && <details><summary>原始条目</summary><pre>{JSON.stringify(item, null, 2)}</pre></details>}
    </>}
  </article>
}

function Editor({ initial, copies, busy, disabled, conflict, onSave, onCancel, toast }) {
  const [draft, set] = useState(() => ({ type: 'note', title: '', content: '', url: '', pinned: false, done: false, ...initial,
    paths: initial.paths || (initial.path ? [initial.path] : []) }))
  const [tags, setTags] = useState(list(initial.tags).join('，'))
  const [copy, setCopy] = useState(!initial.id || !!initial.managedCopy)
  const patch = values => set(prev => ({ ...prev, ...values }))
  const type = draft.type
  async function pick() {
    try {
      const picked = await window.forge.call('pick', { kind: 'file', multiple: true })
      if (picked) set(prev => ({ ...prev, paths: [...new Set([...prev.paths, ...[picked].flat()])] }))
    } catch (error) { toast(clean(error)) }
  }
  function submit(event) {
    event.preventDefault()
    const { id, title, content, url, paths, pinned, done, source } = draft
    onSave({ id, title, type, content, url, paths, pinned, done, source: source || 'user',
      tags: tags.split(/[,，;；\n]+/).map(tag => tag.trim().replace(/^#/, '')).filter(Boolean) }, copy)
  }
  return <form className="fm-editor" onSubmit={submit} onKeyDown={e => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.currentTarget.requestSubmit() }
    if (e.key === 'Escape' && !busy) onCancel()
  }}>
    <fieldset disabled={busy}>
      <div className="fm-row fm-types">{Object.entries(types).map(([key, label]) =>
        <button key={key} className="op-action" type="button" aria-pressed={type === key} onClick={() => patch({ type: key })}>{label}</button>)}</div>
      <input autoFocus aria-label="标题" placeholder="标题（可选）" value={draft.title} onChange={e => patch({ title: e.target.value })}/>
      {(type === 'link' || draft.url) && <input aria-label="链接地址" placeholder="https://…" value={draft.url} onChange={e => patch({ url: e.target.value })}/>}
      <textarea aria-label="内容" rows={4} placeholder={type === 'todo' ? '要完成的事项…' : '记录内容或说明…'} value={draft.content} onChange={e => patch({ content: e.target.value })}/>
      <input aria-label="标签" placeholder="标签，用逗号分隔" value={tags} onChange={e => setTags(e.target.value)}/>
      {draft.paths.map(file => <div key={file} className="fm-row"><span className="op-grow op-cut op-tail" title={copies[file] || file}>{copies[file] ? `独立副本 · ${basename(file)}` : file}</span>
        <Icon icon={X} title="移除附件" onClick={() => patch({ paths: draft.paths.filter(p => p !== file) })}/></div>)}
      <div className="fm-row fm-wrap">
        <button type="button" className="op-action" onClick={pick}><Paperclip size={14}/>添加文件</button>
        <label title="已保存的副本不会重复复制"><input type="checkbox" checked={copy} onChange={e => setCopy(e.target.checked)}/>保存独立副本</label>
      </div>
      <div className="fm-row fm-wrap">
        <label><input type="checkbox" checked={draft.pinned} onChange={e => patch({ pinned: e.target.checked })}/>置顶</label>
        {(type === 'todo' || draft.done) && <label><input type="checkbox" checked={draft.done} onChange={e => patch({ done: e.target.checked })}/>已完成</label>}
        <label><input type="checkbox" checked={isAI(draft)} onChange={e => patch({ source: e.target.checked ? 'agent' : 'user', ai: false })}/>AI 创建</label>
      </div>
      {conflict && <div className="op-danger" role="alert">此条目在其他窗口已修改或删除。请复制需要保留的内容，再取消编辑并查看最新版本。</div>}
      {list(initial.paths).some(file => copies[file] && !draft.paths.includes(file)) && <div className="op-danger">保存后将删除移除的独立副本，保留原文件。</div>}
      <div className="op-end"><button type="button" className="op-action" onClick={onCancel}>取消</button>
        <button type="submit" disabled={disabled || conflict} className="primary" title="Ctrl + Enter"><Check size={14}/>{busy ? '保存中…' : '保存'}</button></div>
    </fieldset>
  </form>
}

function MemoHeader({ panelId, all, switchTab, count, total, compact, setCompact, title, locked, onNew, editing,
  disabled, refresh, refreshing, query, search, filter, select, tag, selectTag }) {
  const tab = (key, label, value) => {
    const active = all === (key === 'all')
    return <button role="tab" key={key} id={`${panelId}-${key}`} data-tab={key} aria-label={label}
      aria-selected={active} aria-controls={panelId} tabIndex={active ? 0 : -1} disabled={!active && editing}
      title={!active && editing ? '请先保存或取消编辑' : undefined}
      onClick={() => !active && switchTab(!all)}>
      <span>{label}</span>{value != null && <span className="fm-count">{value}</span>}
    </button>
  }
  function navigate(event) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next = event.key === 'Home' ? false : event.key === 'End' ? true : !all
    if (editing) return
    if (next !== all) switchTab(next)
  }
  return <header className="fm-header">
    <div className="fm-row fm-top">
      <div className="fm-tabs" role="tablist" aria-label="备忘范围" onKeyDown={navigate}>
        {tab('current', '当前对话', count)}{tab('all', '全部对话', total)}
      </div>
      <div className="fm-row fm-actions">
        <button className="op-action fm-compact" aria-pressed={compact} title="紧凑模式，点击标题展开详情" onClick={() => setCompact(!compact)}>紧凑</button>
        {!locked && <button className="primary" title="在当前对话新增备忘" disabled={disabled} onClick={onNew}><Plus size={14}/>新建</button>}
      </div>
    </div>
    <div className="fm-row fm-context">
      <MessageSquare size={13}/><span className="op-cut op-grow fm-current-title" title={title}>{title}</span>
      {locked && !all && <span className="fm-badge">只读</span>}
      {refresh && <Icon icon={RefreshCw} title="刷新" disabled={refreshing} onClick={refresh}/>}
    </div>
    <div className="fm-search fm-row"><Search size={15}/>
      <input type="search" value={query} placeholder="搜索标题、正文、路径或标签…" aria-label="搜索备忘录" onChange={e => search(e.target.value)}/>
      <span className="fm-select" title="更多筛选">
        {filter === 'open' ? '未完成' : filter === 'done' ? '已完成' : <ListFilter size={16}/>}
        <select aria-label="筛选备忘录" value={filter} onChange={e => select(e.target.value)}>
          <option value="">全部</option><option value="pinned">已置顶</option><option value="open">未完成</option><option value="done">已完成</option>
          {Object.entries(types).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </span>
    </div>
    <div className="fm-filters" role="group" aria-label="快捷筛选">
      {Object.entries(filters).map(([key, label]) => <button key={key} data-filter={key || 'all'} aria-label={`筛选${label}`}
        aria-pressed={filter === key} onClick={() => select(key)}>{label}</button>)}
    </div>
    {tag && <div className="fm-tags"><button title="清除标签筛选" onClick={() => selectTag('')}>#{tag} <X size={12}/></button></div>}
  </header>
}

function ArchiveInfo({ archive }) {
  const doc = archive.memoData
  return <div className="fm-archive">
    <div className="fm-row fm-wrap"><strong>Antigravity · 只读档案</strong>{doc?.version != null && <span>v{text(doc.version)}</span>}{time(doc?.updatedAt)}</div>
    {doc?.clonedFrom && <div>克隆自 {text(doc.clonedFrom)}</div>}
    {(doc != null || archive.memoRaw != null) && <details><summary>{archive.memoRaw != null ? '格式异常 · 查看原始文件' : '查看完整 memo.json'}</summary>
      <pre>{archive.memoRaw ?? JSON.stringify(doc, null, 2)}</pre></details>}
  </div>
}

function useFilters() {
  const [query, search] = useState(''), [filter, select] = useState(''), [tag, selectTag] = useState('')
  function reset() { search(''); select(''); selectTag('') }
  return { query, search, filter, select, tag, selectTag, reset }
}

function useMemoWriter(refresh) {
  const [busy, saving] = useState(false), [problem, fail] = useState('')
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  async function change(target, item, copyToConversation, remove) {
    if (busy || !target || typeof target.revision !== 'string') return false
    saving(true); fail('')
    let submitted = false
    try {
      if (remove) {
        const detail = item.managedCopy ? '不再使用的独立副本也会删除。原文件保留。' : '原文件保留。'
        if (!await confirmAction('删除', '删除这条备忘？', detail) || !mounted.current) return false
      }
      submitted = true
      if (remove) await window.forge.call('memoDelete', { ...target, itemId: item.id })
      else await window.forge.call('memoSave', { ...target, item, copyToConversation })
      return true
    } catch (error) {
      fail(clean(error))
      return false
    } finally {
      saving(false)
      if (submitted && mounted.current) refresh()
    }
  }
  return { busy, problem, clear: () => fail(''),
    save: (target, item, copy = false) => change(target, item, copy, false),
    remove: (target, item) => change(target, item, false, true) }
}

function hasConflict(editor, data) {
  return !!(editor?.item.id && data && editor.revision !== data.revision &&
    JSON.stringify(editor.item) !== JSON.stringify(data.memo.items.find(row => row?.id === editor.item.id)))
}

const allSources = ['omp', 'agy']
const emptyPage = { rows: [], offset: 0, hasMore: false }

// item.id may be shared by clones. Only the enclosing row identifies the
// owning document, its revision and the base for portable attachments.
function listedRow({ id, title, source, revision, readOnly, item, key, files, copies, index }) {
  const row = entryRow(item, index, files)
  const owner = { id, title: title || id, source }
  const writable = source === 'omp' && !readOnly && item.id && revision && id && !/^(agy|legacy):/i.test(id)
  const target = writable ? { id, sid: id, revision } : null
  const managed = new Set((source === 'agy' ? row.files.filter(file => /[\\/]memo_files[\\/]/i.test(file)) : Object.values(copies)).map(fileKey))
  return { ...row, key, owner, target, managed, copies, revision, readOnly }
}

function useMemoList({ query, filter, tag }, sources, visible) {
  const [page, setPage] = useState(emptyPage)
  const load = useRef(null)
  const key = JSON.stringify([query, filter, tag, sources, visible])
  useEffect(() => {
    if (!visible || !sources.length) { setPage(emptyPage); return }
    let generation = 0, timer
    async function read(previous = emptyPage) {
      clearTimeout(timer)
      const ticket = ++generation
      setPage({ ...previous, key, loading: true, error: '' })
      try {
        const { rows, total, notices, hasMore } = await window.forge.call('memoList', {
          sources, query: query.trim(), filter, tag, offset: previous.offset, limit: 50
        })
        if (ticket !== generation) return
        const merged = new Map(previous.rows.map(row => [row.key, row]))
        for (const record of rows) {
          if (sources.includes(record.source)) merged.set(record.key, listedRow(record))
        }
        setPage({ key, rows: [...merged.values()], total, notices, offset: previous.offset + rows.length,
          hasMore: hasMore && rows.length > 0 })
      } catch {
        if (ticket === generation) setPage({ ...previous, key, loading: false, error: '无法读取全部对话备忘，请重试。' })
      }
    }
    load.current = read
    setPage({ ...emptyPage, key, loading: true })
    timer = setTimeout(read, query ? 180 : 0)
    const off = window.forge.on(event => {
      if (event.type === 'memoChanged' || event.type === 'sessionDeleted') {
        generation++
        clearTimeout(timer)
        setPage({ ...emptyPage, key, loading: true })
        timer = setTimeout(read, 125)
      }
    })
    return () => { generation++; clearTimeout(timer); off?.(); load.current = null }
  }, [key])
  const current = page.key === key ? page : { ...emptyPage, total: sources.length ? null : 0, loading: visible && !!sources.length }
  return { ...current, refresh: () => load.current?.(), more: () => load.current?.(current) }
}

function AllMemos({ className, header, paths, session, sid, visible, toast, sources, onLocateMemo }) {
  const controls = useFilters()
  const { query, filter, tag, selectTag, reset } = controls
  const { panelId, compact } = header
  const page = useMemoList(controls, sources, visible)
  const [editor, edit] = useState(null)
  const scroll = useRef(null)
  useEffect(() => { scroll.current.scrollTop = 0 }, [query, filter, tag])
  const ownerId = editor?.owner.id
  // Only open the owner's native snapshot for an explicit edit. A changed
  // filter, reordered page or deleted row must not retarget a draft.
  const owner = useResource(JSON.stringify([ownerId, visible]), () => ownerId && visible
    ? window.forge.call('memoRead', { id: ownerId, sid: ownerId }) : null,
    event => ownerId && event.type === 'memoChanged' && (event.id === ownerId || event.sid === ownerId))
  const refresh = () => { page.refresh(); if (editor) owner.refresh() }
  const writer = useMemoWriter(refresh)
  const conflict = hasConflict(editor, owner.data)
  const isCurrent = id => id === session.id || id === sid
  const locked = row => !row.target || (isCurrent(row.owner.id) && header.locked)
  const ownerLocked = editor && (locked(editor) || page.rows.some(row => row.owner.id === ownerId && row.readOnly))
  const wrongOwner = owner.data && owner.data.memo.conversationId !== ownerId
  const canSave = editor && !ownerLocked && !wrongOwner && !conflict && !owner.loading && !page.loading && !page.error &&
    typeof owner.data?.revision === 'string'
  const showCurrent = sources.includes(session.source || 'omp')
  const busy = writer.busy || !!editor
  async function save(item, copy) {
    if (!canSave || item.id !== editor.item.id) return
    const target = { ...editor.target, revision: owner.data.revision }
    if (await writer.save(target, item, copy)) edit(null)
  }
  async function locate(row) {
    const { id } = row.owner
    try {
      if (await onLocateMemo?.({ id }) === false) return
      if (isCurrent(id)) header.switchTab(false)
    } catch { toast('无法定位来源对话') }
  }
  function start(row) {
    writer.clear(); edit(row)
    scroll.current.scrollTop = 0
  }
  return <div className={className}>
    <MemoHeader {...header} {...controls} count={showCurrent ? header.count : null} total={page.total}
      title={showCurrent ? header.title : '全部对话'} locked={!showCurrent || header.locked}
      editing={busy} disabled={busy || header.disabled} refresh={refresh} refreshing={writer.busy || page.loading}/>
    {writer.problem && !conflict && <div role="alert" className="op-danger op-inset">{writer.problem}</div>}
    <div ref={scroll} className="op-scroll fm-body" role="tabpanel" id={panelId} aria-labelledby={`${panelId}-all`}>
      {editor && <>
        <h4 className="op-cut" title={editor.owner.title}>编辑 · {editor.owner.title}</h4>
        {ownerLocked && <div role="alert" className="op-danger">来源对话已变为只读，无法保存。</div>}
        {(owner.error || wrongOwner) && <div role="alert" className="op-danger">无法核对来源版本，请刷新后重试。</div>}
        <Editor initial={editor.item} copies={editor.copies} busy={writer.busy} disabled={!canSave}
          conflict={conflict} toast={toast} onSave={save} onCancel={() => { edit(null); writer.clear() }}/>
      </>}
      {page.notices?.length > 0 && <details className="op-dim fm-notices"><summary>部分备忘读取异常 · {page.notices.length}</summary>
        {page.notices.map((notice, index) => <div key={index}>{notice}</div>)}
      </details>}
      {page.rows.map(row => <Entry key={row.key} row={row} paths={paths} compact={compact} copies={row.copies} managed={row.managed}
        busy={busy} locked={locked(row)} onTag={selectTag} onEdit={() => start(row)}
        onLocate={onLocateMemo || isCurrent(row.owner.id) ? () => locate(row) : undefined}
        onPatch={item => writer.save(row.target, item)} onRemove={item => writer.remove(row.target, item)}/>)}
      {page.error ? <div className="op-empty" role="alert">{page.error}<button className="op-action" onClick={page.more}>重试</button></div>
        : page.loading ? <Pending resource={page}/>
        : page.hasMore ? <button className="fm-more op-action" onClick={page.more}>加载更多</button>
        : !page.rows.length && !editor && <div className="op-empty"><NotebookPen size={24}/>
          {query || tag || filter ? <>没有匹配的备忘<button className="op-action" onClick={reset}>清除筛选</button></> : '暂无可见对话的备忘'}
        </div>}
    </div>
  </div>
}

// The dock can remain mounted while a temporary session acquires a new sid.
// Never carry a draft, confirmation or response across owners.
export default function ForgeMemo(props) {
  const { session, sid = session.sid || session.id } = props
  if (session.source === 'hermes') return <Empty>Hermes 历史不支持会话备忘录</Empty>
  return <MemoPanel key={JSON.stringify([session.source, session.id, sid])} {...props} sid={sid}/>
}

function MemoPanel({ session, sid, archive, paths, legacy, saveLegacy, toast, readonly, visible = true,
  memoSources = allSources, onLocateMemo }) {
  const { id, cwd } = session
  const agy = !!archive || session.source === 'agy'
  const native = !agy && (!session.source || session.source === 'omp')
  const context = { id, sid, cwd }
  const panelId = useId()
  const [all, setAll] = useState(false)
  const [compact, setCompact] = useState(false)
  const sources = allSources.filter(source => memoSources.includes(source))
  const readCurrent = native && visible && (!all || sources.includes('omp'))
  const resource = useResource(JSON.stringify([id, sid, readCurrent]), () => readCurrent ? window.forge.call('memoRead', context) : null,
    event => readCurrent && event.type === 'memoChanged' && (event.sid === sid || event.id === id))
  const data = resource.data
  const copies = data?.copies || {}
  const controls = useFilters()
  const { query, filter, tag, selectTag, reset } = controls
  const [editor, edit] = useState(null)
  const writer = useMemoWriter(resource.refresh)
  const { busy, problem } = writer
  const scroll = useRef(null)
  const locked = readonly || session.held || !native
  const rows = useMemo(() => rowsFor(data, archive), [data, archive])
  const conflict = hasConflict(editor, data)
  const ready = !locked && !busy && !resource.loading && typeof data?.revision === 'string'
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = 0 }, [query, filter, tag])
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const matches = value => tokens.every(t => value.toLowerCase().includes(t))
  const showFiles = !tag && (!filter || filter === 'file')
  const showText = !tag && (!filter || filter === 'note')
  const shown = rows.filter(row => (!filter || row.type === filter || (filter === 'pinned' && row.item.pinned) ||
    (filter === 'done' && row.item.done) || (filter === 'open' && row.type === 'todo' && !row.item.done)) &&
    (!tag || row.tags.includes(tag)) && matches(row.search))
  const managed = new Set(list(archive?.memoFiles).map(f => fileKey(f.path)))
  const pinned = new Set(paths.pins.map(fileKey))
  for (const row of rows) for (const file of row.files) {
    pinned.add(fileKey(Object.hasOwn(copies, file) ? copies[file] : file))
    const source = row.item.copySources?.[file]
    if (typeof source === 'string') pinned.add(fileKey(source))
  }
  const other = files => showFiles ? list(files).filter(f => !f.alreadyPinned && !pinned.has(fileKey(f.path)) && matches(f.path)) : []
  // Only Antigravity archives have a dedicated conversation artifact directory.
  const unpinned = other(archive?.artifacts)
  const loose = other(archive?.memoFiles)
  const pins = showFiles ? paths.pins.filter(matches) : []
  const original = !rows.length && archive?.memo
  const plain = showText && original && matches(original)
  const local = showText && legacy != null && matches(legacy)
  const loading = native ? !data : agy && !archive
  const count = loading ? null : rows.length + (original ? 1 : 0) + list(archive?.memoFiles).filter(f => !f.alreadyPinned).length
  const empty = !loading && !shown.length && !plain && !local && !unpinned.length && !loose.length && !pins.length
  function switchTab(next) {
    if (!next) { reset(); resource.refresh() }
    setAll(next)
    requestAnimationFrame(() => document.getElementById(`${panelId}-${next ? 'all' : 'current'}`)?.focus())
  }
  function start(item) {
    if (!ready || editor) return
    setAll(false)
    writer.clear(); edit({ item, revision: data.revision })
    if (scroll.current) scroll.current.scrollTop = 0
  }
  const target = ready && !conflict ? { ...context, revision: data.revision } : null
  const remove = item => writer.remove(target, item)
  async function save(item, copy) {
    if (await writer.save(target, item, copy) && editor) { reset(); edit(null) }
  }
  const showList = (title, files) => files.length > 0 && <section className="fm-files"><h4>{title} · {files.length}</h4>
    {files.map(f => <Attachment key={f.path} file={f.path} name={f.name} paths={paths} size={f.size} copy={managed.has(fileKey(f.path))}>
      {!locked && <Icon icon={Pin} title="钉选到备忘录" disabled={!ready || !!editor} onClick={() => start({ type: 'file', paths: [f.path], pinned: true })}/>}
    </Attachment>)}</section>
  const header = { panelId, all, switchTab, count, compact, setCompact,
    title: session.title || '新对话', locked, onNew: () => start({}), disabled: !ready || !!editor, editing: !!editor || busy }
  const className = 'forge-memo' + (compact ? ' is-compact' : '')
  if (all) return <AllMemos key={sources.join(',')} {...{ className, header, paths, session, sid, visible, toast, sources, onLocateMemo }}/>
  return <div className={className}>
    <MemoHeader {...header} {...controls} refresh={native ? resource.refresh : null}
      refreshing={busy || resource.loading}/>
    {problem && !conflict && <div role="alert" className="op-danger op-inset">{problem}</div>}
    <div ref={scroll} className="op-scroll fm-body" role="tabpanel" id={panelId} aria-labelledby={`${panelId}-current`}>
      {archive && <ArchiveInfo archive={archive}/>}
      {loading && <Pending resource={resource}/>}
      {editor && !locked && <Editor initial={editor.item} copies={copies} busy={busy} conflict={conflict} disabled={!ready} toast={toast} onSave={save} onCancel={() => { edit(null); writer.clear() }}/>}
      {shown.map(row => <Entry key={JSON.stringify([row.item.id, row.index])} {...{ row, paths, copies, managed, locked, compact }} busy={!ready || !!editor}
        onEdit={start} onPatch={save} onRemove={remove} onTag={selectTag}/>)}
      {plain && <div className="fm-text">{original}</div>}
      {local && <section className="fm-legacy"><h4>旧版本机备忘 · 纯文本</h4>
        {locked ? <div className="fm-text">{legacy}</div> : <textarea aria-label="会话备忘录" rows={5} value={legacy} onChange={e => saveLegacy(e.target.value)}/>}
      </section>}
      {paths.invalidPins && <div className="op-danger">旧版固定文件列表无法解析，已保留原数据。</div>}
      {pins.length > 0 && <section className="fm-files"><h4>已固定文件 · {pins.length}</h4>
        {pins.map(file => <Attachment key={file} file={file} paths={paths}>
          {!locked && <Icon icon={PinOff} title="取消固定" onClick={() => paths.toggle(file)}/>}
        </Attachment>)}</section>}
      {showList('未关联的独立附件', loose)}
      {showList('本对话未钉选产物', unpinned)}
      {empty && !editor && <div className="op-empty"><NotebookPen size={24}/>
        {query || tag || filter ? <>没有匹配的备忘<button className="op-action" onClick={reset}>清除筛选</button></> : locked ? '此档案暂无备忘' : '点击「新建」记录笔记、待办、文件或链接。'}
      </div>}
    </div>
  </div>
}
