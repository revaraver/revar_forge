import {confirmAction} from './confirmAction.js'
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, Bot, ChevronDown, ChevronUp, CircleAlert, GitFork, MessageSquarePlus, Pause, Play, Plus, RefreshCw, Settings2, Square } from 'lucide-react'
import { running as active, problem, counts, agentList, agentRuntime, effortLabels, mergeWorkers } from './agentStatus.mjs'
import './fuse-shelf.css'

const strategies = { auto: '自动', solo: '独立执行', direct: '直派子代理', single: '单指挥官', multi: '多指挥官' }
const statuses = {
  inactive: '已结束', starting: '启动中', started: '已启动', running: '运行中', recovering: '恢复中', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断',
  pending: '等待中', in_progress: '进行中', paused: '已暂停', parked: '已挂起', idle: '空闲', error: '出错', aborted: '已停止', stopped: '已停止', done: '已完成'
}
const money = value => `$${value.toFixed(4)}`
const runningCount = (count, limit) => limit == null ? String(count) : `${count}/${limit}`
const modelName = model => typeof model === 'string' ? model : [model?.provider, model?.id].filter(Boolean).join('/')
const unsupported = '当前后台不支持 Fuse。请等任务和终端结束后，在「运行状态」中关闭空闲后台，再重新打开 revar_forge。'
function errorText(err) {
  const message = err?.message || String(err)
  return /未知操作|unknown (method|operation)|no handler registered/i.test(message) ? unsupported : message
}

function useFuse({id,cwd}, sid, toast, onInspect, ensure) {
  const [state, setState] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const refresh = useRef(null)
  const pending = useRef(false)
  const callbacks = useRef(null)
  callbacks.current = { toast, onInspect, ensure }
  useEffect(() => {
    let disposed = false, reading = false, dirty = false, timer
    // Query the same OMP registry as the captain view on attach and lifecycle
    // changes. Token and cost updates reuse the last roster for that ticket.
    const cache = new Map(), invalid = new Set()
    async function withRoster(group) {
      if (!active(group) && !group.workers.some(active)) { cache.delete(group.id); return group }
      const key = JSON.stringify([group.ticket,group.workers.map(worker=>[worker.id,worker.status])])
      let roster = cache.get(group.id)
      if (invalid.delete(group.id) || roster?.key !== key) {
        try {
          const list = agentList(await window.forge.call('rpc',{id:group.id,cmd:{type:'get_subagents'}}))
          if (list) {
            roster = {key,list}
            cache.set(group.id,roster)
          }
        } catch { /* A starting or reconnecting captain may not have a registry yet. */ }
      }
      return {...group,workers:mergeWorkers(group.workers,roster?.key === key ? roster.list : null)}
    }
    // Coalesce bursts without postponing the next snapshot during a long stream.
    function schedule() {
      if (reading) dirty = true
      else timer ??= setTimeout(read, 150)
    }
    async function read() {
      timer = undefined
      reading = true
      dirty = false
      try {
        const next = await window.forge.call('fuseState', { id, cwd, sid })
        if (!next) throw Error(unsupported)
        if (next.role === 'root') next.groups = await Promise.all(next.groups.map(withRoster))
        if (!disposed) { setState(next); setError('') }
      } catch (err) {
        if (!disposed) setError(errorText(err))
      } finally {
        reading = false
        if (!disposed && dirty) schedule()
      }
    }
    refresh.current = schedule
    const off = window.forge.on(event => {
      if (event.type === 'fuse' && event.id === id) schedule()
      if (event.type === 'rpc' && cache.has(event.id) && ['subagent_lifecycle','session_settled'].includes(event.frame.type)) {
        invalid.add(event.id); schedule()
      }
    })
    window.addEventListener('forge:fuse-saved', schedule)
    timer = setTimeout(read, 0)
    return () => { disposed = true; clearTimeout(timer); refresh.current = null; off(); window.removeEventListener('forge:fuse-saved', schedule) }
  }, [id,cwd,sid])

  const control = useCallback(async (action, group, params, agentId) => {
    if (pending.current) return false
    pending.current = true
    setBusy(true)
    const schedule = refresh.current
    try {
      if (action === 'inspect' && group.persisted && !agentId) {
        await callbacks.current.onInspect(group)
        return true
      }
      await callbacks.current.ensure()
      await window.forge.call('fuseControl', { id, action, ...(group && { captainId: group.id }), ...params })
      if (schedule !== refresh.current) return false
      if (action === 'inspect') await callbacks.current.onInspect(group, agentId)
      return true
    } catch (err) {
      if (schedule === refresh.current) callbacks.current.toast(errorText(err))
      return false
    } finally {
      pending.current = false
      setBusy(false)
      if (schedule && schedule === refresh.current && action !== 'inspect') schedule()
    }
  }, [id])
  return { state, error, refresh, busy, control }
}

