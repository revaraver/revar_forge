import {confirmAction} from './confirmAction.js'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, Check, ChevronDown, ChevronRight, FileClock, FileDiff, FilePlus2, FolderOpen, History, Images, LocateFixed, MessageSquareText, RefreshCw, RotateCcw, Search, ShieldCheck, ShieldAlert, Trash2, X } from 'lucide-react'
import { locateMessage } from './TimelineNavigation.jsx'
import ArtifactCenter from './ArtifactCenter.jsx'
import './Changes.css'

const api = window.forge
const time = stamp => new Date(stamp).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const clean = error => String(error.message || error).replace(/^Error invoking remote method '.*?': Error: /, '')
const short = (file, cwd) => file.toLowerCase().startsWith(cwd.toLowerCase().replace(/[\\/]$/, '') + (cwd.includes('\\') ? '\\' : '/')) ? file.slice(cwd.length).replace(/^[\\/]/, '') : file
const size = bytes => bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1048576).toFixed(1)} MiB`
const statuses = { A: '新增', M: '修改', D: '删除', '?': '未快照' }

function Scope({ context, data, toast, close }) {
  const [type, choose] = useState('conversation')
  const [drafts, update] = useState(() => ({ project: data.project, conversation: data.conversation }))
  const [saving, busy] = useState(false)
  const value = drafts[type]
  const put = fields => update(old => ({ ...old, [type]: { ...old[type], ...fields } }))
  async function pick(key, kind) {
    try {
      const file = await api.call('pick', { kind })
      if (file && !value[key].includes(file)) put({ [key]: [...value[key], file] })
    } catch (error) { toast(error) }
  }
  async function save() {
    if (type === 'project' && (value.days < data.project.days || value.capacity < data.project.capacity) &&
      !await confirmAction('确认保存','缩短保留时间或减少容量会清理超出限制的本地恢复点。确认保存？')) return
    busy(true)
    try {
      await api.call('saveChangeScope', { ...context, scope: type, value })
      toast('已保存，从下一次工具调用开始生效')
      close()
    } catch (error) { toast(error) } finally { busy(false) }
  }
  return <div className="ch-scroll ch-scope">
    <div className="ch-row"><ShieldCheck size={17}/><strong>文件保护</strong><span className="ch-grow"/><button className="icon" title="返回" onClick={close}><X/></button></div>
    <div className="ch-switch">{[['conversation', '本会话'], ['project', '整个项目']].map(([key, label]) => <button key={key} aria-pressed={type === key} onClick={() => choose(key)}>{label}</button>)}</div>
    <p className="ch-muted">{context.cwd}</p>
    {!data.hook && <p className="ch-danger"><ShieldAlert size={15}/> 当前会话未连接保护扩展。保存后请重新连接会话，并确认扩展已加载。</p>}
    <label className="ch-row"><input type="checkbox" checked={value.readOnly} onChange={e => put({ readOnly: e.target.checked })}/>只读研究模式</label>
    <p>项目和会话规则同时生效。任一层启用只读后，仅允许读取、检索等工具。保护路径始终优先。</p>
    {['allowed', 'protected'].map(key => <section key={key}>
      <div className="ch-row"><strong className="ch-grow">{key === 'allowed' ? '仅允许修改' : '禁止修改'}</strong>
        <button onClick={() => pick(key, 'folder')}><FolderOpen/>目录</button><button onClick={() => pick(key, 'file')}><FilePlus2/>文件</button></div>
      {value[key].map((file, i) => <div className="ch-row ch-rule" key={file}><span className="ch-grow">{file}</span><button title="移除路径" className="icon" onClick={() => put({ [key]: value[key].filter((_, j) => j !== i) })}><Trash2/></button></div>)}
      {!value[key].length && <p>{key === 'allowed' ? '未限定写入范围。添加路径后，仅可修改这些文件及目录中的内容。' : '未指定受保护的路径。'}</p>}
    </section>)}
    {type === 'project' && <section><strong>项目恢复点 · 已用 {size(data.used)}</strong>
      <div className="ch-row ch-numbers"><label>保留 <input type="number" min="1" max="365" value={value.days} onChange={e => put({ days: Number(e.target.value) })}/> 天</label>
        <label>最多 <input type="number" min="4" max="4096" value={value.capacity} onChange={e => put({ capacity: Number(e.target.value) })}/> MiB</label></div>
      <p>每份文件上限 1 MiB，每项目最多 3,000 条记录。超出限制后先清理旧记录。恢复点只存于本机。</p></section>}
    <p>规则适用于加载 revar_forge 扩展的 OMP 工具和手动恢复。启用任意限制会拦截终端命令、代码执行和无法确认写入目标的工具。独立终端、其他应用及已开始的任务不受约束。磁盘检查无法检测编辑器内未保存的内容。</p>
    <div className="ch-row"><button className="minor" onClick={close}>取消</button><button className="primary" disabled={saving} onClick={save}><Check/>保存{type === 'project' ? '项目' : '会话'}规则</button></div>
  </div>
}

function Diff({ context, row, selected, set, disabled, refresh, restoring }) {
  const [diff, show] = useState(null)
  useEffect(() => {
    let live = true
    const query = restoring ? api.call('restoreDiff', { ...context, file: { id: row.id, hunks: selected } }) : api.call('changeDiff', { ...context, revision: row.id })
    query.then(value => { if (live) show(value) }, error => { if (live) show({ error: clean(error) }) })
    return () => { live = false }
  }, [context, row.id, refresh, restoring, restoring ? selected : null])
  if (!diff) return <p>正在比较文件…</p>
  if (diff.error) return <p className="ch-danger">{diff.error}</p>
  function toggle(i, checked) {
    const all = diff.hunks.map((_, j) => j)
    const next = new Set(selected === null ? all : selected || [])
    if (checked) next.add(i); else next.delete(i)
    set(!next.size ? undefined : next.size === all.length ? null : [...next].sort((a, b) => a - b))
  }
  return <div className="ch-diff">
    <div className="ch-row ch-muted"><span>{size(diff.before)} → {size(diff.after)}</span><span className="ch-grow"/>
      <span className="ch-add">+{diff.hunks.reduce((n, h) => n + h.added, 0)}</span><span className="ch-danger">−{diff.hunks.reduce((n, h) => n + h.removed, 0)}</span></div>
    {diff.changed && <p className="ch-warn">文件此后有改动。恢复时将保留互不重叠的改动，遇到冲突会停止。</p>}
    {(diff.problem || diff.reason) && <p>{diff.problem || diff.reason}</p>}
    {diff.hunks.map((h, i) => <div className="ch-hunk" key={i}>
      <label className="ch-row">{!restoring && row.status === 'M' && <input type="checkbox" disabled={disabled} checked={selected === null || !!selected?.includes(i)} onChange={e => toggle(i, e.target.checked)}/>}
        <span>第 {h.next + 1} 行</span><span className="ch-grow"/><span className="ch-add">+{h.added}</span><span className="ch-danger">−{h.removed}</span></label>
      <pre>{h.lead}{h.minus && <del>{h.minus}</del>}{h.plus && <ins>{h.plus}</ins>}{h.tail}</pre>
    </div>)}
    {diff.truncated && <p>仅显示部分差异。恢复按完整差异块执行。</p>}
  </div>
}

function HistoryList({ context, data, tab, jump, toast, refresh, reload, readonly }) {
  const [query, search] = useState(''), [since, from] = useState(tab.since), [selected, choose] = useState({})
  const [expanded, expand] = useState({}), [count, more] = useState(50), [review, show] = useState(), [working, busy] = useState(false), [error, fail] = useState('')
  const action = useRef(0)
  const rows = useMemo(() => data.rows.filter(row => (!since || (Number(row.timestamp) || Date.parse(row.timestamp) || row.time) >= (Number(since) || Date.parse(since))) &&
    (!query.trim() || `${row.path} ${row.title}`.toLowerCase().includes(query.trim().toLowerCase()))), [data.rows, query, since])
  const groups = useMemo(() => {
    const all = new Map()
    for (const row of rows) {
      if (!all.has(row.turn)) all.set(row.turn, [])
      all.get(row.turn).push(row)
    }
    return [...all.values()]
  }, [rows])
  const files = rows.filter(row => selected[row.id] !== undefined).map(row => ({ id: row.id, hunks: selected[row.id] }))
  const disabled = readonly || !data.connected || data.project.readOnly || data.conversation.readOnly || working
  function set(ids, value) {
    const next = { ...selected }
    for (const id of ids) {
      if (value === undefined) delete next[id]
      else next[id] = value
    }
    choose(next); fail('')
  }
  function reset() { choose({}); show(null); fail(''); more(50) }
  async function perform(confirm) {
    const request = ++action.current
    busy(true); fail('')
    try {
      if (confirm) {
        const result = await api.call('restoreChanges', { ...context, files: review.chosen, token: review.token })
        toast(`已恢复 ${result.restored.length} 个文件，并记录了恢复前的版本`)
        reset(); reload()
      } else {
        const plan = await api.call('previewChanges', { ...context, files })
        if (request === action.current) show({ ...plan, chosen: files })
      }
    } catch (err) { fail(clean(err)); show(null) } finally { busy(false) }
  }
  if (review) return <>
    <div className="ch-scroll ch-review"><h3>确认恢复 {review.files.length} 个文件</h3>
      <p>请先保存编辑器中的内容。确认时会再次检查磁盘版本，遇到冲突会停止。已恢复的文件会生成新恢复点。</p>
      {review.files.map(file => <section key={file.id}><div className="ch-row"><strong className={file.action === '移除新文件' ? 'ch-danger' : ''}>{file.action}</strong><span className="ch-grow"/>{size(file.before)} → {size(file.after)}</div>
        <p>{file.path}</p>{file.merged && <p className="ch-add">会保留后续改动</p>}
        <Diff context={context} row={file} selected={selected[file.id]} disabled restoring refresh={refresh}/></section>)}
    </div>
    <div className="ch-actions"><button className="minor" disabled={working} onClick={() => show(null)}>返回调整</button><button autoFocus className="primary" disabled={disabled || data.busy} onClick={() => perform(true)}><RotateCcw/>确认恢复</button></div>
  </>
  return <>
    <div className="ch-filter"><Search size={15}/><input aria-label="搜索变更" placeholder="查找文件或消息" value={query} onChange={e => { search(e.target.value); reset() }}/>
      {query && <button className="icon" title="清除搜索" onClick={() => { search(''); reset() }}><X/></button>}</div>
    {since && <button className="ch-since" onClick={() => { from(null); reset() }}>仅显示所选消息之后的变更 <X/></button>}
    <div className="ch-scroll ch-log">
      {!data.hook && !readonly && <p className="ch-warn">{data.bridgeError || '保护扩展尚未连接，无法保证捕获工具写入前的版本。'}</p>}
      {(readonly || data.project.readOnly || data.conversation.readOnly) && <p className="ch-warn">只读模式 · 可查看文件差异</p>}
      {groups.slice(0, count).map(group => {
        const first = group[0], ids = group.filter(row => !row.note).map(row => row.id)
        const all = ids.length > 0 && ids.every(id => selected[id] === null)
        return <section className="ch-turn" key={first.turn}>
          <div className="ch-row ch-heading"><History size={15}/><strong className="ch-grow ch-cut" title={first.title}>{first.title}</strong>
            {first.timestamp && <button title="定位到消息" className="icon" onClick={() => jump(first)}><MessageSquareText/></button>}</div>
          <div className="ch-row ch-byline"><span>{time(first.time)} · {group.length} 项</span><span className="ch-grow"/>
            {!!ids.length && !disabled && <button onClick={() => set(ids, all ? undefined : null)}>{all ? '取消本轮' : '选择本轮'}</button>}</div>
          {group.map(row => <div className="ch-file" key={row.id}>
            <div className="ch-row">
              <input type="checkbox" aria-label={`选择 ${row.path}`} ref={node => { if (node) node.indeterminate = Array.isArray(selected[row.id]) }} disabled={disabled || !!row.note} checked={selected[row.id] !== undefined} onChange={e => set([row.id], e.target.checked ? null : undefined)}/>
              <button className="ch-grow ch-path" title={`${row.path} · ${row.tool}`} aria-expanded={!!expanded[row.id]} onClick={() => expand({ ...expanded, [row.id]: !expanded[row.id] })}>
                {expanded[row.id] ? <ChevronDown/> : <ChevronRight/>}<span className={`ch-status ch-${row.status}`}>{statuses[row.status]}</span><span className="ch-cut">{short(row.path, context.cwd)}</span></button>
              <button className="icon" title="查看此文件的变更历史" onClick={() => { search(row.path); reset() }}><FileClock/></button>
              <button className="icon" title="在文件夹中定位" onClick={() => api.call('path', { action: 'reveal', path: row.path }).catch(toast)}><LocateFixed/></button>
            </div>
            {expanded[row.id] && (row.note ? <p>{row.note}</p> : <Diff {...{ context, row, refresh, disabled }} selected={selected[row.id]} set={next => set([row.id], next)}/>)}
          </div>)}
        </section>
      })}
      {count < groups.length && <button className="minor" onClick={() => more(count + 50)}>显示更早的变更</button>}
      {!groups.length && <div className="ch-empty"><FileDiff size={28}/><strong>{query || since ? '没有匹配的变更' : '尚无文件变更'}</strong><p>此处按消息保留 OMP 的 write、edit 和 apply_patch 修改。独立终端、脚本和外部程序的写入不会自动归入本轮。</p></div>}
    </div>
    {error && <p className="ch-error" role="alert">{error}</p>}
    <div className="ch-actions">{files.length ? <button onClick={reset} disabled={working}>清空选择</button> : <span className="ch-muted">{groups.length} 轮 · {rows.length} 项</span>}
      <button className="primary" disabled={disabled || !files.length || data.busy} onClick={() => perform(false)}><RotateCcw/>{data.busy ? '任务进行中' : `预览恢复${files.length ? ` (${files.length})` : ''}`}</button></div>
  </>
}

export default function Changes({ session, sid, tab, toast, openTab, visible = true, readonly }) {
  const context = useMemo(() => ({ id: session.id, sid: sid || session.sid || session.id, cwd: session.cwd }), [session.id, session.sid, session.cwd, sid])
  const artifacts = tab.kind === 'artifacts'
  const [data, receive] = useState(), [rules, configure] = useState(false), [refresh, bump] = useState(0), [problem, fail] = useState('')
  const reload = () => bump(n => n + 1)
  const locked = readonly || session.held || session.source === 'agy'
  useEffect(() => {
    if (!visible || !context.cwd) return
    let timer
    const off = api.on(event => {
      if (event.type !== 'changes' && !(event.type === 'worker' && event.id === context.id)) return
      if (event.error && event.type === 'changes' && event.id === context.id) toast(event.error)
      if (!timer) timer = setTimeout(() => { timer = null; reload() }, 220)
    })
    return () => { off(); clearTimeout(timer) }
  }, [context, visible, toast])
  useEffect(() => {
    if (!visible || !context.cwd || artifacts) return
    let live = true
    api.call('changes', context).then(value => { if (live) { receive(value); fail('') } }, error => { if (live) fail(clean(error)) })
    return () => { live = false }
  }, [context, visible, refresh, artifacts])
  function jump(row) {
    const other = row.sid && row.sid !== context.sid
    const target = other ? { id: row.sid, sid: row.sid } : context
    if (other) openTab({ kind: 'chat', sessionId: row.sid, title: '来源会话' })
    locateMessage({ id: target.id, sid: target.sid, timestamp: row.timestamp })
  }
  if (!context.cwd || session.source === 'agy') return <div className="ch-empty">请在 OMP 本地项目中查看变更和产物。Antigravity 附件可在会话备忘录中查看。</div>
  return <section className="forge-changes">
    <div className="ch-row ch-toolbar">
      <strong className="ch-grow">{artifacts ? '会话产物' : '文件变更'}</strong>
      {!artifacts && data && !locked && <button className={rules ? 'ch-active' : ''} onClick={() => configure(!rules)} title="保护规则与恢复点容量">{data.hook ? <ShieldCheck/> : <ShieldAlert/>}保护</button>}
      <button title={artifacts ? '文件变更' : '产物中心'} onClick={() => openTab({ kind: artifacts ? 'changes' : 'artifacts' })}>{artifacts ? <FileDiff/> : <Images/>}<ArrowUpRight/></button>
      <button className="icon" title="刷新" onClick={reload}><RefreshCw/></button>
    </div>
    {artifacts ? <ArtifactCenter {...{ context, refresh, jump, toast, visible, time, size }}/>
      : problem ? <p className="ch-error">{problem}</p> : !data ? <div className="ch-empty">正在加载变更…</div>
      : rules && !locked ? <Scope {...{ context, data, toast }} close={() => { configure(false); reload() }}/>
      : <HistoryList {...{ context, data, tab, jump, toast, refresh, reload }} readonly={locked}/>}
  </section>
}
