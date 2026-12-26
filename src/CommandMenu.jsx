import React, { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, File, Folder, History, LoaderCircle, MessageSquareText, Pin, PinOff, RotateCw, Search, Terminal, X } from 'lucide-react'
import { catalogFor, fuzzy, parseCommand, rankCommands } from './commandCatalog.js'
import { fileMention } from './attachmentPaths.mjs'
import './commands.css'

function preference(key) {
  try { return JSON.parse(localStorage.getItem(`forge.commands.${key}`)) || [] }
  catch { return [] }
}
function storePreference(key, names) {
  try { localStorage.setItem(`forge.commands.${key}`, JSON.stringify(names)) }
  catch (error) { if (error.name !== 'QuotaExceededError') throw error }
}
export function rememberCommand(name) {
  storePreference('recent', [name, ...preference('recent').filter(n => n !== name)].slice(0, 12))
}
const localCatalog = catalogFor(['model','effort','context'].map(name=>({name,source:'rpc'})))

export function useCommands(id, rpc, offline, ensure) {
  const [commands, setCommands] = useState(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [connecting, setConnecting] = useState(false)
  useEffect(() => {
    if (offline) return
    let live = true, notified = false
    const off = window.forge.on(({ type, id: target, frame }) => {
      if (type !== 'rpc' || target !== id || frame.type !== 'available_commands_update') return
      notified = true
      setCommands(frame.commands)
      setError('')
    })
    rpc('get_available_commands').then(result => {
      if (!live || notified) return
      const list = result?.commands ?? result
      if (!Array.isArray(list)) return setError('无法读取会话命令，请重试')
      setCommands(list)
      setError('')
    }, err => { if (live && !notified) setError(err.message) })
    return () => { live = false; off() }
  }, [id, rpc, retry, offline])
  const catalog = useMemo(() => commands ? catalogFor(commands) : localCatalog, [commands])
  const ready = !offline && !!commands
  const loading = !ready && !error && (connecting || !offline)
  async function reload() {
    if (loading) return
    setError('')
    if (!offline) return setRetry(n => n + 1)
    // Activation switches the composer to the live RPC above. Let that effect
    // own the one catalog request and any newer updates from the worker.
    setConnecting(true)
    try { await ensure() }
    catch (err) { setError(err.message) }
    finally { setConnecting(false) }
  }
  return { catalog, ready, error, loading, reload }
}

// An @ token is only a search request. No reference is added on blur or submit.
export function mentionAt(text, caret) {
  if (caret == null || caret < 1 || (caret < text.length && !/\s/.test(text[caret]))) return null
  const start = text.lastIndexOf('@', caret - 1)
  if (start < 0 || caret - start > 512 || (start && !/[\s(（，。:：]/.test(text[start - 1]))) return null
  const raw = text.slice(start + 1, caret)
  const quoted = raw.startsWith('"')
  const query = quoted ? raw.slice(1) : raw
  if ((quoted ? /["\r\n]/ : /[\s"]/).test(query)) return null
  const sessions = /^(?:session:|会话[:：])/i.test(query)
  return { start, end: caret, sessions, query: sessions ? query.replace(/^[^:：]+[:：](?:\/\/)?/, '') : query }
}
function useReferences(mention, cwd, sid) {
  const sessions = mention?.sessions
  const query = mention?.query.replaceAll('\\', '/') || ''
  const dir = sessions ? '' : query.slice(0, query.lastIndexOf('/') + 1)
  const needle = query.slice(dir.length).toLowerCase()
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const enabled = !!mention
  useEffect(() => {
    if (!enabled) return
    let live = true
    setResult(null)
    setError('')
    if (/^\/|:|(?:^|\/)\.\.(?:\/|$)/.test(dir)) {
      setError('仅浏览当前项目。添加项目外文件请使用附件按钮。')
      return
    }
    const timer = setTimeout(() => {
      const task = sessions ? window.forge.call('history') : window.forge.call('paths', { cwd, path: dir || '.' })
      task.then(rows => {
        if (!live) return
        const items = sessions ? rows.filter(r => r.id !== sid && r.source !== 'agy').map(row => ({
          name: row.title || '未命名会话', detail: row.cwd, value: `session://${row.id}`, id: row.id, session: true
        })) : rows.map(row => ({ name: row.name, dir: row.dir, value: row.dir ? dir + row.name + '/' : row.path }))
        setResult({ sessions, dir, items })
      }, err => { if (live) setError(err.message) })
    }, 90)
    return () => { live = false; clearTimeout(timer) }
  }, [enabled, cwd, sid, sessions, dir])
  const items = useMemo(() => {
    if (!enabled || result?.dir !== dir || result?.sessions !== sessions) return []
    if (!needle) return result.items.slice(0, 100)
    return result.items.map(item => ({ item, score: Math.min(fuzzy(item.name, needle), item.session ? 5 + fuzzy(`${item.id} ${item.detail}`, needle) : Infinity) }))
      .filter(row => Number.isFinite(row.score)).sort((a, b) => a.score - b.score).slice(0, 100).map(row => row.item)
  }, [result, enabled, dir, sessions, needle])
  return { items, dir, error, loading: enabled && !result && !error }
}
export function SideQuestions({ id, rpc, toast, close }) {
  const [records, setRecords] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    const off = window.forge.on(({ type, id: target, frame }) => {
      if (type !== 'rpc' || target !== id) return
      if (frame.type === 'btw_record') {
        setRecords(prev => [frame.record, ...(prev || []).filter(r => r.id !== frame.record.id)])
      }
      if (frame.type === 'btw_delta') {
        setRecords(prev => prev?.map(r => {
          if (r.id !== frame.recordId) return r
          if (!r.followUps?.length) return { ...r, answer: r.answer + frame.delta }
          const last = r.followUps.at(-1)
          return { ...r, followUps: [...r.followUps.slice(0, -1), { ...last, answer: last.answer + frame.delta }] }
        }))
      }
    })
    rpc('get_btw_history').then(data => {
      if (live) setRecords(prev => prev ? [...prev, ...data.records.filter(r => !prev.some(item => item.id === r.id))] : data.records)
    }, err => { if (live) setError(err.message) })
    return () => { live = false; off() }
  }, [id, rpc])
  return <div className="oc-aside">
    <header><MessageSquareText/><strong>侧问</strong><small>不加入主对话</small><button className="icon" title="收起侧问" onClick={close}><X/></button></header>
    <div className="oc-aside-content">
      {error && <div className="oc-error">{error}</div>}
      {!error && !records?.length && <small>{records ? '暂无侧问记录' : '正在读取…'}</small>}
      {records?.map((record, i) => <details key={record.id} open={i === 0}>
        <summary>{record.title || record.question}</summary>
        {[record, ...(record.followUps || [])].map((turn, j) => <React.Fragment key={j}>
          {j > 0 && <strong>{turn.question}</strong>}<p>{turn.answer}</p>
          {turn.status === 'error' && <div className="oc-error">{turn.error}</div>}
          {turn.status === 'cancelled' && <small>已停止</small>}
          {turn.status === 'running' && <button onClick={() => rpc('btw_cancel', { recordId: record.id }).catch(err => toast(err.message))}><LoaderCircle className="oc-spin"/>停止回答</button>}
        </React.Fragment>)}
      </details>)}
    </div>
  </div>
}