function Assignment({ group, busy, blocked, control, close }) {
  const [text, setText] = useState('')
  const [name, setName] = useState('')
  const invalid = busy || !!blocked || !text.trim() || (!group && !name.trim())
  async function submit(event) {
    event.preventDefault()
    if (invalid) return
    const sent = group ? await control('steer', group, { message: text.trim() })
      : await control('dispatch', null, { name: name.trim(), task: text.trim() })
    if (sent) close()
  }
  return <form className="fuse-assignment" onSubmit={submit} onKeyDown={event => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') { event.stopPropagation(); if (!busy) close() }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); event.currentTarget.requestSubmit() }
  }}>
    {!group && <input autoFocus required maxLength={60} value={name} disabled={busy} aria-label="二级指挥官名称" placeholder="二级指挥官名称（同名会复用原会话）" onChange={e => setName(e.target.value)}/>}
    <textarea autoFocus={!!group} required maxLength={16000} rows={2} value={text} disabled={busy} aria-label={group ? '干预消息' : '派单任务'} placeholder={group ? `向 ${group.name || group.id} 发送补充指令` : '描述交给二级指挥官的任务'} onChange={e => setText(e.target.value)}/>
    <div className="fuse-actions"><button type="button" disabled={busy} onClick={close}>取消</button>
      <button type="submit" title={blocked || 'Ctrl + Enter'} disabled={invalid}>{group ? '发送干预' : '确认派单'}</button>
    </div>
  </form>
}

function Status({ item }) {
  return <span className="fuse-status" data-active={active(item)} data-problem={problem(item)}>{statuses[item.status] || item.status || '历史记录'}</span>
}

const autonomyLabel = { execute:'执行型', manage:'管理型', lead:'负责型', strict:'严格执行', implement:'自主实现', own:'独立负责' }
const tierLabel = { high:'高智', low:'低智' }
const deliveryLabel = { report:'仅交报告', files:'二级亲自写入', workers:'三级执行' }
function roleLabel(profile) {
  return [tierLabel[profile?.tier], deliveryLabel[profile?.delivery], profile?.role, autonomyLabel[profile?.autonomy]].filter(Boolean).join(' · ')
}
function effortText(actual, requested) {
  const request = requested && requested !== actual ? `请求 ${effortLabels[requested] || requested}` : ''
  if (!actual) return request
  return `实际 ${effortLabels[actual] || actual}${request ? `（${request}）` : ''}`
}
function Member({worker,group,busy,control}) {
  const {model, level} = agentRuntime(worker)
  const actual = worker.progress?.resolvedThinkingLevel || worker.resolvedThinkingLevel
  const effort = effortText(actual, worker.level || worker.thinkingLevel || level)
  return <button className="fuse-worker" disabled={busy}
    title={[`查看三级会话 · ${worker.id}`, roleLabel(worker.profile), model, effort, worker.task].filter(Boolean).join('\n')}
    onClick={() => control('inspect', group, null, worker.id)}>
    <Bot/><strong>{worker.id}</strong><span className="fuse-task">{[effort,worker.agent==='scout' && '只读核查',roleLabel(worker.profile),worker.task || model].filter(Boolean).join(' · ')}</span><Status item={worker}/><ArrowUpRight/>
  </button>
}

