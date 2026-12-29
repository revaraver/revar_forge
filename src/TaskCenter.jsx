import {confirmAction} from './confirmAction.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Activity, ArrowUpRight, Bot, CheckCircle2, ChevronDown, CircleAlert, CircleDot, Clock3, Inbox, ListChecks, MessageCircle, RefreshCw, Search, Server, Square, SquareTerminal, Terminal, X } from 'lucide-react'
import BusyDots from './BusyDots.jsx'
import { useElapsedClock } from './chatPaint.js'
import { running, useAgents, useJobs } from './ProgressShelf.jsx'
import { useResource } from './PanelTools.jsx'
import { acknowledged, inboxState, inboxRecord, emptyActivity, recovered, taskResult, visibleActivity, workerFailureKind, workerUpdate } from './activityState.js'
import { createReplyTracker } from '../backend/reply-completion.mjs'
import { isPrompt, isReply } from '../backend/message-clock.mjs'
import './task-center.css'

const requests = new Set(['select', 'confirm', 'input', 'editor', 'ask', 'form'])
const inboxKey = 'forge.activity.v1'
const clipped = text => typeof text === 'string' ? text.slice(0, 320).replace(/\s+/g, ' ').trim() : ''
const failure = status => status === 'error' || status === 'failed'
const success = status => status === 'completed' || status === 'done' || status === 'success'
const popout = new URLSearchParams(location.search).has('pop')
function loadInbox() {
  try {
    return Object.fromEntries(JSON.parse(localStorage.getItem(inboxKey) || '[]').map(inboxState))
  } catch { return {} }
}
async function notify(id, title, body) {
  if (popout || localStorage.getItem('forge.notify') !== 'true' || !window.Notification) return
  if (Notification.permission === 'default') await Notification.requestPermission()
  if (Notification.permission !== 'granted') return
  const message = new Notification(title || 'OMP', { body, tag: `forge-${id}`, silent: true })
  message.onclick = () => {
    window.focus()
    window.dispatchEvent(new CustomEvent('forge:select-session', { detail: { id } }))
    message.close()
  }
}

