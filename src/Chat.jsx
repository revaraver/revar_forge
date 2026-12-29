import React, { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { trackStep, finishSteps } from './stepTiming.js'
import { ArrowDown, ArrowUp, ArrowUpRight, Bookmark, CornerUpRight, FolderOpen, NotebookText, Paperclip } from 'lucide-react'
import { toggleReadLater, useReadingPosition } from './readingMarks.js'
import BusyDots from './BusyDots.jsx'
import { ChatVisible, useChatRepaint } from './chatPaint.js'
import { useViewVisible } from './PanelTools.jsx'
import ChatComposer from './ChatComposer.jsx'
import ChatDialog from './ChatDialog.jsx'
import { ChatMessage, useChatLinks } from './ChatMessage.jsx'
import { selectedMathText } from './mathCopy.js'
import { ReferenceDirectory } from './ReferenceLinks.jsx'
import ProgressShelf from './ProgressShelf.jsx'
import FuseShelf from './FuseShelf.jsx'
import {useCompactions,CompactionCard} from './Compactions.jsx'
import './chat.css'
import { Timeline, useTimeline } from './ChatTimeline.jsx'
import { visible } from './timelineModel.js'
import { blocks, messageText, thinkingStatus } from './ompMessage.js'
import { applyMessageFrame, updateTool } from './timelineFrames.js'
import { createChatCache } from './chatCache.mjs'
import { composerEffort, composerModel } from './newChatModel.mjs'
import { rewindChat } from './chatRewind.mjs'

const branchDrafts = new Map()
const dialogs = new Set(['select', 'confirm', 'input', 'editor', 'ask', 'form'])
const initial = connected => ({
  messages: connected.messages.slice(), streaming: new Map(), tools: new Map(),
  structure: 0, finished: new Map(), liveReplies: new Set(), steps: new Map(), outgoing: null, awaiting: false,
  lastAssistant: connected.messages.findLast(m => m.role === 'assistant'),
  pending: (connected.pending || []).filter(r => dialogs.has(r.method)),
  state: connected.state || {}, queue: connected.state?.queuedMessages,
  busy: connected.busy, background: connected.state?.hasPendingAsyncWork && !connected.state?.isStreaming,
  recovery: connected.recovery,
  compacting: connected.state?.isCompacting, retrying: false, failed: false
})
function updateMessage(store, frame) {
  const { messageId, message } = frame
  if (!message) return -1
  let index = store.streaming.get(messageId)
  if (index === undefined) {
    // A connection can join an already streaming turn. Replace its partial snapshot.
    const tail = store.messages.at(-1)
    if (tail && tail.role === message.role && ((message.role === 'toolResult' && message.toolCallId && message.toolCallId === tail.toolCallId) ||
      (message.timestamp && message.timestamp === tail.timestamp && frame.type !== 'message_start'))) index = store.messages.length - 1
    else index = store.messages.length
    store.streaming.set(messageId, index)
  }
  applyMessageFrame(store, frame, index)
  if (frame.type === 'message_end') store.streaming.delete(messageId)
  return index
}
function ArchiveBar({ source, archive, openTab, onInherit, scroll }) {
  function inherit() {
    const selection = window.getSelection()
    if (selection?.toString().trim() && scroll.current.contains(selection.anchorNode) && scroll.current.contains(selection.focusNode)) return onInherit(selectedMathText(selection) ?? selection.toString())
    // The visible page can omit thousands of earlier turns. The backend reads the source by ID.
    return onInherit()
  }
  return <div className="oc-archive">
    <span>{source === 'omp-legacy' ? '原版 OMP · 只读' : source === 'hermes' ? 'Hermes · 只读' : archive ? 'Antigravity · 只读' : '此会话正由其他进程使用 · 只读'}</span>
    {(archive?.memo || archive?.memoData || archive?.memoRaw || archive?.memoFiles?.length > 0) && <button onClick={() => openTab({ kind: 'memo', title: '会话备忘' })}><NotebookText/>备忘</button>}
    <button className="primary" onMouseDown={e => e.preventDefault()} onClick={inherit} title="选择目标项目。选中文字时仅带入选区"><CornerUpRight/>在新对话中继续</button>
  </div>
}

// Process each frame once even if the same conversation is in a split pane.
// Background conversations collect deltas, but never schedule React renders or RPCs.
function receive(entry, event) {
  const { store, views } = entry
  const view = views.values().next().value
  const repaint = type => { for (const target of views) target.repaint(type) }
  const notify = error => view?.notify(error)
  const refresh = () => view ? view.refresh() : Promise.resolve()
  const rpc = type => view.rpc(type)
  if (event.type === 'workerDraining' || event.type === 'workerDrainCancelled') {
    store.draining = event.type === 'workerDraining'
    repaint()
    return
  }
  if (event.type === 'worker') {
    store.busy = event.busy
    store.failed = !!(event.closed || event.error)
    if (event.closed || event.error) { store.outgoing = null; store.awaiting = false; finishSteps(store) }
    if (event.error) notify(event.error)
    repaint()
    return
  }
  if (event.type !== 'rpc') return
  const f = event.frame
  switch (f.type) {
    case 'message_start': case 'message_update': case 'message_end': {
      const idx = updateMessage(store, f)
      if (idx >= 0 && f.message?.role === 'assistant') {
        if (!store.liveReplies) store.liveReplies = new Set()
        store.liveReplies.add(idx)
      }
      if (f.message?.role === 'user' && f.message.attribution !== 'agent' && visible(f.message)) {
        store.outgoing = null
        store.awaiting = true
      } else if (store.awaiting && f.message?.role === 'assistant' && (f.type === 'message_end' ||
        blocks(f.message).some(b => b.text || thinkingStatus(b) || b.type === 'toolCall' || b.type === 'image'))) {
        store.awaiting = false
      }
      if (f.type === 'message_end' && f.message?.role === 'assistant') {
        store.lastAssistant = f.message
        // Tool loops can run many requests before agent_end refreshes the session.
        if (view && f.message.stopReason === 'toolUse') {
          const snapshot = store.state
          rpc('get_state').then(({ contextUsage, tokensPerSecond }) => {
            if (!entry.views.size || store.state !== snapshot || store.lastAssistant !== f.message) return
            store.state = { ...snapshot, contextUsage, tokensPerSecond }
            repaint()
          }, notify)
        }
      }
      break
    }
    case 'tool_execution_start': case 'tool_execution_update': case 'tool_stream_update': case 'tool_execution_end': updateTool(store, f); break
    case 'subagent_lifecycle': {
      const callId = f.toolCallId || f.parentToolCallId
      if (!callId || !f.subagentId) return
      const tool = store.tools.get(callId) || {}
      store.tools.set(callId, { ...tool, agents: [...new Set([...(tool.agents || []), f.subagentId])] })
      break
    }
    case 'queue_update':
      store.queue = f
      const enqueued = store.outgoing?.queue && f[store.outgoing.queue]?.length > store.outgoing.previousCount
      if (enqueued || (store.outgoing && [f.steering, f.followUp].some(items => items?.includes(store.outgoing.text)))) {
        store.outgoing = null
        store.awaiting = false
      }
      break
    case 'forge_recovery':
      store.recovery=f.state
      if(!f.state?.busy)refresh().catch(notify)
      break
    case 'agent_start': store.busy = true; store.background = false; store.retrying = false; break
    case 'agent_end':
      store.awaiting = false
      store.background = !!f.awaitingAsyncWork
      store.busy = f.isTerminal === false || store.background || f.yielded === false
      if (f.yielded || f.isTerminal !== false) refresh().catch(notify)
      break
    case 'session_settled':
      store.outgoing = null
      store.awaiting = store.busy = store.background = store.retrying = false
      finishSteps(store)
      break
    case 'auto_retry_start': store.retrying = true; break
    case 'auto_retry_end': store.retrying = false; break
    case 'manual_compaction_start': case 'auto_compaction_start': store.compacting = true; break
    case 'manual_compaction_end': case 'auto_compaction_end':
      store.compacting = false
      if (f.errorMessage) notify(f.errorMessage)
      refresh().catch(notify)
      break
    case 'prompt_result':
      if (f.sessionSettled || f.agentInvoked === false || f.error || f.status === 'aborted') {
        store.outgoing = null
        store.awaiting = false
      }
      if (f.error) notify(f.error)
      if (typeof f.sessionSettled === 'boolean') store.busy = !f.sessionSettled
      if (f.sessionSettled) store.background = store.retrying = false
      if (f.sessionSettled || f.status === 'aborted' || f.error) finishSteps(store)
      break
    case 'notice': case 'extension_error': case 'rpc_frame_error': notify(f.message || f.error || 'OMP 返回异常'); return
    case 'command_output': {
      const text = f.text || f.output || f.content || f.message
      if (text) store.messages.push({ role: 'command', content: text })
      break
    }
    case 'session_info_update': case 'config_update': refresh().catch(notify); return
    case 'extension_ui_request':
      if (f.method === 'cancel') {
        store.pending = store.pending.filter(r => r.id !== f.targetId)
        break
      }
      if (f.method === 'notify') return notify(f.message)
      if (f.method === 'set_editor_text') {
        if (view) view.setEditor({ text: f.text })
        else branchDrafts.set(entry.sid, { text: f.text })
        return
      }
      if (f.method === 'open_url') store.messages.push({ role: 'command', content: [f.instructions, f.launchUrl || f.url].filter(Boolean).join('\n\n') })
      if (dialogs.has(f.method) && !store.pending.some(r => r.id === f.id)) store.pending.push(f)
      break
    default: return
  }
  if (f.type === 'session_settled' || (f.type === 'agent_end' && !store.busy)) {
    finishSteps(store)
    store.finished.set(store.messages.length - 1, Date.now())
  }
  repaint(f.type)
}
export const chats = createChatCache(window.forge, initial, receive)

function Conversation({ session, sid, readonly, archive, connected, openTab, toast, onFork, initialDraft, onDraftUsed, onInherit, onLocateSession, activate, startupDialogs, refreshing, focusOnOpen, primary, visible, reading }) {
  const { id, cwd } = session
  const identity = sid || id
  const [snapshot] = useState(() => connected.store ? null : initial(connected))
  const store = connected.store || snapshot
  const offline = connected.offline
  const [version, setVersion] = useState(0)
  const transition = store.moving
  const { repaint, cancel } = useChatRepaint(setVersion, visible)
  const callbacks = useRef(null)
  callbacks.current = { toast, openTab, onFork, onInherit, refreshing }
  const current = useCallback(entry => !callbacks.current.refreshing && chats.peek({ id, cwd, sid: identity }) === entry, [id, cwd, identity])
  const ensure = useCallback(async model => {
    if (callbacks.current.refreshing) throw Error('正在更新对话')
    if (!offline) {
      if (!current(connected)) throw Error('会话已变化，请重新选择')
      return connected
    }
    let entry
    try { entry = await activate(model) }
    catch (error) {
      const message=error.message.replace(/^Error invoking remote method '.*?': Error: /,'')
        .replace(/^Could not restore model (.+)$/i,'模型不可用 · $1')
      window.dispatchEvent(new CustomEvent('forge:chat-error',{detail:{id,kind:'execution',message}}))
      throw Error(message)
    }
    if (!current(entry)) throw Error('会话已变化，请重新选择')
    return entry
  },[id,offline,activate,connected,current])
  const rpc = useCallback(async (type, args = {}) => {
    const model = offline && type === 'set_model' ? {provider:args.provider,id:args.modelId} : undefined
    const entry = offline ? await ensure(model) : connected
    if (!current(entry)) throw Error('会话已变化，请重新选择')
    const target = entry.store
    if (model && target.state.model?.id === model.id && target.state.model?.provider === model.provider) return
    if (type === 'set_thinking_level' && ['ultra','persistent'].includes(args.level) && target.state.model?.provider === 'magpie' && !target.state.forgeEffort) {
      throw Error('当前后台尚未加载受管思考档位。请等待任务结束后完整重启。')
    }
    return window.forge.call('rpc', { id, cmd: { type, ...args } })
  }, [id,offline,ensure,connected,current])
  const refresh = useCallback(async () => {
    // A selection can connect an offline conversation and replace its store
    // before the RPC completes. Publish the receipt to the live views.
    const entry = offline ? await ensure() : connected
    if (!current(entry)) return
    const target = entry.store
    const ticket = target.refreshTicket = Symbol()
    const { queue, busy, background, compacting } = target
    const state = await window.forge.call('rpc', {id,cmd:{type:'get_state'}})
    if (!current(entry) || ticket !== target.refreshTicket || target.failed || state.sessionId && state.sessionId !== identity) return
    target.state = state
    if (target.queue === queue) target.queue = state.queuedMessages
    if (target.background === background) target.background = state.hasPendingAsyncWork && !state.isStreaming
    if (target.busy === busy) target.busy = state.isStreaming || state.isSettled === false
    if (target.compacting === compacting) target.compacting = state.isCompacting
    for (const view of entry.views) view.repaint()
  }, [id, offline, ensure, identity, connected, current])
  const compactions = useCompactions({id,sid:identity,store,rpc,refresh,readonly:readonly||offline,version})
  const links = useChatLinks({ id: identity, file: session.file, cwd, openTab, toast, onLocateSession })
  const removeRequest = useCallback(rid => {
    store.pending = store.pending.filter(r => r.id !== rid)
    repaint()
  }, [store, repaint])
  const respond = useCallback(async (rid, payload) => {
    if (callbacks.current.refreshing || (!offline && !current(connected))) throw Error('会话已变化，请重新选择')
    await window.forge.call('ui', { id, response: { type: 'extension_ui_response', id: rid, ...payload } })
    removeRequest(rid)
  }, [id, removeRequest, offline, current, connected])
  const [editor, setEditor] = useState(null)
  function consumeEditor() {
    if (branchDrafts.get(identity) === editor) branchDrafts.delete(identity)
    setEditor(null)
  }
  useLayoutEffect(() => {
    if (refreshing) return
    if (readonly && !offline) {
      if (!store.history) return
      const view={repaint}
      connected.views.add(view)
      return ()=>{connected.views.delete(view);cancel()}
    }
    let mounted = true
    const notify = error => {
      if (!mounted || (store.draining && /OMP 会话未连接|OMP 会话已关闭/.test(error?.message || error))) return
      callbacks.current.toast(error?.message || String(error))
    }
    const view = { repaint, notify, refresh, rpc, setEditor }
    const off = chats.attach(connected, view)
    // Only one composer should append the restored text and images to the
    // shared persisted draft, even if a reload mounts two panes together.
    const restored = !readonly && !store.moving && branchDrafts.get(identity)
    if (restored && connected.views.size === 1) setEditor(restored)
    // Opening a persisted branch is a history read, including when the first
    // pane needs to consume a prompt with pictures. Do not wake the worker.
    if (!offline && !store.moving) {
      if (store.visited && !store.draining && !store.pending.length) refresh().catch(notify)
      store.visited = true
      rpcJobs()
    }
    async function rpcJobs() {
      try {
        const jobs = await window.forge.call('jobs', { id, summary: true })
        if (!mounted || !jobs.length) return
        for (const job of jobs) if (!store.tools.has(job.jobId)) {
          const running = job.status === 'running'
          store.tools.set(job.jobId, { jobId: job.jobId, running, isError: job.status === 'error' })
          if (running && store.busy) trackStep(store, job.jobId, true)
        }
        store.structure++
        repaint()
      } catch (error) { if (mounted) notify(error) }
    }
    return () => {
      mounted = false
      const first = connected.views.values().next().value === view
      off()
      if (first && restored && branchDrafts.get(identity) === restored) connected.views.values().next().value?.setEditor(restored)
      cancel()
    }
  }, [id, identity, connected, store, readonly, offline, refreshing, rpc, refresh, repaint, cancel])

  const branch = useCallback((message, action, review) => {
    if (readonly || callbacks.current.refreshing) return
    return rewindChat({
      api: window.forge, entry: connected, activate: ensure, current, messageText,
      drafts: branchDrafts, ui: callbacks.current, title: session.title
    }, message, action, review)
  }, [ensure, connected, current, readonly, session.title])
  const open = useCallback(tab => callbacks.current.openTab(tab), [])
  const inherit = useCallback(text => callbacks.current.onInherit(text), [])
  const pending = !refreshing && (store.pending[0] || (offline && startupDialogs?.[0]))
  const busy = store.busy || store.compacting || !!store.recovery?.busy
  const phase = store.compacting ? (compactions.some(c => c.status === 'running') ? null : '正在压缩上下文') : pending ? '等待回复' :
    store.outgoing?.connecting ? '正在连接 OMP，消息待发送' : store.recovery?.busy ? store.recovery.message :
    store.retrying ? '正在重试' : store.background ? '后台任务运行中' : null
  const timeline = useTimeline({ session, sid: identity, store, version, readonly, refreshing, compactions, ensure:offline ? ensure : undefined, branch, open, inherit:session.source==='omp-legacy'?undefined:inherit, toast, onLocateSession, moving: !!transition,
    openingUnread: reading?.current.opening, inlineProgress: !phase && !transition && !store.compacting })
  const { scroll, jump, above } = timeline
  const locateTurn = useCallback((turn, boundary) => {
    const row = timeline.model.users[turn - 1]
    if (!row || row.index >= boundary) return toast(`当前分支的压缩前历史中未找到第 ${turn} 轮`)
    timeline.close()
    timeline.show({ key: row.key })
  }, [timeline.model.users, timeline.show, timeline.close, toast])
  const [fuseHost,setFuseHost]=useState(null)
  // Pending input stays outside the OMP journal so message indices, bookmarks
  // and compaction boundaries never need to be shifted when the echo arrives.
  const sendPrompt = async (params, preview, typedText) => {
    if (store.moving || callbacks.current.refreshing || (!offline && !current(connected))) throw Error('请等会话切换完成后再发送')
    const { message, images, streamingBehavior } = params
    let target = store
    const local = preview && {
      text: message, connecting: offline, queue: busy && (streamingBehavior === 'steer' ? 'steering' : 'followUp'),
      bubble: { role:'user', timestamp:Date.now(), content: images ? [{type:'text',text:message}, ...images] : message }
    }
    const signalSend = rollback => window.dispatchEvent(new CustomEvent('forge:prompt-sent', { detail: { id, at: local.bubble.timestamp, rollback } }))
    if (local) {
      signalSend(false)
      if (local.queue) local.previousCount = target.queue?.[local.queue]?.length || 0
      target.outgoing = local
      if (!local.queue) {
        target.awaiting = true
        jump()
      }
      setVersion(n => n + 1)
    }
    function clearLocal() {
      if (local) signalSend(true)
      if (!local || target.outgoing !== local) return
      target.outgoing = null
      if (!local.queue) target.awaiting = false
      repaint()
    }
    let result
    try {
      if (offline) {
        // The snapshot predates this prompt. Move the preview to the live
        // store before dispatch, so even a synchronous echo can consume it.
        const entry = await ensure()
        if (!current(entry) || entry.store.moving) throw Error('请等会话切换完成后再发送')
        target = entry.store
        if (local) {
          local.connecting = false
          target.outgoing = local
          if (!local.queue) target.awaiting = true
          for (const view of entry.views) view.repaint()
        }
      }
      const titleText = !session.customTitle && !target.state.sessionName ? typedText?.slice(0,2400) : undefined
      result = await window.forge.call('rpc',{id,cmd:{type:'prompt',...params},titleText})
    } catch (error) { clearLocal(); throw error }
    if (result?.agentInvoked === false) clearLocal()
    if (!local && !busy) jump()
    if (result?.agentInvoked === false) { refresh().catch(e => toast(e.message)); return }
  }
  async function compact(params) {
    store.compacting = true
    repaint()
    try { await rpc('compact', params) }
    catch (e) { toast(e.message) }
    finally { store.compacting = false; repaint() }
  }
  const waiting = store.awaiting || !!store.outgoing
  const model = !readonly && composerModel(connected, session.config)
  const empty = !readonly && !timeline.items.length && !timeline.goToReply && !busy && !pending && !waiting
  const canMark = session.source === 'omp'
  const showJump = above && !empty
  const later = useReadingPosition(id, canMark && primary && visible && !refreshing && !transition && !timeline.restoring, showJump, reading)
  const readLabel = later ? '取消待读' : '待会儿再读'
  // A live reply carries progress in its footer even when an earlier tool panel
  // is still open. Keep explicit phases and their actions in the status row.
  const status = phase || (store.compacting || timeline.liveReply || timeline.model.thinkingLive || timeline.model.rows.some(r => r.total && r.live)
    ? null : store.awaiting ? '正在等待回复' : '正在处理')
  return <ChatVisible.Provider value={visible}><section className={'oc-chat' + (empty ? ' oc-empty' : '')} inert={refreshing} {...links} onKeyDown={timeline.keyDown}>
    <Timeline timeline={timeline} empty={empty} renderCompaction={(record, forcedOpen, onToggle) =>
      <CompactionCard key={record.id} record={record} id={id} sid={identity} forcedOpen={forcedOpen}
        onToggle={onToggle} onLocateTurn={locateTurn}/>} header={<>
      {archive?.notice && <div className="oc-notice">{archive.notice}</div>}
      {archive?.artifacts?.length > 0 && <div className="oc-artifacts">{archive.artifacts.map(a => <a key={a.path} href="#" data-forge-ref={a.path} title={a.path}><Paperclip/>{a.name}</a>)}</div>}
    </>}>
      {!timeline.items.length && readonly && <div className="oc-notice">没有可展示的消息</div>}
      {store.outgoing && !store.outgoing.queue && <div className={'ot-unit ot-outgoing' + (timeline.items.length ? ' ot-question' : '')}>
        <div className="ot-content"><ChatMessage message={store.outgoing.bubble} disabled/></div>
      </div>}
      {!refreshing && !transition && status && (busy || waiting || pending || store.background || store.retrying) && <div className="oc-status" role="status"><BusyDots/><span>{status}</span>{store.background && <button onClick={() => openTab({ kind: 'overview', title: '概览' })}>查看任务<ArrowUpRight/></button>}</div>}
    </Timeline>
    <div className="oc-footer">
      {!refreshing && (transition || store.forking) && <div className="oc-status" role="status"><BusyDots/><span>{transition || store.forking}</span></div>}
      {canMark && timeline.goToReply && <button className="oc-read-later" title={readLabel} aria-label={readLabel} aria-pressed={later} onClick={() => toggleReadLater(id)}>
        <Bookmark fill={later ? 'currentColor' : 'none'}/>
      </button>}
      {timeline.goToReply && <button className="oc-reply-start" title="回到最新回复开头" aria-label="回到最新回复开头" disabled={timeline.seekingReply} onClick={timeline.goToReply}>
        {timeline.seekingReply ? <BusyDots/> : <ArrowUp/>}
      </button>}
      {showJump && <button className="oc-jump" title="回到底部" onClick={timeline.nested.jumpToBottom}><ArrowDown/></button>}
      {empty && <div className="oc-welcome"><h1>新会话</h1><a href="#" data-forge-ref={cwd} title={cwd}><FolderOpen/>{cwd}</a></div>}
      {pending && <ChatDialog key={pending.id} request={pending} count={offline ? startupDialogs.length : store.pending.length} respond={respond} toast={toast}/>}
      {!readonly && store.failed && <div className="oc-notice" role="alert">OMP 会话连接已断开，未重发消息。<button className="minor" onClick={()=>window.forge.emit({type:'reload',id})}>重新连接</button></div>}
      {!readonly && !store.failed && store.recovery && !store.recovery.busy && <div className="oc-notice" role="alert">{store.recovery.message}
        {store.recovery.confirm && <button className="minor" disabled={busy} onClick={()=>rpc('forge_resume_interrupted',{token:store.recovery.confirm}).catch(e=>toast(e.message))}>已核对，继续</button>}
      </div>}
      {!readonly && !refreshing && <div className="oc-running">
        {!offline && <ProgressShelf {...{session,sid,rpc,openTab,toast,store,visible}}/>}
        <FuseShelf {...{session,sid,toast,ensure}} host={fuseHost} onInspect={(group,agentId)=>open({kind:'fuseCaptain',group,agentId})}/>
      </div>}
      {readonly ? <ArchiveBar source={session.source} archive={archive} openTab={openTab} onInherit={onInherit} scroll={scroll}/> :
        <ChatComposer ensure={ensure} isCurrent={() => current(connected)} focusOnOpen={focusOnOpen} refreshing={refreshing}
          model={model} level={composerEffort(connected, session.config)} offline={offline} setFuseHost={setFuseHost} session={session} sid={sid} state={store.state} lastAssistant={store.lastAssistant} busy={busy} queue={store.queue} rpc={rpc} refresh={refresh} initialDraft={!refreshing && (editor?.text ?? initialDraft)} initialImages={!refreshing && editor?.images} onDraftUsed={editor ? consumeEditor : onDraftUsed} toast={toast} openTab={openTab} sendPrompt={sendPrompt} submitting={store.outgoing?.queue ? store.outgoing : null} onCompact={compact} disabled={refreshing || store.draining || !!transition || store.failed} pending={!!pending}/>}
    </div>
  </section></ChatVisible.Provider>
}

// Sidebar and worker updates also render the parent. While covered, keep the
// same mounted conversation unless its connection or reload state changes.
const ChatView = React.memo(Conversation, (prev, next) =>
  !prev.visible && !next.visible && prev.connected === next.connected && prev.refreshing === next.refreshing)

export default function Chat(props) {
  const visible = useViewVisible(props.visible)
  return <ReferenceDirectory.Provider value={props.session.cwd}>
    <ChatView key={`${props.session.id}/${props.sid}/${props.readonly}`} {...props} visible={visible}/>
  </ReferenceDirectory.Provider>
}
