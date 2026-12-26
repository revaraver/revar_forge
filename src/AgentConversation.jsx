import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowLeft, ArrowUp, Bot, LoaderCircle, RefreshCw, Square } from 'lucide-react'
import { createPortal } from 'react-dom'
import { agentRuntime } from './agentStatus.mjs'
import { Timeline, useTimeline, TimelineToolbar } from './ChatTimeline.jsx'
import { messageText, useChatLinks } from './ChatMessage.jsx'
import { Queue } from './ChatComposer.jsx'
import { human, visible } from './timelineModel.js'
import { confirmAction } from './confirmAction.js'
import { ReferenceDirectory } from './ReferenceLinks.jsx'
import { applyMessageFrame, updateTool } from './timelineFrames.js'
import { finishSteps } from './stepTiming.js'
import { Badge } from './PanelLive.jsx'
import { useResource } from './PanelTools.jsx'
import { running, useAgents, AgentRuntime } from './ProgressShelf.jsx'
import './agent-conversation.css'

// Separate scroll positions and bookmarks, even when two parents use the same agent name.
export const agentPrefix = id => `agent:${id}:`

function createStore() {
  return {
    messages: [], saved: 0, offset: 0, tail: [], structure: 0,
    tools: new Map(), steps: new Map(), finished: new Map(), pending: []
  }
}

function sameMessage(a, b) {
  if (a.role !== b.role) return false
  if (a.toolCallId && b.toolCallId) return a.toolCallId === b.toolCallId
  if (a.id && b.id) return a.id === b.id
  if (a.timestamp && b.timestamp) {
    if (a.timestamp !== b.timestamp) return false
    if (a.role !== 'user') return true
    return a.attribution === b.attribution && messageText(a) === messageText(b)
  }
  if (typeof a.content === 'string') return a.content === b.content
  return Array.isArray(a.content) && a.content.length === b.content?.length && JSON.stringify(a.content) === JSON.stringify(b.content)
}

// A message_end can precede the journal write. Keep its last frame visible until
// the corresponding record arrives, including during the initial history read.
function appendHistory(store, data) {
  const reset = data.reset && store.offset > 0
  if (reset) store.runtime = {}
  for (const entry of data.entries || []) {
    if (entry.type === 'model_change') store.runtime = agentRuntime(entry)
    if (entry.type === 'thinking_level_change') store.runtime = {...store.runtime,level:entry.thinkingLevel || entry.configured}
    if (entry.type === 'custom' && entry.customType === 'forge-child-effort') store.runtime = {...store.runtime,level:entry.data?.level}
  }
  store.offset = data.nextByte
  if (!reset && !data.messages.length) return
  const { messages, tail } = store
  if (reset) {
    store.saved = 0
    tail.length = 0
    store.steps.clear()
    store.tools.clear()
  }
  if (!store.saved && !tail.length && !store.tools.size) {
    store.messages = data.messages
    store.saved = data.messages.length
    store.structure++
    return
  }
  messages.length = store.saved
  for (const message of data.messages) {
    const index = tail.findIndex(item => sameMessage(item.message, message))
    if (index !== -1) tail.splice(index, 1)
    messages.push(message)
    if (message.role === 'toolResult') {
      store.steps.delete(message.toolCallId)
      store.tools.delete(message.toolCallId)
    }
  }
  store.saved = messages.length
  for (const item of tail) messages.push(item.message)
  store.structure++
}

function updateMessage(store, step) {
  const { message, messageId, type } = step
  if (!message) return
  const { messages, tail } = store
  // A history read can already contain the user turn before its start frame
  // arrives. Do not add a second live copy, even if a reply now follows it.
  if (message.role === 'user' && (message.id || message.timestamp)) {
    for (let i = store.saved - 1; i >= 0; i--) {
      if (sameMessage(messages[i], message)) return
    }
  }
  let index = tail.findIndex(item => !item.ended && item.id === messageId && item.message.role === message.role)
  if (index < 0) {
    const last = messages.at(-1)
    if (last && !tail.length && type !== 'message_start' && sameMessage(last, message)) {
      applyMessageFrame(store, step, messages.length - 1)
      return
    }
    index = tail.length
  }
  tail[index] = { id: messageId, message, ended: type === 'message_end' }
  applyMessageFrame(store, step, store.saved + index)
}

