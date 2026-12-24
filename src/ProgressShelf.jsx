import {confirmAction} from './confirmAction.js'
import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp, ArrowUpRight, Bot, Brain, ChevronUp, Circle, CircleAlert, CircleCheck, CircleSlash, LoaderCircle, MessageSquarePlus, Square, Terminal, X } from 'lucide-react'
import { useResource } from './PanelTools.jsx'
import { running, agentKey as keyOf, agentList, agentRuntime, effortLabels } from './agentStatus.mjs'
export { running } from './agentStatus.mjs'
import './progress-shelf.css'

const text = (...values) => values.find(v => typeof v === 'string' && v.trim())?.trim() || ''
const array = value => Array.isArray(value) ? value : []
const isTask = name => name === 'task' || name === 'subagent'
const open = task => task.status === 'pending' || task.status === 'in_progress'
const labels = {
  running: '运行中', pending: '等待中', in_progress: '进行中', completed: '已完成', done: '已完成',
  error: '出错', failed: '失败', aborted: '已停止', stopped: '已停止', cancelled: '已取消',
  abandoned: '已放弃', idle: '空闲', parked: '已挂起', paused: '已暂停', success: '成功', finished: '已完成'
}
function InProgressDots({ 'aria-label': label }) {
  return <svg className="ps-dots" viewBox="0 0 14 14" role="img" aria-label={label}>
    <circle cx="4.5" cy="4.5" r="1.6"/>
    <circle cx="9.5" cy="4.5" r="1.6"/>
    <circle cx="4.5" cy="9.5" r="1.6"/>
    <circle cx="9.5" cy="9.5" r="1.6"/>
  </svg>
}
const taskIcons = { completed: CircleCheck, in_progress: InProgressDots, abandoned: CircleSlash }

// Each successful todo result carries its own snapshot. Older records can
// also contain only the Markdown checklist.
export function resultPlan(result) {
  if (!result || result.isError) return null
  const phases = result.details?.phases ?? result.details?.todoPhases
  if (Array.isArray(phases) && phases.every(p => Array.isArray(p?.tasks))) return phases
  const body = typeof result.content === 'string' ? result.content : array(result.content).map(b => b.text).join('\n')
  const list = []
  let name = '', current
  for (const line of body.split('\n')) {
    const row = /^\s*[-*] \[([xX \-])\] (.+?)( \(in progress\)| \(abandoned\))?\s*$/.exec(line)
    if (!row) {
      const heading = /^\s*([^\s-].*):\s*$/.exec(line)
      if (heading) { name = heading[1]; current = null }
      continue
    }
    if (!current) { current = { name, tasks: [] }; list.push(current) }
    const status = row[1].toLowerCase() === 'x' ? 'completed' : row[1] === '-' || row[3] === ' (abandoned)' ? 'abandoned' : row[3] ? 'in_progress' : 'pending'
    current.tasks.push({ content: row[2], status })
  }
  return list.length ? list : null
}

function describe(item) {
  return {
    task: text(item.description, item.label, item.task, item.prompt, item.task?.description, item.task?.task, item.steps?.[0], item.progress?.task).replace(/^Complete assignment thoroughly:\s*/i, ''),
    ...agentRuntime(item),
    started: item.startedAt ?? item.startTime ?? item.createdAt ?? item.progress?.startedAt,
    duration: item.durationMs ?? item.elapsedMs ?? item.progress?.durationMs,
    action: text(item.progress?.currentTool, item.currentTool, item.progress?.message, item.progress, item.lastTool, item.activity, item.progress?.lastTool, item.progress?.lastActivity),
    status: item.status ?? item.progress?.status
  }
}
function mergeDetail(before, after) {
  const merged = { ...before }
  for (const [key, value] of Object.entries(after)) if (value != null && value !== '') merged[key] = value
  return merged
}
function recordTasks(tasks, args, result, started) {
  const inputs = Array.isArray(args?.tasks) ? args.tasks : args ? [args] : []
  for (const item of inputs) {
    const id = keyOf(item) || item?.name
    if (id) tasks.set(id, mergeDetail(tasks.get(id) || { started }, describe(item)))
  }
  for (const item of array(result?.details?.progress)) {
    const id = keyOf(item)
    if (!id) continue
    const detail = describe(item)
    // A spawn acknowledgement records a point in time, not a live registry.
    if (running(detail)) delete detail.status
    tasks.set(id, mergeDetail(tasks.get(id) || { started }, detail))
  }
  for (const item of array(result?.details?.results)) {
    const id = keyOf(item)
    if (!id) continue
    const detail = describe(item)
    if (item.exitCode != null) detail.status = item.aborted ? 'aborted' : item.exitCode === 0 ? 'completed' : 'failed'
    tasks.set(id, mergeDetail(tasks.get(id) || { started }, detail))
  }
  const content = typeof result?.content === 'string' ? result.content : array(result?.content).map(b => b.text).join('\n')
  let index = 0
  for (const match of content.matchAll(/^\s*(?:- |Spawned agent )`([^`]+)`\s*\(job `([^`]+)`\)/gm)) {
    const [, id, jobId] = match
    const task = inputs[index++] || args
    tasks.set(id, { ...mergeDetail(task && describe(task), tasks.get(id) || {}), jobId, started: tasks.get(id)?.started ?? started })
  }
}
function restore(messages) {
  const tasks = new Map()
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const call of array(message.deferred ? message.calls : message.content)) if (call.type === 'toolCall' && isTask(call.name)) recordTasks(tasks, call.arguments, null, message.timestamp)
    } else if (message.role === 'toolResult' && isTask(message.toolName)) recordTasks(tasks, null, message, message.timestamp)
  }
  // A journal can describe a running agent long after it has exited.
  for (const task of tasks.values()) if (running(task)) delete task.status
  return { tasks }
}

