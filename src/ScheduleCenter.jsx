import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, ChevronDown, Clock3, History, Inbox, Pause, Pencil, Play, Plus, RefreshCw, Repeat, Search, Trash2, X } from 'lucide-react'
import { MotionCovered, useElapsedClock } from './chatPaint.js'
import { confirmAction } from './confirmAction.js'
import { useResource } from './PanelTools.jsx'
import './scheduleCenter.css'

const dateTime = new Intl.DateTimeFormat('zh-CN', { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false })
const units = { day:[86400,'天'], hour:[3600,'小时'], minute:[60,'分钟'], second:[1,'秒'] }
const unitOf = seconds => seconds ? Object.keys(units).find(key => seconds % units[key][0] === 0) : 'once'
const historyLabels = { delivered:'已投递', cancelled:'已取消', error:'投递失败' }
const messageOf = error => String(error.message || error).replace(/^Error invoking remote method '.*?': Error: /, '')
const matches = (query, ...values) => !query || values.some(value => value?.toLowerCase().includes(query))
const titleOf = session => session?.title?.trim() || session?.preview?.trim() || (session ? '新对话' : '未找到对话')
const ownerLabel = (session, topic) => [titleOf(session), topic?.label, session?.projectPath?.join(' / ')].filter(Boolean).join(' · ')

function localInput(time) {
  const date = new Date(time)
  return new Date(time - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19)
}

function period(seconds) {
  if (!seconds) return '单次'
  const [scale, label] = units[unitOf(seconds)]
  return `每 ${seconds / scale} ${label}`
}

function remaining(ms) {
  const seconds = Math.ceil(ms / 1000)
  const days = Math.floor(seconds / 86400)
  const clock = [Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60]
  return `剩余 ${days ? `${days} 天 ` : ''}${clock.map(n => String(n).padStart(2, '0')).join(':')}`
}

function Status({ task, paused, busy }) {
  const { status, sending, error, runNow, due } = task
  const waiting = !status && !sending && !error && !task.paused && !paused
  const now = useElapsedClock(waiting && !runNow)
  let label = historyLabels[status], tone = status === 'error' ? 'error' : status === 'delivered' ? 'good' : 'muted'
  if (!status) {
    if (sending) { label = '投递中'; tone = 'good' }
    else if (error) { label = '异常暂停'; tone = 'error' }
    else if (task.paused || paused) label = `${runNow ? '提前执行 · ' : ''}${task.paused ? '已暂停' : '全局暂停'}`
    else if (runNow || due <= now) {
      label = `${runNow ? '提前执行 · ' : ''}${busy ? '对话忙，等待空闲' : '等待投递'}`
      tone = 'waiting'
    } else { label = remaining(due - now); tone = 'active' }
  }
  return <span className="sc-status" data-tone={tone}>{label}
    {waiting && <i className="sc-wake-dot" role="img" title="等待唤醒" aria-label="等待唤醒"/>}
  </span>
}

function Action({ action, label, icon:Icon, iconOnly, ...props }) {
  return <button type="button" data-action={action} title={label} aria-label={label} {...props}>
    {Icon && <Icon aria-hidden="true"/>}{!iconOnly && label}
  </button>
}

