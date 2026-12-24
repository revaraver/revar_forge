import {confirmAction} from './confirmAction.js'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity, Bot, Check, ChevronRight, ChevronsDownUp, GitBranch,
  GitFork, List, Square, Terminal, User, Wrench, X
} from 'lucide-react'
import { Empty, Icon, Pending, Refresh, useFollow, useResource, ContextBreakdown } from './PanelTools.jsx'

function rpc(id, type, params) {
  return window.forge.call('rpc', { id, cmd: { type, ...params } })
}
const sessionUpdate = (event, id) => event.id === id && (event.type === 'worker' || event.type === 'reload' ||
  (event.type === 'rpc' && ['agent_end', 'session_settled', 'session_info_update', 'manual_compaction_end', 'auto_compaction_end'].includes(event.frame.type)))
const number = n => n?.toLocaleString('zh-CN') ?? '—'
const badges = {
  running: '运行中', completed: '已完成', done: '已完成', success: '成功', failed: '失败', error: '错误',
  aborted: '已停止', cancelled: '已取消', idle: '空闲', pending: '等待中', paused: '已暂停', stopped: '已停止',
  in_progress: '进行中', parked: '已挂起', abandoned: '已放弃', finished: '已完成'
}
export function Badge({ status }) {
  if (!status) return null
  return <span className="op-status" data-status={status}>{badges[status] || status}</span>
}

export function Context({ session: { id }, toast }) {
  const resource = useResource(id, async () => {
    const [state, stats] = await Promise.all([rpc(id, 'get_state'), rpc(id, 'get_session_stats')])
    return { state, stats }
  }, event => sessionUpdate(event, id) || (event.id === id && event.type === 'rpc' &&
    ['turn_end', 'agent_start', 'manual_compaction_start', 'auto_compaction_start', 'model_change', 'config_update'].includes(event.frame.type)))
  const [instructions, setInstructions] = useState('')
  const [pending, setPending] = useState(false)
  async function compact() {
    setPending(true)
    try {
      await rpc(id, 'compact', { customInstructions: instructions.trim() || undefined })
      setInstructions('')
    } catch (error) { toast(error.message) }
    finally { setPending(false); resource.refresh() }
  }
  if (!resource.data) return <Pending resource={resource} />
  const { state, stats } = resource.data
  const { contextUsage: usage, model, thinkingLevel, isCompacting, isStreaming } = state
  const tokens = stats.tokens || {}
  const percent = usage?.percent ?? (usage?.contextWindow && usage.tokens != null ? 100 * usage.tokens / usage.contextWindow : null)
  const details = [
    ['当前模型', model && [model.provider, model.id].filter(Boolean).join('/')], ['思考强度', thinkingLevel],
    ['输出速度', state.tokensPerSecond != null && `${number(state.tokensPerSecond)} tokens/s`],
    ['消息', number(stats.totalMessages ?? state.messageCount)], ['工具调用', stats.toolCalls],
    ['累计输入', tokens.input], ['累计输出', tokens.output], ['缓存读取', tokens.cacheRead], ['缓存写入', tokens.cacheWrite],
    ['累计用量', tokens.total], ['累计费用', typeof stats.cost === 'number' && `$${stats.cost.toFixed(4)}`],
    ['自动压缩', state.autoCompactionEnabled == null ? null : state.autoCompactionEnabled ? '开启' : '关闭']
  ]
  return <>
    <div className="op-bar"><strong className="op-grow">上下文</strong><Badge status={isStreaming ? 'running' : 'idle'} /><Refresh resource={resource} /></div>
    <div className="op-scroll op-stat">
      <div className="op-line"><strong>窗口占用</strong><span>{percent == null ? '暂无统计' : `${Number(percent.toFixed(2))}%`}</span></div>
      {percent != null && <progress max="100" value={percent} />}
      {usage && <div className="op-dim">{number(usage.tokens)} / {number(usage.contextWindow)} tokens</div>}
      <ContextBreakdown id={id} state={state} stats={stats} />
      <dl>{details.map(([name, value]) => value != null && value !== false && <div key={name}><dt>{name}</dt><dd>{number(value)}</dd></div>)}</dl>
      <label>手动压缩<textarea value={instructions} disabled={pending || isCompacting} onChange={e => setInstructions(e.target.value)}
        placeholder="希望摘要保留哪些信息？（可选）" rows={3} /></label>
      <div className="op-line"><span className="op-dim">{isStreaming ? '等待当前回复完成' : '使用当前模型生成摘要'}</span>
        <button className="op-action" onClick={compact} disabled={pending || isCompacting || isStreaming || !state.messageCount}>
          <ChevronsDownUp size={15} />{pending || isCompacting ? '正在压缩…' : '压缩上下文'}
        </button>
      </div>
    </div>
  </>
}