function useTranscript(parentId, agentId, rpc) {
  const [store] = useState(createStore)
  const [version, paint] = useState(0)
  const [queueVersion, reloadQueue] = useState(0)
  const frame = useRef(null)
  const container = useRef(null)
  const subscription = useRef(null)
  useEffect(() => () => cancelAnimationFrame(frame.current), [])
  useEffect(() => {
    const node = container.current
    const token = crypto.randomUUID()
    let active = false, initial = true
    function setActive(next) {
      if (active === next) return
      active = next
      const pending = window.forge.call('agentView', { id: parentId, token, active })
        .catch(error => console.warn('无法更新子代理视图', error.message))
      subscription.current = active ? pending : null
      if (active && !initial) refresh()
    }
    // Pop-out dock tabs remain mounted when hidden. Catch up from the journal
    // after resubscribing, including messages written while another tab was open.
    const sync = () => setActive(!document.hidden && node.checkVisibility())
    sync()
    initial = false
    const observer = new ResizeObserver(sync)
    observer.observe(node)
    document.addEventListener('visibilitychange', sync)
    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', sync)
      setActive(false)
    }
  }, [parentId, agentId])
  const history = useResource(agentId, async () => {
    const pending = subscription.current
    if (pending) await pending
    if (pending !== subscription.current) return store
    const data = await rpc('get_subagent_messages', { subagentId: agentId, fromByte: store.offset })
    appendHistory(store, data)
    return store
  }, event => {
    if (event.type !== 'rpc' || event.id !== parentId) return false
    const f = event.frame
    if (!f.type.startsWith('subagent_') || (f.subagentId ?? f.id) !== agentId) return false
    const step = f.event
    if (f.type === 'subagent_lifecycle' || step?.type === 'agent_end') {
      if (step?.type === 'agent_end' || !running(f)) {
        finishSteps(store)
        store.structure++
      }
      return true
    }
    // A queue drain can reach the journal without a user message_end frame.
    // useResource coalesces these reads with the normal stream updates.
    if (step?.type === 'queue_update' || step?.type === 'turn_end') return true
    if (!step) return false
    switch (step.type) {
      case 'message_start': case 'message_update': case 'message_end': updateMessage(store, step); break
      case 'tool_execution_start': case 'tool_execution_update': case 'tool_stream_update': case 'tool_execution_end': updateTool(store, step); break
      default: return false
    }
    frame.current ??= requestAnimationFrame(() => { frame.current = null; paint(v => v + 1) })
    return step.type === 'message_end'
  })
  function refresh() {
    history.refresh()
    reloadQueue(v => v + 1)
  }
  return { store, history, version, container, queueVersion, refresh }
}

const defaultAction = () => localStorage.getItem('forge.queue') === 'steer' ? 'steer' : 'followUp'
const validQueue = data => Array.isArray(data?.steering) && Array.isArray(data?.followUp)
const copies = (queue, type, message) => queue?.[type].filter(text => text === message).length || 0

function queueError(error) {
  const text = error.message || String(error)
  const unsupported = /unknown (?:rpc )?(?:command|method|operation|action|forge_subagent_queue)|not supported|unsupported|not implemented|未知(?:命令|操作|指令)|不支持|未实现/i.test(text)
  return { unsupported, text: unsupported ? '当前后台不支持子代理消息队列。请等任务结束后，在「运行状态」中完整重启 Forge。' : text }
}

function useAgentQueue(parentId, agentId, rpc, queueVersion) {
  const [queue, setQueue] = useState(null)
  const [error, setError] = useState(null)
  const [preview, setPreview] = useState(null)
  const current = useRef(null)
  const pending = useRef(null)
  const revision = useRef(0)
  const publish = useCallback(data => {
    current.current = data
    setQueue(data)
  }, [])
  const request = useCallback(async params => {
    const ticket = ++revision.current
    try {
      const data = await rpc('forge_subagent_queue', { subagentId: agentId, ...params })
      if (!validQueue(data)) throw new Error('不支持子代理消息队列')
      // A newer snapshot or a native drain wins over an older RPC reply.
      if (ticket === revision.current) publish(data)
      return data
    } catch (err) {
      if (params.action !== 'state') throw err
      if (ticket === revision.current || queueError(err).unsupported) setError(queueError(err))
    }
  }, [rpc, agentId, publish])

  useEffect(() => {
    const off = window.forge.on(({ type, id, frame }) => {
      if (type !== 'rpc' || id !== parentId || frame?.type !== 'subagent_event' || frame.subagentId !== agentId) return
      const step = frame.event, send = pending.current
      if (step?.type === 'queue_update' && validQueue(step)) {
        revision.current++
        publish(step)
        if (send?.target && copies(step, send.target, send.message) > send.previous) {
          send.admitted = true
          setPreview(null)
        }
      } else if (send?.target && step?.message && human(step.message) && visible(step.message) && messageText(step.message) === send.message) {
        send.admitted = true
        setPreview(null)
      }
    })
    return () => { off(); pending.current = null; revision.current++ }
  }, [parentId, agentId, publish])

  useEffect(() => {
    setError(null)
    void request({ action: 'state' })
  }, [request, queueVersion])
  return { queue, current, error, setError, preview, setPreview, request, pending }
}