function ScheduleRow({ task, session, topic, busy, paused, locked, jump, edit, change }) {
  const [open, setOpen] = useState(false)
  const { id, sid, due, message, everySeconds, status, sending, revision } = task
  const owner = ownerLabel(session, topic)
  const disabled = locked || sending
  function act(action) {
    const detail = `${owner}\n${dateTime.format(due)} · ${period(everySeconds)}\n${message.slice(0, 240)}${message.length > 240 ? '…' : ''}`
    const confirmation = action === 'cancel' ? ['取消任务', everySeconds ? '取消本次和后续所有重复任务？' : '取消这条定时任务？', detail] :
      action === 'run' ? ['立即执行', '现在唤醒对话执行本期任务？', `对话忙时会等待空闲。${everySeconds ? '后续周期仍按原计划执行。' : ''}\n\n${detail}`] : null
    change({ action, id, revision }, confirmation)
  }
  return <article className="sc-row" data-id={id} data-sid={sid} data-status={status}>
    <div className="sc-line sc-meta">
      <time title={status ? '记录时间' : '计划时间'}>{dateTime.format(status ? task.time : due)}</time>
      {!status && <span className="sc-line">{everySeconds ? <Repeat/> : <Clock3/>}{period(everySeconds)}</span>}
      <Status {...{task, paused, busy}}/>
    </div>
    <div className="sc-message" data-open={open}>{message}</div>
    {task.error && <div className="sc-error" data-open={open}>{task.error}</div>}
    {open && <dl className="sc-detail">
      <dt>所属对话</dt><dd>{owner}</dd>
      {session?.cwd && <><dt>工作目录</dt><dd>{session.cwd}</dd></>}
      <dt>对话 ID</dt><dd>{sid}</dd><dt>任务 ID</dt><dd>{id}</dd>
      <dt>计划时间</dt><dd>{dateTime.format(due)}{!status && ` · ${period(everySeconds)}`}</dd>
      {status ? <><dt>记录时间</dt><dd>{dateTime.format(task.time)} · {historyLabels[status]}</dd></> :
        <><dt>投递方式</dt><dd>{task.runNow && '已请求提前执行本期。'}{busy && '对话正在忙。'}到时对话忙则顺延，错过多期只补一次。</dd></>}
    </dl>}
    <div className="sc-line sc-foot">
      <button className="sc-owner" data-action="jump" title={session ? `跳转对话\n${owner}\n${sid}` : sid} aria-label="跳转对话"
        disabled={!session} onClick={() => jump(session)}><ArrowUpRight/><span>{session ? owner : `未找到对话 · ${sid}`}</span></button>
      <div className="sc-line sc-actions">
        <Action action="details" label={open ? '收起' : '详情'} icon={ChevronDown} aria-expanded={open} onClick={() => setOpen(!open)}/>
        {!status && <>
          <Action action="edit" label="编辑" icon={Pencil} disabled={disabled} onClick={() => edit(task)}/>
          <Action action={task.paused ? 'resume' : 'pause'} label={task.paused ? '恢复' : '暂停'} icon={task.paused ? Play : Pause}
            disabled={disabled} onClick={() => act(task.paused ? 'resume' : 'pause')}/>
          <Action action="run" label="立即执行" icon={Play} disabled={disabled || paused || task.paused || !!task.error || task.runNow} onClick={() => act('run')}/>
          <Action action="cancel" label="取消任务" icon={Trash2} iconOnly disabled={disabled} onClick={() => act('cancel')}/>
        </>}
      </div>
    </div>
  </article>
}

function ConversationPicker({ bySid, workers, active, topicIndex }) {
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState(null)
  const links = useResource('fuseLinks', () => window.forge.call('fuseLinks'), event => event.type === 'fuse')
  const options = useMemo(() => {
    if (!links.data) return []
    const managed = new Set(links.data.map(link => link.sid))
    for (const w of workers) if (w.fuseRootSid) managed.add(w.sid || w.id)
    const available = []
    for (const [sid, session] of bySid) {
      if (session.held || session.forkTrigger === 'task' || managed.has(sid) || managed.has(session.id) || !session.file && !session.sid) continue
      const name = ownerLabel(session, topicIndex?.get(sid))
      const item = { sid, name, cwd:session.cwd, current:session.id === active }
      if (item.current) available.unshift(item)
      else available.push(item)
    }
    return available
  }, [bySid, workers, links.data, active, topicIndex])
  const needle = query.trim().toLowerCase()
  const rows = needle ? options.filter(row => matches(needle, row.name, row.sid, row.cwd)) : options
  const selected = rows.find(row => picked === null ? row.current : row.sid === picked) || (needle ? rows[0] : null)
  return <div className="sc-field">
    <label htmlFor="sc-conversation">所属对话</label>
    <div className="sc-picker">
      <input type="search" aria-label="搜索对话" placeholder="搜索对话、岗位、目录或 ID" value={query} onChange={e => setQuery(e.target.value)}/>
      <select id="sc-conversation" name="sid" required value={selected?.sid || ''} onChange={e => setPicked(e.target.value)}>
        {!selected && <option value="">{links.loading ? '正在读取…' : rows.length ? '请选择对话' : needle ? '没有匹配的对话' : '没有可用的已保存对话'}</option>}
        {rows.map(row => <option value={row.sid} key={row.sid}>{row.current ? '当前 · ' : ''}{row.name} · {row.sid.slice(0, 8)}</option>)}
      </select>
    </div>
    {links.error ? <div className="sc-error" role="alert">{links.error} <button type="button" onClick={links.refresh}>重试</button></div> :
      <small>{selected ? [selected.name, selected.cwd, selected.sid].filter(Boolean).join(' · ') : '仅可选择已保存的普通 Forge 对话。'}</small>}
  </div>
}