// This hook lives above the conversation and modal. Never call connect or read a
// transcript to count activity. Persist short diagnostics, never transcript previews.
export function useActivity({ sessions, workers, active, visit, loaded }) {
  const [activity, setActivity] = useState(loadInbox)
  const [replies] = useState(createReplyTracker)
  const latest = useRef({}), data = useRef(activity)
  latest.current = { sessions, active, workers }
  const patch = useCallback((id, update) => {
    const old = data.current[id] || emptyActivity
    if (Object.keys(update).every(key => old[key] === update[key]) && data.current[id]) return
    const next = { ...data.current, [id]: { ...old, ...update } }
    data.current = next
    setActivity(next)
  }, [])
  const syncWorker = useCallback(worker => {
    const { id } = worker
    const state = workerUpdate(data.current[id], worker)
    if (worker.error) Object.assign(state, { error: clipped(worker.error), failureKind:'execution', completed: false })
    patch(id, state)
  }, [patch])
  useEffect(() => {
    const dialogs = new Map()
    function seen(id) { return id === latest.current.active && document.hasFocus() && !document.hidden }
    function promptSent({ detail: { id, at, rollback } }) {
      const state = data.current[id] || emptyActivity
      if (rollback) {
        if (state.sending === at) patch(id, { ...state.beforeSend, sending: null, beforeSend: null })
      } else {
        const { messageAt, lastPrompt } = state
        patch(id, { sending: at, beforeSend: { messageAt, lastPrompt }, messageAt: at, lastPrompt: at })
      }
    }
    function signal(id, label) {
      if (!seen(id)) notify(id, latest.current.sessions.find(s => s.id === id)?.title, label)
    }
    function fail(id, message, terminal = false, failureKind = 'execution') {
      const error = clipped(message?.message || message) || '执行失败'
      if (!terminal && (data.current[id]?.busy || data.current[id]?.waiting)) {
        patch(id, { error, failureKind, completed: false, unread: false })
        return
      }
      if (!terminal && data.current[id]?.error === error) return
      patch(id, { error, failureKind, taskError: '', completed: false, unread: !seen(id), updated: Date.now() })
      signal(id, '执行失败，请查看会话')
    }
    function complete(id, captain) {
      if (data.current[id]?.completed && !data.current[id].taskError) return
      // Routine captain reports go to the root. Requests and failures still
      // surface independently, even when the family is collapsed.
      const state = data.current[id]
      patch(id, { error: '', taskError: '', unread: !captain, unreadAt: captain ? null : state?.unreadAt || state?.replyAt || 0,
        updated: Date.now(), completed: true })
      if (!captain) signal(id, '已完成回复')
    }
    function resume(id) {
      const state = data.current[id]
      if (state?.error || state?.taskError || state?.completed || state?.unread) patch(id, recovered)
    }
    function taskChanged(id, items, label) {
      const state = data.current[id] || emptyActivity
      const failed = items.find(item => failure(item.status))
      if (!failed && !items.some(item => success(item.status))) {
        if (state.taskError && items.some(running)) patch(id, { taskError: '' })
        return
      }
      const error = failed && (clipped(failed.error) || [label + '失败', failed.title || failed.jobId || failed.subagentId || failed.id].filter(Boolean).join(' · '))
      patch(id, taskResult(state, error))
    }
    function publish(event, result) {
      const {id} = event
      if (result?.error) fail(id, result.error, true)
      else if (result?.completed) complete(id, event.fuseRootSid || latest.current.workers.find(w=>w.id===id)?.fuseRootSid)
    }
    const off = window.forge.on(e => {
      const result = replies.observe(e)
      const id = e.id
      if (!id) return
      if (e.type === 'sessionDeleted') {
        dialogs.delete(id)
        const next = { ...data.current }
        delete next[id]
        data.current = next
        setActivity(next)
        return
      }
      if ((e.fuseQuiet || e.frame?.type==='forge_fuse_stop') && !e.closed) {
        if (e.type==='worker') syncWorker(e)
        if (e.frame?.type==='forge_fuse_stop') {
          dialogs.delete(id)
          patch(id, { ...recovered, waiting:false, action:'', request:'' })
        }
        return
      }
      if (e.type === 'jobs' && e.changed?.length) return taskChanged(id, e.changed, '后台任务')
      if (e.type === 'worker') {
        if (e.closed) {
          dialogs.delete(id)
          const failureKind = e.error && workerFailureKind(data.current[id], e)
          patch(id, { waiting: false, busy: false, request: '', action: '' })
          if (failureKind) fail(id, e.error, true, failureKind)
        } else {
          if (e.pending) dialogs.set(id, new Set(e.pending))
          syncWorker(e)
          publish(e, result)
        }
        return
      }
      if (e.type !== 'rpc') return
      const f = e.frame
      switch (f.type) {
        case 'agent_start':
          patch(id, { ...recovered, busy: true, updated: Date.now(), started: Date.now(), action: '' })
          break
        case 'auto_retry_start': patch(id, { ...recovered, busy: true }); break
        case 'forge_recovery':
          if (f.state?.busy) patch(id, { ...recovered, busy: true })
          break
        case 'auto_retry_end':
          if (f.success) patch(id, { error: '', taskError: '' })
          else if (f.finalError || f.error) fail(id, f.finalError || f.error)
          break
        case 'message_start': case 'message_update': case 'message_end': case 'agent_end': {
          const message = f.type === 'agent_end' ? f.messages?.findLast(m => m.role === 'assistant') : f.message
          if (!message) break
          const state = data.current[id] || emptyActivity
          const at = +new Date(message.timestamp) || 0
          if (isPrompt(message)) {
            if (f.type === 'message_update') break
            const lastPrompt = Math.max(at || Date.now(), state.lastPrompt || 0)
            patch(id, { ...recovered, updated: lastPrompt, lastPrompt, messageAt: Math.max(lastPrompt, state.messageAt || 0),
              sending: null, beforeSend: null, replyAt: null })
            break
          }
          if (message.role !== 'assistant') break
          if (f.type === 'message_start') resume(id)
          if (!isReply(message)) {
            // Text may turn out to be tool commentary once the call arrives.
            if (state.streamingAt && f.type !== 'agent_end') patch(id, { messageAt: state.beforeStream, streamingAt: null })
            break
          }
          const ended = f.type === 'message_end' || f.type === 'agent_end'
          if (!ended && state.streamingAt) break
          const replyAt = at || state.streamingAt || (f.type === 'agent_end' && state.replyAt) || Date.now()
          const messageAt = Math.max(replyAt, state.messageAt || 0)
          if (!ended) patch(id, { messageAt, streamingAt: replyAt, beforeStream: state.messageAt })
          else {
            const content = message.content
            const preview = clipped(typeof content === 'string' ? content : content?.find(part => part.type === 'text')?.text)
            patch(id, { ...(preview && {preview}), messageAt, replyAt, streamingAt: null, updated: replyAt })
          }
          break
        }
        case 'extension_ui_request': {
          let pending = dialogs.get(id)
          if (!pending) dialogs.set(id, pending = new Set())
          if (f.method === 'cancel') {
            pending.delete(f.targetId)
            patch(id, { waiting: !!pending.size, request: '' })
          } else if (requests.has(f.method) && !pending.has(f.id)) {
            pending.add(f.id)
            patch(id, { waiting: true, unread: false, request: clipped(f.title || f.question || f.message), updated: Date.now() })
            signal(id, '有待确认的操作')
          }
          break
        }
        case 'tool_execution_start': patch(id, { ...recovered, updated: Date.now(), action: clipped(f.args?.i || f.args?.title || f.toolName) }); break
        case 'tool_execution_end': patch(id, { updated: Date.now(), action: '' }); break
        case 'prompt_result':
          if (f.sessionSettled === false) patch(id, { busy: true, unread: false })
          break
        case 'session_settled': patch(id, { busy: false, action: '' }); break
        case 'subagent_lifecycle':
          if (failure(f.status) || data.current[id]?.taskError) taskChanged(id, [f], '子代理')
          break
        case 'extension_error': case 'rpc_frame_error': fail(id, f.error || f.message); break
        case 'notice': if (f.level === 'error') fail(id, f.message); break
        case 'response': if (!f.success) fail(id, f.error); break
      }
      publish(e, result)
    })
    function historyError({detail}) {
      if (detail.id !== latest.current.active) return
      patch(detail.id,{error:clipped(detail.message),failureKind:detail.kind,completed:false,unread:false,updated:Date.now()})
    }
    window.addEventListener('forge:chat-error',historyError)
    window.addEventListener('forge:prompt-sent', promptSent)
    return () => { off(); window.removeEventListener('forge:chat-error',historyError); window.removeEventListener('forge:prompt-sent', promptSent) }
  }, [patch, syncWorker, replies])
  useEffect(() => {
    if (!active || visit?.id !== active || loaded?.id !== active) return
    const update = acknowledged(data.current[active],true,loaded.lastReplyAt)
    if (update) patch(active,update)
  }, [active, visit, loaded?.id, loaded?.lastReplyAt, patch])
  useEffect(() => {
    replies.snapshot(workers)
    for (const worker of workers) syncWorker(worker)
  }, [workers, syncWorker, replies])
  useEffect(() => {
    if (popout) return
    const save = () => {
      const list = Object.entries(data.current).filter(([, item]) => item.updated && (item.unread || item.error || item.completed))
        .sort((a, b) => b[1].updated - a[1].updated).slice(0, 300)
        .map(inboxRecord)
      localStorage.setItem(inboxKey, JSON.stringify(list))
    }
    const timer = setTimeout(save, 500)
    window.addEventListener('pagehide', save)
    return () => { clearTimeout(timer); window.removeEventListener('pagehide', save) }
  }, [activity])
  const acknowledge = useCallback((id, at) => {
    const state = data.current[id]
    if (latest.current.active === id && state?.unread && !state.error && (state.unreadAt || 0) === at)
      patch(id, { unread: false, unreadAt: null })
  }, [patch])
  return { activity, acknowledge }
}