const hintFor = command => command?.input?.hint?.replace(/^arguments$/, '参数')
function usePosition(container) {
  useLayoutEffect(() => {
    const menu = container.current, compose = menu.parentElement, chat = compose.closest('.oc-chat')
    function position() {
      const bounds = chat.getBoundingClientRect(), anchor = compose.getBoundingClientRect()
      const above = anchor.top - bounds.top, below = bounds.bottom - anchor.bottom
      const down = below > above
      menu.dataset.side = down ? 'bottom' : 'top'
      menu.style.maxHeight = `${Math.max(122, Math.min(380, (down ? below : above) - 16))}px`
    }
    const observer = new ResizeObserver(position)
    observer.observe(chat)
    observer.observe(compose)
    position()
    return () => observer.disconnect()
  }, [container])
}

export const CommandMenu = forwardRef(function CommandMenu({ id, commands, value, palette, mention, cwd, sid, replace, submit, close, setActive }, ref) {
  const { catalog } = commands
  const parsed = useMemo(() => mention ? null : parseCommand(value, catalog), [value, catalog, mention])
  const references = useReferences(mention, cwd, sid)
  const [pinned, setPinned] = useState(() => preference('pinned'))
  const [recent] = useState(() => preference('recent'))
  const [index, setIndex] = useState(-1)
  const container = useRef(null)
  const list = useRef(null)
  usePosition(container)
  const parent = parsed?.argumentsStarted && parsed.command
  const search = parent ? parsed.args : parsed?.query
  const items = useMemo(() => {
    if (mention) return references.items
    if (!parsed) return []
    if (!parent) return rankCommands(catalog.list, search, pinned, recent)
    if (!parent.subcommands?.length || /\s/.test(search)) return []
    const query = search.toLowerCase()
    return parent.subcommands.map(item => ({ item, score: Math.min(fuzzy(item.name, query), 8 + fuzzy(item.description, query)) }))
      .filter(row => Number.isFinite(row.score)).sort((a, b) => a.score - b.score).map(row => row.item)
  }, [mention, references.items, parsed, parent, catalog, search, pinned, recent])
  const selected = index >= 0 && index < items.length ? index : (!mention && !parent && items.length ? 0 : -1)
  const item = items[selected]
  const loading = mention ? references.loading : commands.loading
  const error = mention ? references.error : commands.error
  const subcommand = parent && parent.subcommands?.find(s => s.name === search.split(/\s/, 1)[0])
  const hint = subcommand ? subcommand.usage : hintFor(parent)
  const unresolved = !commands.ready && parsed?.query && !parsed.command && !parsed.terminalOnly
  // A fuzzy match is only a suggestion. Enter submits a typed command verbatim
  // unless the user explicitly moved the selection or opened the search palette.
  const complete = !!item && (index >= 0 || ((!parsed?.query || palette) && !unresolved && !parent && !parsed?.command && !parsed?.argumentsStarted && !parsed?.terminalOnly))
  const isTerminal = parent?.source === 'mode'
  useLayoutEffect(() => { setIndex(-1) }, [value, mention?.start, mention?.end, pinned])
  useLayoutEffect(() => {
    setActive(item ? `${id}-${selected}` : undefined)
    const node = list.current?.children[selected]
    if (node) node.scrollIntoView({ block: 'nearest' })
  }, [selected, item, id, setActive])
  function togglePin(name) {
    const next = pinned.includes(name) ? pinned.filter(n => n !== name) : [name, ...pinned]
    setPinned(next)
    storePreference('pinned', next)
  }
  function choose(row) {
    if (mention) {
      if (row.dir) replace(`@${/\s/.test(row.value) ? '"' : ''}${row.value}`)
      // OMP only expands @ after whitespace or an ASCII opening delimiter.
      else {
        const space = !row.session && mention.start && !/[\s([{<"'`]/.test(value[mention.start - 1]) ? ' ' : ''
        replace(space + (row.session ? row.value : fileMention(row.value)) + ' ', true)
      }
      return
    }
    const name = parent ? `/${parent.name} ${row.name}` : `/${row.name}`
    const needsSpace = parent ? row.usage : row.input?.hint || row.subcommands?.length
    replace(name + (needsSpace ? ' ' : ''))
  }
  function keyDown(e) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return false
    if (e.key === 'Escape') { close(); return true }
    if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return false
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!items.length) return false
      setIndex(e.key === 'ArrowDown' ? (selected + 1) % items.length : (selected <= 0 ? items.length : selected) - 1)
      return true
    }
    if (e.key === 'Tab' && items.length) { choose(item || items[0]); return true }
    if (e.key !== 'Enter') return false
    if (e.repeat) return true
    if (mention) {
      if (!item) return false
      choose(item)
    } else if (complete) choose(item)
    else if (parsed?.command || unresolved || !palette) submit(value)
    return true
  }
  useImperativeHandle(ref, () => ({ keyDown }))
  let empty = '当前会话没有匹配的命令，输入内容不会自动发送。'
  if (mention) empty = '没有匹配的引用'
  else if (unresolved) empty = '按 Enter 加载会话命令，匹配后执行。'
  else if (isTerminal) empty = '直接切换模式。如需原生终端，revar_forge 会先请求确认。'
  else if (parent) empty = subcommand?.description || parent.description
  else if (parsed?.terminalOnly) empty = `/${parsed.query} 仅适用于 OMP 交互终端。请从工作区打开「OMP 命令行」。`
  return <div ref={container} className="oc-suggest" onMouseDown={e => { if (e.target.tagName !== 'INPUT') e.preventDefault() }}>
    <header>
      {palette ? <><Search/><input autoFocus value={value} aria-label="搜索命令" autoComplete="off" onChange={e => replace('/' + e.target.value.replace(/^[/\\]+/, ''))} onKeyDown={e => {
        if (keyDown(e)) { e.preventDefault(); e.stopPropagation() }
      }}/></> : mention ? <>
        {references.dir && <button className="icon" title="上一级" onClick={() => {
          const up = references.dir.replace(/[^/]+\/$/, '')
          replace(`@${/\s/.test(up) ? '"' : ''}${up}`)
        }}><ArrowLeft/></button>}
        <button aria-pressed={!mention.sessions} onClick={() => replace('@')}><File/>项目文件</button>
        <button aria-pressed={mention.sessions} onClick={() => replace('@session:')}><MessageSquareText/>历史会话</button>
        <small>{references.dir}</small>
      </> : parent ? <><strong>/{parent.name}{subcommand && ` ${subcommand.name}`}</strong><small>{hint || (isTerminal ? '原生终端' : '')}</small></> : <><Terminal/><strong>命令</strong>{commands.ready && <small>{items.length}</small>}</>}
      {loading && <><LoaderCircle className="oc-spin"/>{!mention && <small role="status">正在加载会话命令…</small>}</>}
      {!mention && !commands.ready && !loading && !error && <button type="button" onClick={commands.reload}>加载全部命令</button>}
      <button className="icon oc-suggest-close" onClick={close} title="关闭 · Esc"><X/></button>
    </header>
    {error && <div className="oc-suggest-error"><span>{error}</span>{!mention && <button onClick={commands.reload}><RotateCw/>重试</button>}</div>}
    {parsed?.terminalOnly && items.length > 0 && <div className="oc-suggest-empty">{empty}</div>}
    <div id={id} role="listbox" aria-label={mention ? '插入引用' : '命令建议'} ref={list} className="oc-suggest-list">
      {items.map((row, i) => {
        const command = !mention && !parent
        const pin = command && pinned.includes(row.name)
        const Icon = row.session ? MessageSquareText : row.dir ? Folder : File
        return <div key={row.value || row.name} id={`${id}-${i}`} role="option" aria-selected={i === selected}>
          <button tabIndex={-1} className="oc-suggest-item" title={row.value || row.description} onClick={() => choose(row)}>
            {mention ? <><Icon/><span>{row.name}</span><small>{row.detail}</small>{row.dir && <ChevronRight/>}</> : <>
              <span>{command ? '/' : ''}{row.name}</span>
              {row.aliases?.length > 0 && <small className="oc-alias">/{row.aliases.join(' · /')}</small>}
              <small className="oc-command-desc">{row.description}</small>
              {command && recent.includes(row.name) && !pin && <History/>}
              <small className={row.source === 'mode' ? 'oc-terminal-label' : ''}>{command ? row.label : row.usage}</small>
            </>}
          </button>
          {command && <button tabIndex={-1} className="icon oc-command-pin" aria-pressed={pin} onClick={() => togglePin(row.name)} title={pin ? '取消固定' : '固定命令'}>{pin ? <PinOff/> : <Pin/>}</button>}
        </div>
      })}
      {!items.length && !error && !loading && <div className="oc-suggest-empty">{empty}</div>}
    </div>
    <footer>{mention ? 'Tab 或点选插入 · ↑ ↓ 选择' : <><span>{(parent || item)?.source === 'mode' ? '若需转至 OMP 原生终端，会先请求确认' : hintFor(item) || hint || '↑ ↓ 选择'}</span><span>{complete ? 'Tab 补全 · Enter 选择' : parsed?.command || unresolved ? 'Enter 执行' : 'Esc 关闭'}</span></>}</footer>
  </div>
})