const Captain = memo(function Captain({ group, busy, control, blocked }) {
  const [folded, setFolded] = useState(null)
  const live = group.workers.filter(active)
  const past = group.workers.filter(worker => !active(worker))
  const collapsed = folded ?? (!active(group) && !live.length && !problem(group))
  const [steering, setSteering] = useState(false)
  const name = group.name || group.id
  const files = group.profile?.files
  const model = [roleLabel(group.profile), effortText(group.effectiveLevel, group.level), modelName(group.model)].filter(Boolean).join(' · ')
  return <article className="fuse-captain" aria-label={`二级指挥官 ${name}`}>
    <div className="fuse-row">
      <button className="icon fuse-fold" aria-expanded={!collapsed} title={collapsed ? '展开二级任务' : '收起二级任务'} onClick={() => setFolded(!collapsed)}><ChevronDown/></button>
      <button className="fuse-link" disabled={busy} title={`查看二级会话 · ${name}`} onClick={() => control('inspect', group)}>
        <strong>{name}</strong><ArrowUpRight/>
      </button>
      <Status item={group}/>
      {group.delivery && <span className={group.delivery==='failed'?'fuse-warning':'fuse-mode'}>{{queued:'待上报',accepted:'已送入一级',failed:'上报未确认'}[group.delivery]}</span>}
      {typeof group.cost === 'number' && <span className="fuse-cost">{money(group.cost)}</span>}
      {(active(group) || live.length > 0) && <>
        {active(group) && <button className="icon" title={`干预 ${name}`} aria-expanded={steering && !collapsed} disabled={busy} onClick={() => { setFolded(false); setSteering(collapsed || !steering) }}><MessageSquarePlus/></button>}
        <button className="icon fuse-stop" title={`停止 ${name}`} disabled={busy} onClick={() => control('stop', group)}><Square/></button>
      </>}
      {['interrupted', 'failed', 'cancelled'].includes(group.status) && <button disabled={busy || !!blocked} title={blocked || `恢复 ${name}`} onClick={() => control('resume', group)}><Play/>恢复</button>}
    </div>
    {!collapsed && <div className="fuse-branch">
      {model && <div className="fuse-model" title={model}>{model}</div>}
      {Array.isArray(files) && files.length > 0 && <div className="fuse-description">授权文件（{files.length}）{'\n'}{files.join('\n')}</div>}
      {group.profile?.prompt && <details><summary>本单角色指令</summary><div className="fuse-description">{group.profile.prompt}</div></details>}
      {group.task && <div className="fuse-description">{group.task}</div>}
      {group.error && group.status !== 'cancelled' && <div className="fuse-description fuse-warning">{group.error}</div>}
      {group.summary && <details><summary>{active(group) ? '待核实的工作记录' : '二级报告'}</summary><div className="fuse-description">{group.summary}</div></details>}
      {steering && active(group) && <Assignment {...{group, busy, control}} close={() => setSteering(false)}/>}
      {live.map(worker => <Member key={worker.id} {...{worker,group,busy,control}}/>)}
      {past.length > 0 && <details>
        <summary>已结束的三级 · {past.length}</summary>
        {past.map(worker => <Member key={worker.id} {...{worker,group,busy,control}}/>)}
      </details>}
    </div>}
  </article>
})