function liveDetail(frame) {
  const step = frame.event
  const detail = describe(frame)
  if (frame.type === 'subagent_lifecycle' && detail.status === 'running') detail.started ??= Date.now()
  if (frame.type === 'subagent_progress') detail.percent = frame.progress?.completionPercent ?? frame.completionPercent
  if (!step) return detail
  if (step.type === 'tool_execution_start') {
    const args = step.args
    detail.action = [step.toolName, text(args?.i, args?.path, args?.command, args?.title, args?.query)].filter(Boolean).join(' · ').slice(0, 200)
  } else if (step.type === 'tool_execution_end') detail.action = `${step.toolName} · ${step.isError ? '执行失败' : '完成'}`
  else if (step.type === 'message_start' || step.type === 'message_end') {
    const message = step.message
    if (message?.role === 'assistant') {
      if (message.model) Object.assign(detail,agentRuntime({model:message.provider && typeof message.model==='string' ? message.provider+'/'+message.model : message.model, resolvedThinkingLevel:frame.resolvedThinkingLevel, thinkingLevel:message.thinkingLevel}))
      detail.action = step.type === 'message_start' ? '正在回复' : text(array(message.content).find(b => b.type === 'text')?.text, message.content).slice(0, 200)
    }
  }
  return detail
}

export function useAgents(id, rpc) {
  const snapshots = useResource(id, async () => {
    const result = await rpc('get_subagents')
    return agentList(result) || []
  }, e => e.id === id && e.type === 'rpc' && ['subagent_lifecycle', 'session_settled'].includes(e.frame.type))
  const [updates, setUpdates] = useState(new Map())
  useEffect(() => {
    const changes = new Map()
    let timer
    const off = window.forge.on(e => {
      if (e.type !== 'rpc' || e.id !== id || !e.frame.type.startsWith('subagent_')) return
      const f = e.frame, key = keyOf(f)
      if (!key || f.event?.type === 'message_update' || f.event?.type === 'tool_stream_update') return
      const detail = liveDetail(f)
      if (!detail.action && !detail.status && !detail.model && !detail.level && !detail.task && detail.percent == null) return
      const previous = changes.get(key)
      if (f.type === 'subagent_lifecycle' && previous?.started && detail.status !== 'running') detail.duration ??= Date.now() - new Date(previous.started).getTime()
      changes.set(key, mergeDetail(previous, detail))
      timer ??= setTimeout(() => { timer = null; setUpdates(new Map(changes)) }, 100)
    })
    return () => { off(); clearTimeout(timer) }
  }, [id])
  const agents = useMemo(() => {
    const result = new Map()
    for (const item of snapshots.data || []) {
      const key = keyOf(item)
      if (!key) continue
      const value = mergeDetail(describe(item), updates.get(key) || {})
      if (item.status && !running(item) && value.status === 'running') value.status = item.status
      result.set(key, { ...value, id: key })
    }
    for (const [key, item] of updates) if (!result.has(key)) result.set(key, { ...item, id: key })
    return [...result.values()].sort((a, b) => Number(running(b)) - Number(running(a)))
  }, [snapshots.data, updates])
  return { agents, error: snapshots.error, refresh: snapshots.refresh }
}
export function useJobs(id) {
  return useResource(id, () => window.forge.call('jobs', { id, summary: true }), e => e.type === 'jobs' && e.id === id)
}