const roles = { user: '用户', assistant: '助手', toolResult: '工具', bashExecution: '终端', custom: '扩展', branchSummary: '分支摘要', compactionSummary: '压缩摘要' }
const entryNames = { compaction: '压缩摘要', branch_summary: '分支摘要', model_change: '切换模型', thinking_level_change: '思考强度', session_info: '会话信息', label: '标签', model_usage: '模型用量', custom_message: '扩展消息' }
function messageText(message, limit) {
  if (!message) return ''
  if (typeof message.content === 'string') return message.content.slice(0, limit)
  const lines = []
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part.type === 'text') lines.push(part.text)
      else if (part.type === 'toolCall') lines.push(part.name)
      else if (part.type === 'image') lines.push('［图片］')
      if (lines.length) break
    }
  }
  return (lines.join('\n') || message.errorMessage || message.summary || message.command || message.toolName || '').slice(0, limit)
}

function projectTree({ tree, leafId }) {
  const stack = [], rows = [], parents = new Map(), ancestors = new Set()
  function push(nodes, depth) {
    for (let i = nodes.length - 1; i >= 0; i--) stack.push({ node: nodes[i], depth, branch: nodes.length > 1 })
  }
  push(tree, 0)
  while (stack.length) {
    const { node, depth, branch } = stack.pop()
    const { entry, children, label } = node
    const { message, type, id } = entry
    parents.set(id, entry.parentId)
    const role = message?.role
    const title = label || messageText(message, 240) || entry.summary?.slice(0, 240) || entryNames[type] || roles[role] || type
    const important = label || branch || children.length !== 1 || leafId === id || ['user', 'assistant'].includes(role) || ['compaction', 'branch_summary'].includes(type)
    rows.push({ id, role, title, type, depth, branch, important })
    push(children, depth + (children.length > 1 ? 1 : 0))
  }
  for (let id = leafId; id; id = parents.get(id)) ancestors.add(id)
  return { rows, ancestors }
}

export function Tree({ session: { id }, toast }) {
  const resource = useResource(id, () => rpc(id, 'get_tree'), event => sessionUpdate(event, id))
  const projection = useMemo(() => resource.data && projectTree(resource.data), [resource.data])
  const [all, setAll] = useState(false)
  const [target, setTarget] = useState(null)
  const [busy, setBusy] = useState(false)
  const [editor, setEditor] = useState('')
  const leaf = useRef(null)
  const leafId = resource.data?.leafId
  useEffect(() => { leaf.current?.scrollIntoView({ block: 'nearest' }) }, [leafId])
  async function go() {
    setBusy(true)
    try {
      const result = await rpc(id, 'navigate_tree', { entryId: target.id })
      if (result.cancelled) { toast('已取消切换分支'); return }
      setEditor(result.editorText || '')
      setTarget(null)
      window.forge.emit({ type: 'reload', id })
      resource.refresh()
    } catch (error) { toast(error.message) }
    finally { setBusy(false) }
  }
  if (!projection) return <Pending resource={resource} />
  return <>
    <div className="op-bar"><strong className="op-grow">会话分支</strong>
      <button className="op-action" aria-pressed={all} onClick={() => setAll(!all)}><List size={14} />全部节点</button>
      <Refresh resource={resource} />
    </div>
    <div className="op-scroll op-tree">{projection.rows.map(row => {
      if (!all && !row.important) return null
      const Glyph = row.branch ? GitFork : row.role === 'user' ? User : row.role === 'assistant' ? Bot : row.role === 'toolResult' ? Wrench : GitBranch
      const active = row.id === leafId
      return <button key={row.id} className="op-item" style={{ paddingLeft: 12 + 14 * Math.min(row.depth, 10) }}
        data-ancestor={projection.ancestors.has(row.id)} ref={active ? leaf : null} aria-current={active} aria-pressed={target?.id === row.id}
        title={`${roles[row.role] || row.type} · ${row.id}\n${row.title}`} disabled={busy} onClick={() => setTarget(row)}>
        <Glyph size={15} /><span className="op-cut op-grow">{row.title}</span>{active && <span className="op-status">当前</span>}
      </button>
    })}{!projection.rows.length && <Empty icon={GitBranch}>会话尚无节点</Empty>}</div>
    {target ? <div className="op-footer">
      <strong className="op-cut">{target.title}</strong>
      <div className="op-dim">{target.role === 'user' ? '回到这条消息之前，并保留原文供复制。' : '切换到此节点继续对话，原分支会保留。'}</div>
      <div className="op-end"><button className="op-action" disabled={busy} onClick={() => setTarget(null)}>取消</button>
        <button autoFocus className="primary" disabled={busy} onClick={go}>{busy ? '切换中…' : '前往节点'}</button></div>
    </div> : editor && <div className="op-footer"><div className="op-line">原始消息<Icon icon={X} title="关闭" onClick={() => setEditor('')} /></div>
      <textarea readOnly value={editor} onFocus={e => e.target.select()} rows={4} />
      <button className="op-action" onClick={() => navigator.clipboard.writeText(editor).then(() => toast('已复制原文'), error => toast(error.message))}>复制原文</button>
    </div>}
  </>
}