function AgentControls({ parentId, rpc, agentId, toast, refresh, runtime, queueVersion }) {
  const { queue, current, error, setError, preview, setPreview, request, pending } = useAgentQueue(parentId, agentId, rpc, queueVersion)
  const [draft, setDraft] = useState({ text: '' })
  const [working, setWorking] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const editor = useRef(null)
  const composing = useRef(false)
  const editing = draft.saved != null
  const blocked = working || confirm || error?.unsupported
  const hint = defaultAction() === 'steer' ? 'Enter 引导' : 'Enter 排队 · Alt + Enter 引导'

  async function stop() {
    if (stopping) return
    setStopping(true)
    try {
      const result = await rpc('cancel_subagent', { subagentId: agentId })
      toast(result.cancelled ? '已停止子代理' : '子代理已结束')
      refresh()
    } catch (err) { toast(err.message) }
    finally { setStopping(false); setConfirm(false) }
  }

  async function action(kind, message, queue) {
    if (blocked || pending.current || composing.current) return
    const target = kind === 'steer' ? 'steering' : kind === 'followUp' ? 'followUp' : null
    if (target && !message.trim()) return
    const op = { message, target, previous: target ? copies(current.current, target, message) : 0 }
    pending.current = op
    setWorking(true)
    setError(null)
    editor.current?.focus()
    if (target) {
      setPreview(op)
      setDraft({ text: draft.saved ?? '' })
    }
    try {
      if (kind === 'remove' || kind === 'edit') {
        const result = await request({ action: 'remove', message, queue })
        if (!result.removed) toast('该消息已开始处理，无法撤回')
        else if (kind === 'edit') setDraft(latest => ({ text: message, saved: latest.text }))
        return
      }
      if (target) {
        await request({ action: kind, message })
        op.admitted = true
        setPreview(null)
        if (!op.promote || op !== pending.current) return
        if (copies(current.current, target, message) <= op.previous) return toast('该消息已开始处理，无法改为引导')
        if (copies(current.current, target, message) > 1) return toast('队列中有相同内容，OMP 只能先引导第一条')
      }
      const result = await request({ action: 'promote', message })
      if (!result.promoted) toast('该消息已开始处理，无法改为引导')
    } catch (err) {
      setError(queueError(err))
      if (target && !op.admitted) {
        // Keep text entered during a slow send, including the saved draft of an edit.
        setDraft(latest => editing ? { ...draft, saved: latest.text } : {
          text: [message, latest.text].filter(Boolean).join('\n\n')
        })
      }
    } finally {
      pending.current = null
      setPreview(null)
      setWorking(false)
    }
  }

  function keyDown(e) {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || composing.current || e.keyCode === 229) return
    e.preventDefault()
    if (e.repeat) return
    const text = e.currentTarget.value
    if (e.altKey && !text && !e.ctrlKey && !e.metaKey) {
      e.stopPropagation()
      if (editing) return
      // Enter then Alt+Enter must target this send, never the preceding row.
      if (pending.current?.target === 'followUp') { pending.current.promote = true; return }
      const waiting = current.current?.followUp
      if (blocked || !waiting?.length) return
      const message = waiting.at(-1)
      if (waiting.indexOf(message) !== waiting.length - 1) return toast('队列中有相同内容，OMP 只能先引导第一条')
      action('promote', message, 'followUp')
    } else action(e.altKey ? 'steer' : defaultAction(), text)
  }

  async function cancelEdit() {
    if (await confirmAction('放弃编辑', '放弃这条已撤回的消息并恢复原草稿？')) setDraft({ text: draft.saved })
    editor.current?.focus()
  }
  return <>
    <Queue queue={queue} action={action} editing={editing} disabled={blocked}/>
    {preview && <div className="oc-queue agent-outgoing" role="status"><div>
      <small>{preview.target === 'steering' ? '正在引导' : '正在排队'}</small><span title={preview.message}>{preview.message}</span>
    </div></div>}
    {error && <div className="agent-error oc-error" role="alert">{error.text}<button disabled={working} onClick={refresh}>重试</button></div>}
    {confirm ? <div className="agent-confirm">
      <span>停止此子代理？</span>
      <button disabled={stopping} onClick={() => setConfirm(false)}>取消</button>
      <button autoFocus className="agent-stop" disabled={stopping} onClick={stop}>停止</button>
    </div> : <div className="oc-compose-wrap">
      {editing && <div className="oc-edit-banner"><span>已撤回 · 编辑后重新发送，原草稿已暂存</span>
        <button disabled={working} onClick={cancelEdit}>放弃编辑</button>
      </div>}
      <form className="agent-controls" onSubmit={e => { e.preventDefault(); action(defaultAction(), draft.text) }}>
        <textarea ref={editor} value={draft.text} rows={2} onChange={e => setDraft({ ...draft, text: e.target.value })}
          placeholder={!editing && queue?.followUp.length ? 'Alt + Enter 将最后一条排队消息改为引导' : `${hint} · Shift + Enter 换行`}
          aria-label={`向 ${agentId} 补充指令`} onKeyDown={keyDown}
          onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}/>
        <div>
          <AgentRuntime {...runtime}/>
          <button type="button" className="agent-stop" title="停止子代理" aria-label="停止子代理" onClick={() => setConfirm(true)}><Square/>停止子代理</button>
          <button className="primary" title={hint} disabled={blocked || !draft.text.trim()}>{working ? <LoaderCircle className="oc-spin"/> : <ArrowUp/>}发送</button>
        </div>
      </form>
    </div>}
  </>
}