function ScheduleForm({ task, bySid, workers, active, topicIndex, save, back, stale, locked, pending }) {
  const [unit, setUnit] = useState(() => unitOf(task?.everySeconds))
  const [initial] = useState(() => localInput(task?.due ?? Math.ceil(Date.now() / 60000) * 60000 + 600000))
  const [error, setError] = useState('')
  const scale = units[unit]?.[0]
  function submit(e) {
    e.preventDefault()
    if (stale || locked) return
    const values = new FormData(e.currentTarget)
    const message = values.get('message').trim()
    if (!message) return setError('请输入任务内容')
    const input = values.get('due')
    const time = new Date(input).getTime()
    if (!Number.isFinite(time) || localInput(time) !== (input.length === 16 ? `${input}:00` : input)) return setError('请选择有效的本机时间')
    // datetime-local hides milliseconds. Preserve the original instant for edits to other fields.
    const due = task && localInput(time) === initial ? task.due : time
    if (due <= Date.now()) return setError('执行时间必须晚于当前时间')
    const everySeconds = scale ? Number(values.get('interval')) * scale : null
    const target = task ? { action:'update', id:task.id, revision:task.revision } : { action:'create', sid:values.get('sid') }
    setError('')
    save({ ...target, message, due, everySeconds })
  }
  return <form className="schedule-form" onSubmit={submit}>
    <div className="sc-scroll">
      {task ? <div className="sc-field">所属对话<strong>{ownerLabel(bySid.get(task.sid), topicIndex?.get(task.sid))}</strong><small>{task.sid}</small></div> :
        <ConversationPicker {...{bySid, workers, active, topicIndex}}/>}
      <div className="sc-timing">
        <label className="sc-field">执行时间（本机）<input type="datetime-local" name="due" step="1" required defaultValue={initial}/></label>
        <div className="sc-field"><label htmlFor="sc-unit">重复周期</label>
          <div className="sc-line">
            <select id="sc-unit" name="unit" value={unit} onChange={e => setUnit(e.target.value)}>
              <option value="once">单次</option>
              {['minute','hour','day','second'].map(key => <option key={key} value={key}>按{units[key][1]}重复</option>)}
            </select>
            {scale && <><span>每</span><input type="number" name="interval" aria-label="重复间隔" required min={Math.ceil(60 / scale)}
              max={Math.floor(315360000 / scale)} step="1" defaultValue={task?.everySeconds ? task.everySeconds / units[unitOf(task.everySeconds)][0] : scale === 1 ? 60 : 1}/><span>{units[unit][1]}</span></>}
          </div>
        </div>
      </div>
      <label className="sc-field sc-body">任务内容<textarea name="message" rows={7} required maxLength={16000} defaultValue={task?.message} placeholder="到时需要对话执行的任务、依据和限制"/></label>
      <small>到时后台将唤醒该对话。对话忙时顺延，错过多期只补一次。{task?.paused && '保存后仍保持单项暂停。'}{task?.runNow && '保存后将取消本期提前执行。'}</small>
    </div>
    {(stale || error) && <div role="alert" className="sc-banner">{stale || error}</div>}
    <footer className="sc-line">
      <Action className="minor" action="back" label="返回" disabled={pending} onClick={back}/>
      <Action className="primary" action="save" type="submit" label={task ? '保存修改' : '创建任务'} disabled={locked || !!stale}/>
    </footer>
  </form>
}