function duration(ms) {
  const seconds = Math.floor(Math.max(0, ms) / 1000)
  return seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`
}
function Elapsed({ agent }) {
  const [now, setNow] = useState(Date.now)
  const start = new Date(agent.started).getTime()
  const ticking = running(agent) && Number.isFinite(start)
  useEffect(() => {
    if (!ticking) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [ticking])
  const ms = ticking ? now - start : agent.duration
  return Number.isFinite(ms) && <span>{duration(ms)}</span>
}
export function AgentRuntime({model,level,compact=false}) {
  if (!model && !level && compact) return null
  const effort = effortLabels[level] ? `${effortLabels[level]} · ${level}` : level || '未报告'
  const title = [model || '模型未报告','思考强度 · '+effort].join(' · ')
  return <span className="agent-runtime" title={title}>
    <span className="agent-model">{model?.split('/').at(-1) || '模型未报告'}</span>
    {(!compact || level) && <span className="agent-effort"><Brain/>{effort}</span>}
  </span>
}
const AgentCard = memo(function AgentCard({ agent, openTab, rpc, toast, refresh }) {
  const [edit, setEdit] = useState(false)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const live = running(agent), id = agent.id
  const behavior = localStorage.getItem('forge.queue') === 'steer' ? 'steer' : 'followUp'
  const hint = behavior === 'steer' ? 'Enter 引导' : 'Enter 排队 · Alt + Enter 引导'
  async function submit(stop, action = behavior) {
    if (sending || (stop ? !await confirmAction('停止子代理',`停止子代理「${id}」？`) : !draft.trim())) return
    setSending(true)
    try {
      if (stop) {
        const result = await rpc('cancel_subagent', { subagentId: id })
        toast(result.cancelled ? '已停止子代理' : '子代理已结束')
      } else {
        const result = await rpc('forge_subagent_queue', { subagentId: id, action, message: draft })
        if (!Array.isArray(result?.followUp)) throw Error('请在任务结束后完整重启 Forge 以加载子代理队列')
        toast(`${id} · ${action === 'steer' ? '引导' : '排队'} · ${draft.slice(0, 60)}`)
      }
      setDraft(''); setEdit(false); refresh()
    } catch (error) { toast(error.message) }
    finally { setSending(false) }
  }
  const status = labels[agent.status] || agent.status || '历史记录'
  return <section className="ps-card" data-status={agent.status}>
    <button className="ps-main" title={[id, agent.task, agent.model, effortLabels[agent.level] || agent.level, agent.action, status].filter(Boolean).join('\n')}
      onClick={() => openTab({ kind: 'agent', agentId: id, title: id })}>
      {live ? <LoaderCircle className="oc-spin"/> : <Bot/>}<strong>{id}</strong>
      <span className="ps-task">{agent.task || agent.action}</span>
      <AgentRuntime compact model={agent.model} level={agent.level}/><Elapsed agent={agent}/>
      <span className="ps-state">{live && agent.percent!=null ? agent.percent+'%' : status}</span>
    </button>
    <div className="ps-foot">
      {agent.jobId && <button className="icon" title="查看任务输出" onClick={() => openTab({ kind: 'job', jobId: agent.jobId, title: id })}><Terminal/></button>}
      {live && <><button className="icon" title="补充指令" aria-expanded={edit} onClick={() => setEdit(!edit)}>{edit ? <X/> : <MessageSquarePlus/>}</button>
        <button className="icon ps-stop" title="停止子代理" disabled={sending} onClick={() => submit(true)}><Square/></button></>}
    </div>
    {edit && live && <form onSubmit={e => { e.preventDefault(); submit(false) }}>
      <input autoFocus placeholder={hint} aria-label={`向 ${id} 补充指令`} value={draft} disabled={sending} onChange={e => setDraft(e.target.value)} onKeyDown={e => {
        if (e.key === 'Escape') { e.stopPropagation(); setEdit(false) }
        if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return
        e.stopPropagation(); e.preventDefault()
        if (!e.repeat) submit(false, e.altKey ? 'steer' : behavior)
      }}/>
      <button className="icon" title={hint} disabled={!draft.trim() || sending}><ArrowUp/></button>
    </form>}
  </section>
})
export function PlanChip({phases, expanded, onToggle}) {
  const tasks=phases.flatMap(p=>p.tasks)
  const done=tasks.filter(t=>t.status==='completed').length
  const skipped=tasks.filter(t=>t.status==='abandoned').length
  const total=tasks.length-skipped
  const failed=tasks.filter(t=>t.status==='failed').length
  if(!tasks.length)return null
  return <button type="button" className="ps-chip" aria-expanded={expanded} title={expanded?'收起待办清单':'展开待办清单'} onClick={onToggle}>
    <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" opacity=".24"/><circle cx="8" cy="8" r="5.5" pathLength="100" strokeDasharray={100*done/(total||1)+' 100'} transform="rotate(-90 8 8)"/></svg>
    <span>{done}/{total} 步{skipped>0 ? ' · 跳过 '+skipped : ''}{failed>0 ? ' · 失败 '+failed : ''}</span>
  </button>
}
export function Plan({phases, history=false, cardOnly=false}) {
  const [expanded,setExpanded]=useState(!history)
  const tasks=phases.flatMap(p=>p.tasks)
  const done=tasks.filter(t=>t.status==='completed').length
  const skipped=tasks.filter(t=>t.status==='abandoned').length
  const total=tasks.length-skipped
  const failed=tasks.filter(t=>t.status==='failed').length
  if(!tasks.length || (history && !cardOnly && tasks.some(open)))return null
  if(cardOnly) return <div className="ps-plan ps-history"><Checklist phases={phases}/></div>
  return <div className={'ps-plan'+(history?' ps-history':' ps-live')}>
    {history && <button type="button" className="ps-chip" aria-expanded={expanded} title={expanded?'收起待办清单':'展开待办清单'} onClick={()=>setExpanded(!expanded)}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" opacity=".24"/><circle cx="8" cy="8" r="5.5" pathLength="100" strokeDasharray={100*done/(total||1)+' 100'} transform="rotate(-90 8 8)"/></svg>
      <span>{done}/{total} 步{skipped>0 ? ' · 跳过 '+skipped : ''}{failed>0 ? ' · 失败 '+failed : ''}</span><ChevronUp className="ps-fold"/>
    </button>}
    {(expanded || !history) && <Checklist phases={phases}/>}
  </div>
}
const Checklist = memo(function Checklist({ phases }) {
  const list = useRef(null)
  const current = phases.findIndex(phase => phase.tasks.some(t => t.status === 'in_progress'))
  const index = phases[current]?.tasks.findIndex(t => t.status === 'in_progress')
  useLayoutEffect(() => {
    const el = list.current, row = el.querySelector('[aria-current="step"]')
    if (row && (row.offsetTop < el.scrollTop || row.offsetTop + row.offsetHeight > el.scrollTop + el.clientHeight)) el.scrollTop = row.offsetTop - 30
  }, [current, index])
  return <div className="ps-list" tabIndex={0} ref={list} aria-label="待办清单">
    {phases.map(({ name, tasks }, i) => <section key={i}>
      {name && phases.length>1 && <div className="ps-phase"><strong>{name}</strong><span>{tasks.filter(t => t.status === 'completed').length} / {tasks.length}</span></div>}
      {tasks.map(({ content, status }, j) => {
        const Icon = taskIcons[status] || Circle
        return <div title={content} className="ps-item" key={j} data-status={status} aria-current={status === 'in_progress' ? 'step' : undefined}>
          <Icon aria-label={labels[status]}/><span>{content}</span>
        </div>
      })}
    </section>)}
  </div>
})

// Only work observed running in this view gets a completion delay. Each key
// expires independently, even while other agents keep sending progress.
function useRecentlyFinished(active) {
  const previous = useRef(active)
  const timers = useRef(new Map())
  const [recent, setRecent] = useState(() => new Set())
  useLayoutEffect(() => {
    const pending = timers.current
    let changed = false
    for (const [key, timer] of pending) {
      if (!active.has(key)) continue
      clearTimeout(timer)
      pending.delete(key)
      changed = true
    }
    for (const key of previous.current) {
      if (active.has(key)) continue
      pending.set(key, setTimeout(() => {
        pending.delete(key)
        setRecent(new Set(pending.keys()))
      }, 2000))
      changed = true
    }
    previous.current = active
    if (changed) setRecent(new Set(pending.keys()))
  }, [active])
  useLayoutEffect(() => {
    const pending = timers.current
    return () => {
      for (const timer of pending.values()) clearTimeout(timer)
      pending.clear()
    }
  }, [])
  return recent
}

export default function ProgressShelf({ session: { id }, sid, rpc, openTab, toast, store }) {
  const [history] = useState(() => restore(store.messages))
  const { agents, refresh, error } = useAgents(id, rpc)
  const jobs = useJobs(id)
  const [revision, setRevision] = useState(0)
  const prefKey='forge.runningExpanded.'+(sid||id)
  const [expanded, setExpanded] = useState(()=>localStorage.getItem(prefKey)==='true')
  useEffect(() => {
    return window.forge.on(e => {
      if (e.id !== id || e.type !== 'rpc') return
      const f = e.frame
      if (!['tool_execution_end', 'tool_execution_start', 'tool_execution_update'].includes(f.type)) return
      const tool = store.tools.get(f.toolCallId), name = f.toolName || tool?.toolName
      if (isTask(name)) {
        recordTasks(history.tasks, f.args || tool?.args, f.result || f.partialResult, tool?.started ?? Date.now())
        setRevision(n => n + 1)
      }
    })
  }, [id, sid, history, store])
  const work = useMemo(() => {
    const records = new Map(history.tasks)
    const outputs = []
    const owners = new Map()
    for (const [id, record] of records) if (record.jobId) owners.set(record.jobId, id)
    for (const agent of agents) records.set(agent.id, mergeDetail(records.get(agent.id), agent))
    for (const job of jobs.data || []) {
      const owner = owners.get(job.jobId) || job.jobId
      if (job.native && records.has(owner)) {
        const item = records.get(owner)
        if (running(job) && item.status && !running(item)) outputs.push(job)
        else records.set(owner, { ...item, status: item.status || job.status, jobId: job.jobId, percent: job.percent })
      } else outputs.push(job)
    }
    const active = new Set()
    for (const [id, item] of records) if (running(item)) active.add(`agent:${id}`)
    for (const job of outputs) if (running(job)) active.add(`job:${job.jobId}`)
    return { records, outputs, active }
  }, [history, revision, agents, jobs.data])
  const recent = useRecentlyFinished(work.active)
  const { cards, outputs, active, background } = useMemo(() => {
    const cards = [], outputs = []
    for (const [id, item] of work.records) {
      if (running(item) || recent.has(`agent:${id}`)) cards.push({ ...item, id })
    }
    for (const job of work.outputs) {
      if (running(job) || recent.has(`job:${job.jobId}`)) outputs.push(job)
    }
    cards.sort((a, b) => Number(running(b)) - Number(running(a)))
    return { cards, outputs, active: cards.filter(running).length, background: outputs.filter(running).length }
  }, [work, recent])
  const hasJobs=!!(cards.length || outputs.length)
  const toggle = () => {
    localStorage.setItem(prefKey,String(!expanded))
    setExpanded(!expanded)
  }
  return <>
    {hasJobs && <section className="ps-shelf" aria-label="执行进度" data-live={active+background>0}>
      <button className="ps-summary" aria-expanded={expanded} title={expanded?'收起执行进度':'展开执行进度'} onClick={toggle}>
        {!!cards.length && <span><Bot/>{active || cards.length} 个子代理{active?'运行中':'已结束'}</span>}
        {!!outputs.length && <span><Terminal/>{background || outputs.length} 个后台任务{background?'运行中':'已结束'}</span>}
        <ChevronUp className="ps-fold"/>
      </button>
      {expanded && <div className="ps-agents" aria-label="子代理和后台任务">
        {cards.map(agent => <AgentCard key={agent.id} {...{ agent, rpc, toast, openTab, refresh }}/>)}
        {outputs.map(job => <button className="ps-job" key={job.jobId} title={job.title} onClick={() => openTab({ kind: 'job', jobId: job.jobId, title: job.title })}>
          <Terminal/><strong>{job.title}</strong><span data-status={job.status}>{running(job) && job.percent != null ? `${job.percent}%` : labels[job.status] || job.status}</span><ArrowUpRight/>
        </button>)}
        {(error || jobs.error) && <button className="ps-retry" title={error || jobs.error} onClick={() => { refresh(); jobs.refresh() }}><CircleAlert/>重新获取进度</button>}
      </div>}
    </section>}
  </>
}