function AgentTimeline({ session, agentId, store, version, live, openTab, onLocateSession, onInherit, toast, children }) {
  store.busy = live
  const timeline = useTimeline({ session, sid: agentPrefix(session.id) + agentId, store, version, readonly: true,
    compactions: [], open: openTab, inherit: onInherit, toast, onLocateSession })
  return <div className="agent-timeline" onKeyDown={timeline.keyDown}>
    <Timeline timeline={timeline} empty={!timeline.items.length}>
      {!timeline.items.length && <div className="oc-notice">暂无子代理消息</div>}
      {live && !timeline.model.thinkingLive && <div className="oc-status" role="status"><LoaderCircle className="oc-spin"/>子代理正在运行</div>}
    </Timeline>
    <div className="oc-footer">
      {timeline.above && <button className="oc-jump" title="回到底部" onClick={timeline.nested.jumpToBottom}><ArrowDown/></button>}
      {children}
    </div>
  </div>
}

export default function AgentConversation({ session, sid, childConversationId: agentId, openTab, toast, pop, onLocateSession, onInherit, onBack, backLabel }) {
  const { id, cwd, file } = session
  const rpc = useCallback((type, params) => window.forge.call('rpc', { id, cmd: { type, ...params } }), [id])
  const roster = useAgents(id, rpc)
  const agent = roster.agents.find(item => item.id === agentId)
  const live = !!agent && running(agent)
  const { store, history, version, container, queueVersion, refresh: reload } = useTranscript(id, agentId, rpc)
  const links = useChatLinks({ id: sid, cwd, file, openTab, toast, onLocateSession })
  const refresh = () => { reload(); roster.refresh() }
  const toolbar = React.useContext(TimelineToolbar)
  const runtime = {model:agent?.model || store.runtime?.model,level:agent?.level || store.runtime?.level}
  const actions = <>
    {agent?.status ? <Badge status={agent.status}/> : history.data && <small>历史记录</small>}
    <button className="icon" title="刷新子代理" aria-label="刷新子代理" disabled={history.loading} onClick={refresh}><RefreshCw/></button>
  </>
  return <section ref={container} className="oc-chat agent-conversation" data-parent-conversation-id={id} data-child-conversation-id={agentId} aria-label={`子代理 ${agentId}`} {...links}>
    {toolbar ? toolbar.host && createPortal(actions,toolbar.host) : <header className="agent-header">
      <button className="agent-back" onClick={onBack}><ArrowLeft/>{backLabel || (pop ? '返回子代理列表' : '返回主会话')}</button>
      <Bot/><strong title={[agentId, agent?.task, agent?.model].filter(Boolean).join('\n')}>{agentId}</strong>
      {actions}
    </header>}
    {(history.error || roster.error) && <div className="agent-error oc-error" role="alert">{history.error || roster.error}<button onClick={refresh}>重试</button></div>}
    {!live && !history.data && history.loading && !store.messages.length ? <div className="center"><LoaderCircle className="oc-spin"/>正在读取子代理消息…</div> :
      <ReferenceDirectory.Provider value={cwd}>
        <AgentTimeline {...{ session, agentId, store, version, live, openTab, onLocateSession, onInherit, toast }}>
          {live ? <AgentControls parentId={id} {...{ rpc, agentId, toast, refresh, runtime, queueVersion }}/> : <AgentRuntime compact {...runtime}/>}
        </AgentTimeline>
      </ReferenceDirectory.Provider>}
  </section>
}