export default function ScheduleCenter({ sessions, workers, active, select, close, toast, topicIndex }) {
  const dialog = useRef(null), search = useRef(null), trigger = useRef(null)
  const [snapshot, setSnapshot] = useState(null)
  const [query, setQuery] = useState('')
  const [history, setHistory] = useState(false)
  const [editor, setEditor] = useState(null)
  const [pending, setPending] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const version = useRef(0), writing = useRef(false), changed = useRef(false)
  const refresh = useCallback(async () => {
    if (writing.current) { changed.current = true; return }
    const ticket = ++version.current
    setLoading(true)
    try {
      const data = await window.forge.call('scheduleManage', {action:'list'})
      if (ticket === version.current) { setSnapshot(data); setLoadError('') }
    } catch (err) {
      if (ticket === version.current) setLoadError(messageOf(err))
    } finally { if (ticket === version.current) setLoading(false) }
  }, [])
  useEffect(() => {
    const off = window.forge.on(event => { if (event.type === 'schedulesChanged') refresh() })
    refresh()
    return () => { version.current++; off() }
  }, [refresh])
  useLayoutEffect(() => {
    const el = dialog.current
    el.showModal()
    return () => el.close()
  }, [])
  useLayoutEffect(() => {
    if (editor) dialog.current.querySelector('textarea[name=message]').focus({preventScroll:true})
    else {
      const target = trigger.current
      if (target?.isConnected && !target.disabled) target.focus({preventScroll:true})
      else search.current.focus()
      trigger.current = null
    }
  }, [editor])
  const bySid = useMemo(() => {
    const index = new Map()
    for (const session of sessions) {
      const sid = session.sid || session.id
      if (session.source !== 'omp' || session.id.startsWith('agent:') || sid.startsWith('agent:') || session.fresh && !session.sid) continue
      index.set(sid, session)
    }
    return index
  }, [sessions])
  const busy = useMemo(() => new Set(workers.filter(w => w.busy).map(w => w.sid || w.id)), [workers])
  const { tasks = [], history:records = [], paused, readOnly } = snapshot || {}
  useEffect(() => {
    if (!readOnly || loading) return
    const reload = () => { if (!document.hidden) refresh() }
    const timer = setTimeout(reload, 5000)
    document.addEventListener('visibilitychange', reload)
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', reload) }
  }, [readOnly, loading, refresh, snapshot])
  const locked = !snapshot || !!readOnly || pending || !!loadError
  const current = editor?.task && tasks.find(task => task.id === editor.task.id)
  const stale = editor?.task && (!current || current.revision !== editor.task.revision ? '任务已变更或结束，请返回列表后重新编辑。' : current.sending ? '任务正在投递，暂时无法修改。' : '')
  const needle = query.trim().toLowerCase()
  const rows = useMemo(() => {
    const source = history ? records : tasks
    const found = !needle ? source : source.filter(task => {
      const session = bySid.get(task.sid)
      return matches(needle, task.message, task.id, task.sid, task.error, session?.cwd, ownerLabel(session, topicIndex?.get(task.sid)))
    })
    return found.toSorted(history ? (a,b) => b.time - a.time : (a,b) => a.due - b.due)
  }, [tasks, records, history, needle, bySid, topicIndex])
  async function change(payload, confirmation) {
    if (locked || writing.current) return
    setError('')
    if (confirmation) {
      try { if (!await confirmAction(...confirmation) || !dialog.current) return }
      catch (err) { setError(messageOf(err)); return }
    }
    // Invalidate older reads and coalesce events received during the write into one trailing read.
    const ticket = ++version.current
    writing.current = true
    setPending(true)
    setLoading(false)
    try {
      const data = await window.forge.call('scheduleManage', payload)
      if (ticket !== version.current) return
      setSnapshot(data)
      setEditor(null)
      if (payload.action === 'create') { setHistory(false); setQuery('') }
    } catch (err) {
      if (ticket !== version.current) return toast(messageOf(err))
      setError(messageOf(err))
      changed.current = true
    } finally {
      writing.current = false
      if (ticket === version.current) {
        setPending(false)
        if (changed.current) { changed.current = false; refresh() }
      }
    }
  }
  function edit(task) { trigger.current = document.activeElement; setError(''); setEditor({task}) }
  function back() {
    if (!editor) close()
    else if (!pending) { setEditor(null); setError('') }
  }
  function keyDown(e) {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); back() }
    if (e.key !== 'Tab') return
    const controls = [...e.currentTarget.querySelectorAll('input:enabled, textarea:enabled, select:enabled, button:enabled')].filter(el => el.getClientRects().length)
    const first = controls[0], last = controls.at(-1)
    if (e.shiftKey && e.target === first) { e.preventDefault(); last.focus() }
    else if (!e.shiftKey && e.target === last) { e.preventDefault(); first.focus() }
  }
  function jump(session) { close(); select(session) }
  return <dialog ref={dialog} className="schedule-center" role="dialog" aria-label="定时任务" aria-modal="true" onKeyDown={keyDown}
    onCancel={e => { e.preventDefault(); back() }} onClick={e => {
      if (editor || e.target !== e.currentTarget) return
      const box = e.currentTarget.getBoundingClientRect()
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) close()
    }}>
    <header className="sc-line">
      <Clock3/><h2>{editor ? editor.task ? '编辑任务' : '新建任务' : '定时任务'}</h2>
      {!editor && <>
        <Action className="sc-global" action={paused ? 'resumeAll' : 'pauseAll'} label={paused ? '全部恢复' : '全部暂停'} icon={paused ? Play : Pause}
          disabled={locked} onClick={() => change({action:paused ? 'resumeAll' : 'pauseAll'})}/>
        <Action className="primary" action="new" label="新建任务" icon={Plus} disabled={locked} onClick={() => edit(null)}/>
      </>}
      <Action action="list" className="icon" label="刷新" icon={RefreshCw} iconOnly disabled={pending || loading} onClick={() => { setError(''); refresh() }}/>
      <Action action="close" className="icon" label={editor ? '返回列表' : '关闭'} icon={X} iconOnly disabled={!!editor && pending} onClick={back}/>
    </header>
    {readOnly && <div className="sc-banner" role="status">旧版后台处于只读模式。请在任务空闲后完整重启 Forge，再管理定时任务。</div>}
    {paused && <div className="sc-banner" role="status">已全局暂停。全部恢复后，单独暂停的任务仍保持暂停。</div>}
    {(error || loadError) && <div className="sc-banner" role="alert">{[error, loadError].filter(Boolean).join(' · ')}</div>}
    {editor && <ScheduleForm task={editor.task} {...{bySid, workers, active, topicIndex, back, stale, locked, pending}} save={change}/>}
    <div className="sc-list" hidden={!!editor}>
      <nav className="sc-line" aria-label="任务视图">
        <button data-action="tasks" aria-pressed={!history} onClick={() => setHistory(false)}><Clock3/>计划任务 <span>{tasks.length}</span></button>
        <button data-action="history" aria-pressed={history} onClick={() => setHistory(true)}><History/>历史记录 <span>{records.length}</span></button>
        <label className="sc-search sc-line"><Search/><input ref={search} type="search" aria-label="搜索任务" placeholder="搜索内容、对话、岗位或 ID" value={query} onChange={e => setQuery(e.target.value)}/></label>
      </nav>
      <MotionCovered.Provider value={!!editor}>
        <div className="sc-scroll" key={history ? 'history' : 'tasks'}>
          {rows.map(task => <ScheduleRow key={history ? `${task.id}/${task.time}/${task.status}` : task.id} task={task} session={bySid.get(task.sid)} topic={topicIndex?.get(task.sid)}
            busy={busy.has(task.sid)} {...{paused, locked, jump, edit, change}}/>)}
          {!rows.length && <div className="sc-empty"><Inbox/>{!snapshot ? loading ? '正在读取…' : '无法读取任务，请刷新' : needle ? '没有匹配的任务' : history ? '暂无历史记录' : '暂无定时任务'}</div>}
        </div>
      </MotionCovered.Provider>
    </div>
  </dialog>
}