export default function FuseShelf({ session, sid, toast, host, onInspect, ensure }) {
  const { state, error, refresh, busy, control } = useFuse(session, sid, toast, onInspect, ensure)
  const [expanded, setExpanded] = useState(false)
  const [dispatching, setDispatching] = useState(false)
  const groups = state?.groups
  const stats = useMemo(() => groups && counts(groups), [groups])
  function settings() {
    window.dispatchEvent(new CustomEvent('forge:fuse-settings', { detail: { session: { ...session, sid: sid || session.sid } } }))
  }
  if (state?.role === 'captain' || (!state && !error)) return null
  if (!state?.enabled) return host && createPortal(
    <button className="fuse-entry" title={error || 'Fuse · 打开编排设置'} aria-label="Fuse 设置" onClick={() => {
      if (error && error !== unsupported) { toast(error); refresh.current() }
      else settings()
    }}><GitFork/><span>Fuse</span></button>, host)

  const { strategy, paused, cost, budget, maxCaptains, maxWorkers } = state
  const captains = runningCount(stats.captains, maxCaptains)
  const workers = runningCount(stats.workers, maxWorkers)
  const history = `历史（已结束） · 二级 ${groups.length - stats.captains} · 三级 ${stats.total - stats.workers}`
  const overBudget = budget > 0 && cost >= budget
  const fee = `${money(cost)}${budget > 0 ? ` / ${money(budget)}` : ''}`
  const mode = paused ? '已暂停' : strategies[strategy] || strategy
  const blocked = paused ? '请先继续调度' : overBudget ? '已达到费用上限' : ['solo', 'direct'].includes(strategy) ? '当前策略未启用二级调度' : ''
  return <section className="fuse-shelf" aria-label="Fuse 编排">
    <div className="fuse-row">
      <button className="fuse-summary" aria-expanded={expanded} title={`${mode} · 运行中 二级 ${captains} · 三级 ${workers}\n${history}\n费用 ${fee}`} onClick={() => setExpanded(!expanded)}>
        <GitFork/><strong>Fuse</strong><span className={paused ? 'fuse-warning' : 'fuse-mode'}>{mode}</span>
        <span>运行中</span><span>二级 {captains}</span><span>三级 {workers}</span>
        {!!stats.errors && <span className="fuse-warning"><CircleAlert/>{stats.errors}</span>}
        {error && <CircleAlert className="fuse-warning"/>}
        <span className={'fuse-cost' + (overBudget ? ' fuse-warning' : '')}>{fee}</span><ChevronUp/>
      </button>
      <button className="icon" title="Fuse 设置" onClick={settings}><Settings2/></button>
    </div>
    {expanded && <div className="fuse-panel">
      {error && <button className="fuse-warning" title={error} onClick={() => refresh.current()}><RefreshCw/>重新读取 Fuse 状态</button>}
      <div className="fuse-actions">
        <span>{history}</span>
        <span className={overBudget ? 'fuse-warning' : ''}>{overBudget ? '已达到预算' : '费用'} {fee}</span>
        <button disabled={busy || !!blocked} aria-expanded={dispatching} title={blocked || '派单给二级指挥官'} onClick={() => setDispatching(!dispatching)}><Plus/>派单</button>
        <button disabled={busy} title={paused ? '继续派单和上报' : '暂停新派单和上报，进行中的任务继续执行'} onClick={() => control(paused ? 'unpause' : 'pause')}>{paused ? <><Play/>继续调度</> : <><Pause/>暂停调度</>}</button>
        {!!(stats.captains || stats.workers) && <button className="fuse-stop" disabled={busy} onClick={async () => {
          if (await confirmAction('全部停止','停止当前会话下所有二级指挥官及其三级任务？')) control('stopAll')
        }}><Square/>全部停止</button>}
      </div>
      {dispatching && <Assignment {...{busy, blocked, control}} close={() => setDispatching(false)}/>}
      {!groups.length && !dispatching && <div className="fuse-empty">{blocked || '暂无二级任务'}</div>}
      {groups.map(group => <Captain key={group.id} {...{group, busy, control, blocked}}/>)}
    </div>}
  </section>
}