const pathKey = path => path?.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
const project = path => path?.split(/[\\/]/).filter(Boolean).at(-1) || path || '会话'
const statuses = { pending: '等待中', starting: '启动中', ready: '就绪', running: '运行中', completed: '已完成', done: '已完成', success: '成功', exited: '已退出', failed: '失败', error: '失败', stopping: '停止中', aborted: '已停止', stopped: '已停止', cancelled: '已取消', idle: '空闲', parked: '已挂起' }
const serviceRunning = item => ['running', 'starting', 'ready', 'stopping'].includes(item.state)
const titleOf = session => session.title || session.preview || '新对话'
const dateTime = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const filters = [['all', '全部'], ['waiting', '待处理'], ['busy', '运行中'], ['unread', '未读'], ['error', '失败'], ['recent', '最近完成'], ['systems', '服务与终端']]
function WorkerTasks({ id, update, revision }) {
  const rpc = useCallback(type => window.forge.call('rpc', { id, cmd: { type } }), [id])
  const { agents, error, refresh } = useAgents(id, rpc)
  const jobs = useJobs(id)
  useEffect(() => { if (revision) { refresh(); jobs.refresh() } }, [revision, refresh, jobs.refresh])
  useEffect(() => {
    const seen = new Set(agents.map(item => item.id))
    const outputs = (jobs.data || []).filter(job => !seen.has(job.jobId) && (job.native || running(job)))
    update(id, { agents, outputs, error: error || jobs.error })
  }, [id, agents, error, jobs.data, jobs.error, update])
  return null
}