function agentKey(agent) { return agent.subagentId ?? agent.id }

export function Agent({ session: { id }, openTab, childConversationId }) {
  const resource = useResource(id, async () => {
    const data = await rpc(id, 'get_subagents')
    return Array.isArray(data) ? data : data.subagents
  }, event => sessionUpdate(event, id) || (event.id === id && event.type === 'rpc' && event.frame.type === 'subagent_lifecycle'))
  if (!resource.data) return <Pending resource={resource} />
  return <><div className="op-bar"><strong className="op-grow">子代理 · {resource.data.length}</strong><Refresh resource={resource} /></div>
    <div className="op-scroll">{resource.data.map(item => {
      const key = agentKey(item)
      return <button key={key} className="op-item op-task" data-agent-id={key} aria-current={key === childConversationId} onClick={() => openTab({ kind: 'agent', agentId: key, title: key })}>
        <Bot size={16} /><div className="op-grow"><strong className="op-cut">{key}</strong><span className="op-dim op-cut">{[item.description, item.task, item.agent].find(value => typeof value === 'string')}</span></div>
        <Badge status={item.status} /><ChevronRight size={14} />
      </button>
    })}{!resource.data.length && <Empty icon={Bot}>本次会话还没有子代理</Empty>}</div>
  </>
}

export function Jobs({ session: { id }, tab, openTab, toast }) {
  async function cancel(jobId) {
    if (!await confirmAction('停止任务','停止这项 OMP 后台任务？')) return
    try { await window.forge.call('cancelJob', {id,jobId}) } catch(e) { toast(e.message) }
  }
  const resource = useResource(id, () => window.forge.call('jobs', { id, summary: !tab.jobId }), event => event.type === 'jobs' && event.id === id)
  const job = resource.data?.find(item => item.jobId === tab.jobId)
  const follow = useFollow(job?.text)
  if (!resource.data) return <Pending resource={resource} />
  return <>
    <div className="op-bar"><strong className="op-grow op-cut" title={job?.title}>{job?.title || '后台任务'}</strong>
      {job?.native && job.status==='running' && <Icon icon={Square} title="停止后台任务" onClick={()=>cancel(job.jobId)}/>}
      {job?.percent!=null && <small>{job.percent}%</small>}<Badge status={job?.status} /><Refresh resource={resource} />
    </div>
    {tab.jobId ? <div className="op-scroll" {...follow}>
      {job?.text ? <pre className="op-code op-wrap">{job.text}</pre> : <Empty icon={Terminal}>{job ? '暂无输出' : '找不到该任务的实时记录'}</Empty>}
    </div> : <div className="op-scroll">
      {resource.data.map(item => <button key={item.jobId} className="op-item op-task" onClick={() => openTab({ kind: 'job', jobId: item.jobId, title: item.title })}>
        <Activity size={16} /><div className="op-grow"><strong className="op-cut">{item.title}</strong><span className="op-cut op-dim">{item.jobId}</span></div>
        <Badge status={item.status} /><ChevronRight size={14} />
      </button>)}
      {!resource.data.length && <Empty icon={Check}>本次会话暂无后台任务</Empty>}
    </div>}
  </>
}