function Runtime({ started }) {
  const now = useElapsedClock(true)
  const seconds = Math.max(0, Math.floor((now - started) / 1000))
  return <time>{seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`}</time>
}
function TaskRow({ session, state, work, navigate, toast }) {
  const [showAll, setShowAll] = useState(false)
  const [stopping, setStopping] = useState('')
  const tasks = work ? [...work.agents, ...work.outputs].sort((a, b) => Number(running(b)) - Number(running(a))) : []
  const active = tasks.filter(running).length
  const Icon = state.waiting ? Clock3 : state.error ? CircleAlert : state.busy ? BusyDots : state.unread ? CircleDot : CheckCircle2
  const status = state.waiting ? '待处理' : state.error ? '失败' : state.busy ? '运行中' : state.unread ? '未读' : state.recent ? '已完成' : '已连接'
  const summary = (state.waiting && state.request) || state.error || state.action || state.preview || session.preview
  const title = titleOf(session)
  async function stop(jobId) {
    if (!await confirmAction('停止任务','停止这项 OMP 后台任务？')) return
    setStopping(jobId)
    try { await window.forge.call('cancelJob', { id: session.id, jobId }) }
    catch (err) { toast(err.message) }
    finally { setStopping('') }
  }
  return <article className="tc-row" data-state={status}>
    <button className="tc-link" onClick={() => navigate(session)} title={[title, session.cwd, summary].filter(Boolean).join('\n')}>
      <Icon/>
      <span className="tc-copy"><strong>{title}</strong><small>{[project(session.cwd), summary].filter(Boolean).join(' · ')}</small></span>
      <span className="tc-meta"><span>{status}{active > 0 && ` · ${active}`}</span>{state.busy && state.started ? <Runtime started={state.started}/> : state.updated && <time>{dateTime.format(state.updated)}</time>}</span>
      {state.unread && status !== '未读' && <i aria-label="未读"/>}<ArrowUpRight/>
    </button>
    {work?.error && <div className="tc-error">未能获取全部任务 · {work.error}</div>}
    {tasks.length > 0 && <div className="tc-tasks">
      {tasks.slice(0, showAll ? tasks.length : Math.max(2, active)).map(task => {
        const isJob = !!task.jobId, label = isJob ? task.title : task.id
        const detail = isJob ? null : task.action || task.task
        const item = isJob ? { kind: 'job', jobId: task.jobId, title: label } : { kind: 'agent', agentId: task.id, title: label }
        return <div key={isJob ? `j-${task.jobId}` : `a-${task.id}`}>
          <button className="tc-sub" onClick={() => navigate(session, item)} title={[label, detail].filter(Boolean).join('\n')}>
            {isJob ? <Terminal/> : <Bot/>}<span>{[label, detail].filter(Boolean).join(' · ')}</span>
            <small data-failed={failure(task.status)}>{running(task) && task.percent != null ? `${task.percent}%` : statuses[task.status] || task.status}</small>
          </button>
          {task.native && running(task) && <button className="icon" title="停止任务" disabled={!!stopping} onClick={() => stop(task.jobId)}><Square/></button>}
        </div>
      })}
      {tasks.length > Math.max(2, active) && <button className="tc-more" onClick={() => setShowAll(!showAll)} aria-expanded={showAll}><ChevronDown/>{showAll ? '收起' : `查看全部 ${tasks.length} 项`}</button>}
    </div>}
  </article>
}

function ServiceRow({ unit, session, navigate, toast, refresh }) {
  const [logs, setLogs] = useState(null)
  const [pending, setPending] = useState(false)
  const label = unit.label || unit.id
  async function perform(action) {
    if (action === 'stop' && !await confirmAction('停止服务',`停止项目服务「${label}」？`)) return
    setPending(true)
    try {
      const result = await window.forge.call('service', { cwd: unit.cwd, id: unit.id, generation: unit.generation, action })
      if (action === 'logs') setLogs(result.text || '暂无服务输出')
      else refresh()
    } catch (err) { toast(err.message) }
    finally { setPending(false) }
  }
  function inspect() {
    if (session) navigate(session, { kind: 'service', serviceId: unit.id, title: label })
    else if (logs != null) setLogs(null)
    else perform('logs')
  }
  return <article className="tc-row" data-state={failure(unit.state) ? '失败' : serviceRunning(unit) ? '运行中' : '已停止'}>
    <div className="tc-tools"><button className="tc-link" disabled={pending} title={`${unit.cwd}\n${label}`} onClick={inspect}>
      <Server/><span className="tc-copy"><strong>{label}</strong><small>{unit.cwd}{unit.pids?.length > 0 && ` · PID ${unit.pids.join(', ')}`}</small></span>
      <span className="tc-meta">{statuses[unit.state] || unit.state}</span>{session ? <ArrowUpRight/> : <ChevronDown/>}
    </button>
      {serviceRunning(unit) && <button className="icon" title="停止服务" disabled={pending} onClick={() => perform('stop')}><Square/></button>}
    </div>
    {logs != null && <pre>{logs}</pre>}
  </article>
}

export default function TaskCenter({ sessions, workers, activity = {}, select, close, toast }) {
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [revision, setRevision] = useState(0)
  const [tasks, setTasks] = useState({})
  const search = useRef(null)
  const update = useCallback((id, data) => setTasks(old => ({ ...old, [id]: data })), [])
  const services = useResource('service-list', () => window.forge.call('allServices'))
  const terminals = useResource('terminal-list', () => window.forge.call('terminals'), e => e.type === 'terminals' || e.type === 'term' && e.exited)
  useEffect(() => {
    const previous = document.activeElement
    search.current.focus()
    return () => previous?.focus()
  }, [])
  useEffect(() => {
    if (services.loading || services.error) return
    const timer = setTimeout(() => { if (!document.hidden) services.refresh() }, 12000)
    const visible = () => { if (!document.hidden) services.refresh() }
    document.addEventListener('visibilitychange', visible)
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', visible) }
  }, [services.loading, services.error, services.refresh])
  const byId = useMemo(() => new Map(sessions.map(s => [s.id, s])), [sessions])
  const byPath = useMemo(() => {
    const map = new Map()
    for (const w of workers) if (w.cwd && byId.has(w.id)) map.set(pathKey(w.cwd), byId.get(w.id))
    return map
  }, [workers, byId])
  const entries = useMemo(() => {
    const rows = [], connected = new Map(workers.map(worker => [worker.id, worker]))
    for (const id of new Set([...connected.keys(), ...Object.keys(activity)])) {
      const session = byId.get(id), worker = connected.get(id)
      if (!session) continue
      const work = worker && tasks[id]
      const info = visibleActivity(activity[id], worker, work?.agents.some(running) || work?.outputs.some(running))
      const { busy, waiting, error, unread } = info
      const recent = !!(info.completed && !busy && !waiting && !error)
      if (!worker && !recent && !error && !unread && !waiting) continue
      rows.push({ session, work, state: { ...info, recent }, priority: waiting ? 0 : error ? 1 : busy ? 2 : unread ? 3 : recent ? 4 : 5 })
    }
    return rows.sort((a,b) => a.priority - b.priority || (b.state.updated || b.session.updated) - (a.state.updated || a.session.updated))
  }, [activity, workers, byId, tasks])
  function navigate(session, tab) {
    if (!session) { toast('此任务所属的会话已不在列表中'); return }
    close(); select(session, tab)
  }
  function refresh() { services.refresh(); terminals.refresh(); setRevision(n => n + 1) }
  const unread = entries.find(entry => entry.state.unread)
  const needle = query.toLowerCase().trim()
  const matches = (...parts) => !needle || parts.some(part => typeof part === 'string' && part.toLowerCase().includes(needle))
  const conversations = entries.filter(({ session, state, work }) => (filter === 'all' || state[filter]) &&
    (matches(session.title, session.cwd, state.preview, state.request, state.action, state.error) || work?.agents.some(a => matches(a.id, a.task)) || work?.outputs.some(j => matches(j.title))))
  const units = services.data || [], shells = terminals.data || []
  const shownUnits = units.filter(unit => (filter === 'systems' || filter === 'all' || filter === 'busy' && serviceRunning(unit) || filter === 'error' && failure(unit.state)) && matches(unit.label, unit.cwd, unit.id))
  const shownShells = shells.filter(t => ['all', 'busy', 'systems'].includes(filter) && matches(byId.get(t.id)?.title, byId.get(t.id)?.cwd, t.key, '终端'))
  const counts = {
    all: entries.length + units.length + shells.length, systems: units.length + shells.length,
    busy: units.filter(serviceRunning).length + shells.length, error: units.filter(u => failure(u.state)).length
  }
  for (const type of ['busy', 'waiting', 'unread', 'error', 'recent']) counts[type] = (counts[type] || 0) + entries.filter(row => row.state[type]).length
  const loading = !services.data && services.loading || !terminals.data && terminals.loading
  return <div className="shade tc-shade" onMouseDown={e => { if (e.target === e.currentTarget) close() }}>
    {workers.map(w => <WorkerTasks key={w.id} id={w.id} update={update} revision={revision}/>)}
    <section className="tc-center" role="dialog" aria-modal="true" aria-label="任务中心" onKeyDown={e => {
      if (e.key === 'Escape' && !e.nativeEvent.isComposing) { e.stopPropagation(); close() }
      if (e.key === 'Tab') {
        const buttons = e.currentTarget.querySelectorAll('input, button:not(:disabled)')
        if (e.shiftKey && buttons[0] === e.target) { e.preventDefault(); buttons[buttons.length - 1].focus() }
        else if (!e.shiftKey && buttons[buttons.length - 1] === e.target) { e.preventDefault(); buttons[0].focus() }
      }
    }}>
      <header><ListChecks/><h2>任务中心</h2>
        {unread && <button className="tc-next" title={titleOf(unread.session)} onClick={() => navigate(unread.session)}><MessageCircle/>下一条未读</button>}
        <button className="icon" disabled={!!services.loading} title="刷新任务" onClick={refresh}>{services.loading ? <BusyDots/> : <RefreshCw/>}</button>
        <button className="icon" title="关闭" onClick={close}><X/></button>
      </header>
      <label className="tc-search"><Search/><input ref={search} placeholder="搜索会话、项目、子代理和服务" aria-label="搜索任务" value={query} onChange={e => setQuery(e.target.value)}/></label>
      <nav aria-label="筛选任务">{filters.map(([key, name]) => <button key={key} data-attention={key === 'waiting' && !!counts.waiting} aria-pressed={filter === key} onClick={() => setFilter(key)}>{name}<span>{counts[key]}</span></button>)}</nav>
      <div className="tc-scroll" key={filter}>
        {conversations.map(row => <TaskRow key={row.session.id} {...row} navigate={navigate} toast={toast}/>)}
        {(shownUnits.length > 0 || shownShells.length > 0) && <h3><Activity/>项目服务与终端</h3>}
        {shownUnits.map(unit => <ServiceRow key={`${unit.cwd}/${unit.id}/${unit.generation}`} unit={unit} session={byPath.get(pathKey(unit.cwd))} navigate={navigate} toast={toast} refresh={services.refresh}/>)}
        {shownShells.map(t => {
          const s = byId.get(t.id), mode = t.key.startsWith('mode-')
          const title = mode ? 'OMP 原生模式' : t.key.startsWith('cli-') ? 'OMP 命令行' : '终端'
          return <article className="tc-row" key={`${t.id}/${t.key}`}>
            <button className="tc-link" onClick={() => navigate(s, mode ? undefined : { kind: 'terminal', key: t.key, title })} title={s?.cwd}>
              <SquareTerminal/><span className="tc-copy"><strong>{title} · {s ? titleOf(s) : t.id}</strong><small>{s?.cwd} · PID {t.pid}</small></span><ArrowUpRight/>
            </button>
          </article>
        })}
        {services.error && <div className="tc-error">无法读取项目服务 · {services.error}</div>}
        {terminals.error && <div className="tc-error">无法读取终端 · {terminals.error}</div>}
        {!conversations.length && !shownUnits.length && !shownShells.length && <div className="tc-blank">{loading ? <><BusyDots/>正在读取本机任务…</> : <><Inbox/>{needle ? '没有匹配的任务' : '当前没有这类任务'}</>}</div>}
      </div>
    </section>
  </div>
}
