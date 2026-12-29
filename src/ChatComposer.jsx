import {confirmAction} from './confirmAction.js'
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Activity, ArrowUp, AudioLines, Brain, ChartNoAxesColumn, Check, ChevronDown, CircleGauge, CornerDownRight, Database, File, FolderOpen, Link2, MessageSquareText, Minimize2, Paperclip, Pencil, ShieldCheck, ShieldQuestion, Square, Timer, X } from 'lucide-react'
import BusyDots from './BusyDots.jsx'
import { AttachmentImage } from './ChatImage.jsx'
import ModelPicker from './ModelPicker.jsx'
import { getCachedCatalog, subscribeCatalog, effortHint, effortSelectors, loadCatalog, combine, setCachedCatalog } from './modelCatalog.mjs'
import { pickChatModel } from './newChatModel.mjs'
import { CommandMenu, SideQuestions, mentionAt, rememberCommand, useCommands } from './CommandMenu.jsx'
import { effortLabels as efforts } from './agentStatus.mjs'
import { commandWait, goalCommand, invocation, parseCommand, switchMode } from './commandCatalog.js'
import { useDraft } from './commandDrafts.js'
import { audioHeader, fileMention, mediaKind, pastedMediaPaths, pathOnlyHeader, queuedDraft, videoHeader } from './attachmentPaths.mjs'

const number = value => typeof value === 'number' ? value.toLocaleString('zh-CN') : '—'
const imageAttachments = images => (images || []).map(image => ({ name: '图片', image }))
const sessionDrag = 'application/x-revar-forge-session'
function droppedSession(raw) {
  let row
  try { row = JSON.parse(raw) } catch { return null }
  if (typeof row?.id !== 'string') return null
  const valid = row.source === 'agy' ? /^agy:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i : /^[\w-]+$/
  if (!valid.test(row.id)) return null
  return { sessionId: row.id, name: String(row.title || '未命名会话') }
}
function imageFromURL(url) {
  const [, mimeType, data] = /^data:(image\/[^;]+);base64,(.+)$/.exec(url) || []
  if (!data) throw new Error('无法读取图片数据')
  return { type: 'image', mimeType, data }
}
const maxImageBytes = 25 * 1024 * 1024
async function attachment(file, folder = false, clipboard = false) {
  const isText = typeof file === 'string'
  const path = isText ? file : window.forge.filePath(file)
  const name = path?.split(/[\\/]/).at(-1) || file.name || path
  const imageFile = !isText && /^image\/(png|jpeg|gif|webp)$/i.test(file.type)
  const kind = path && !folder && (clipboard && imageFile ? 'image' : mediaKind(path))
  // Clipboard images can have a temporary disk path. Snapshot their bytes like
  // screenshots, keeping the path only for an explicit switch in the draft.
  if (path && !(clipboard && !isText && kind === 'image')) {
    if (!kind) return { name, path }
    const pathOnly = clipboard
    const info = await window.forge.call('attachmentInfo', { path })
    if (!info.size) throw Error(`文件为空 · ${name}`)
    if (!pathOnly && kind === 'image' && info.size > maxImageBytes) throw Error(`图片超过 OMP 的 25 MiB 限制 · ${name}`)
    return { name, path, kind, pathOnly, ...(kind === 'image' && { thumbnail: info.url }) }
  }
  if (!file.size) throw Error(`文件为空 · ${name}`)
  if (file.size > maxImageBytes) throw Error(`图片超过 OMP 的 25 MiB 限制 · ${name}`)
  if (!imageFile) {
    if (kind !== 'image') throw Error(`无法获取文件路径 · ${name}`)
    const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
    file = file.slice(0, file.size, `image/${ext === 'jpg' ? 'jpeg' : ext}`)
  }
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
  return { name, image: imageFromURL(url), ...(path && { path, kind }) }
}
const measured = value => Number.isFinite(value) && value >= 0
const percentage = value => value > 0 && value < 1 ? '<1%' : `${Math.round(value)}%`
function usageMetrics(state, message) {
  const { tokens, contextWindow, percent } = state.contextUsage || {}
  const context = measured(percent) ? percent : measured(tokens) && measured(contextWindow) && contextWindow > 0 ? 100 * tokens / contextWindow : null
  // OMP counts uncached input, cache reads and cache writes separately.
  const { input, cacheRead, cacheWrite } = message?.usage || {}
  const prompt = measured(input) && measured(cacheRead) && measured(cacheWrite) ? input + cacheRead + cacheWrite : 0
  const cache = prompt > 0 ? percentage(100 * cacheRead / prompt) : null
  const rate = measured(state.tokensPerSecond) ? state.tokensPerSecond.toFixed(1) : null
  const ttft = measured(message?.ttft) ? message.ttft : null
  const label = ['会话用量与压缩', rate && `输出速度 ${rate} tokens/s`, context != null && `上下文 ${percentage(context)}`,
    cache && `缓存命中率 ${cache}`, ttft != null && `首 Token 延迟 ${number(ttft)} ms`].filter(Boolean).join(' · ')
  return { context, rate, cache, ttft, label }
}
function UsageButton({ metrics, expanded, onClick }) {
  const { context, rate, cache, ttft, label } = metrics
  return <button className="oc-usage" title={label} aria-label={label} aria-expanded={expanded} onClick={onClick}>
    {rate && <span className="oc-rate"><Activity/>{rate} tok/s</span>}
    <span className="oc-context">{context == null ? <CircleGauge/> : <>
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
        <circle cx="8" cy="8" r="6" opacity=".28"/>
        <circle cx="8" cy="8" r="6" pathLength="100" strokeDasharray={`${Math.min(100, context)} 100`} transform="rotate(-90 8 8)"/>
      </svg>
      <span>{percentage(context)}</span>
    </>}</span>
    {cache && <span className="oc-cache"><Database/>{cache}</span>}
    {ttft != null && <span className="oc-ttft"><Timer/>{ttft < 1000 ? `${Math.round(ttft)}ms` : `${(ttft / 1000).toFixed(1)}s`}</span>}
  </button>
}
function Stats({ rpc, state, metrics, busy, compact, openTab }) {
  const [stats, setStats] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    rpc('get_session_stats').then(value => {
      if (live) { setStats(value); setError('') }
    }, e => { if (live) { setStats(null); setError(e.message) } })
    return () => { live = false }
  }, [rpc, busy])
  const usage = state.contextUsage
  const { context, rate, cache, ttft } = metrics
  return <div className="oc-stats">
    <strong>会话用量</strong>
    {usage && <div>上下文 <span>{number(usage.tokens)} / {number(usage.contextWindow)}{context != null && ` · ${percentage(context)}`}</span></div>}
    {context != null && <progress aria-label="上下文用量" max="100" value={context}/>}
    {error && <div className="oc-error">{error}</div>}
    {stats && <>
      <div>消息 / 工具调用 <span>{number(stats.totalMessages)} / {number(stats.toolCalls)}</span></div>
      <div>输入 / 输出 <span>{number(stats.tokens?.input)} / {number(stats.tokens?.output)}</span></div>
      <div>缓存读取 / 写入 <span>{number(stats.tokens?.cacheRead)} / {number(stats.tokens?.cacheWrite)}</span></div>
      {typeof stats.cost === 'number' && <div>费用 <span>${stats.cost.toFixed(4)}</span></div>}
    </>}
    {rate && <div>输出速度 <span>{rate} tokens/s</span></div>}
    {cache && <div>最近请求缓存命中率 <span>{cache}</span></div>}
    {ttft != null && <div>首 Token 延迟 <span>{number(ttft)} ms</span></div>}
    <button onClick={() => openTab({ kind: 'context', title: '上下文' })}><ChartNoAxesColumn/>查看上下文</button>
    <button disabled={busy} onClick={compact}><Minimize2/>压缩上下文</button>
  </div>
}
function useQueueAction(rpc, edit, toast) {
  const [working, setWorking] = useState(false)
  async function action(kind, message, type) {
    setWorking(true)
    try {
      if (kind === 'latest') {
        // The UI coalesces queue_update frames. A quick second key can arrive
        // after prompt acknowledgement but before the matching frame paints.
        const waiting = (await rpc('get_state')).queuedMessages?.followUp || []
        message = waiting.at(-1)
        if (message === undefined) return
        if (waiting.indexOf(message) !== waiting.length - 1) return toast('队列中有相同内容，OMP 只能先引导第一条')
      }
      if (kind === 'promote' || kind === 'latest') {
        const result = await rpc('promote_queued_message', { message })
        if (!result.promoted) toast('该消息已开始处理，无法改为引导')
        return
      }
      const result = await rpc('remove_queued_message', { message, queue: type })
      if (!result.removed) return toast('该消息已开始处理，无法撤回')
      if (kind === 'edit') {
        edit(queuedDraft([{text:message, images:result.images}]))
        if (result.imagesDropped) toast('附件过大，OMP 只返回了消息文本')
      }
    } catch (err) { toast(err.message) }
    finally { setWorking(false) }
  }
  return { working, action }
}

export function Queue({ queue, action, disabled, editing }) {
  return <div className="oc-queue">{['steering', 'followUp'].flatMap(type => (queue?.[type] || []).map((message, i, group) => {
    // OMP matches only the first message with a given text in each queue.
    const duplicate = group.indexOf(message) !== i
    const locked = disabled || duplicate
    return <div key={`${type}-${i}`} title={duplicate ? 'OMP 按顺序处理相同消息，请先操作第一条' : undefined}>
      <small>{type === 'followUp' ? '排队' : '引导'}</small><span title={message}>{message || '图片附件'}</span>
      {type === 'followUp' && <button className="icon" disabled={locked} title={i === group.length - 1 && !duplicate ? '改为立即引导 · 输入框留空按 Alt + Enter' : '改为立即引导'} onClick={() => action('promote', message, type)}><CornerDownRight/></button>}
      <button className="icon" disabled={locked || editing} title="从队列撤回并编辑" onClick={() => action('edit', message, type)}><Pencil/></button>
      <button className="icon" disabled={locked} title="移出队列" onClick={() => action('remove', message, type)}><X/></button>
    </div>
  }))}</div>
}

export default function ChatComposer({ offline, ensure, isCurrent, focusOnOpen = true, refreshing, setFuseHost, session, sid, state, model, level, lastAssistant, busy, queue, rpc, refresh, initialDraft, initialImages, onDraftUsed, toast, openTab, sendPrompt, submitting, onCompact, disabled, pending }) {
  const key = `forge.chat.draft.${sid || session.id}`
  const { draft, latest, loaded, update } = useDraft(key, toast)
  const commands = useCommands(session.id, rpc, offline || refreshing, ensure)
  const [waitingCommand, waitForCommand] = useState(null)
  const textarea = useRef(null)
  const box = useRef(null)
  const used = useRef(null)
  const [menu, setMenu] = useState(null)
  const [drag, setDrag] = useState(false)
  const [reading, setReading] = useState(0)
  const [sending, setSending] = useState(false)
  const admitting = useRef(null)
  const { working, action: queueAction } = useQueueAction(rpc, editQueued, toast)
  const [stopping, setStopping] = useState(false)
  const [switching, setSwitching] = useState(false)
  const approval = session.config?.approvalMode || 'yolo'
  const approvalLabel = {yolo:'最大放权','always-ask':'要求许可',write:'允许写入','always-ask-cached':'记住许可'}[approval]
  async function changeApproval(approvalMode) {
    setMenu(null)
    setSwitching(true)
    try {
      if (offline) return await window.forge.call('scopeUpdate',{id:sid,cwd:session.cwd,scope:'session',patch:{approvalMode}})
      const result = await window.forge.call('changeApproval', {id:session.id,sid,cwd:session.cwd,approvalMode})
      if (result.pending) toast('已保存，当前任务结束后自动应用')
    } catch (error) { toast(error.message) }
    finally { setSwitching(false) }
  }
  const [palette, setPalette] = useState(null)
  const [caret, setCaret] = useState(null)
  const [active, setActive] = useState(null)
  const [aside, setAside] = useState(false)
  const composing = useRef(false)
  const suggestion = useRef(null)
  const menuId = useId()
  const catalog = useSyncExternalStore(subscribeCatalog, getCachedCatalog, getCachedCatalog)
  const cachedModel = useMemo(() => model?.id && catalog?.find(m => (!model.provider || m.provider === model.provider) && m.id === model.id),
    [catalog, model?.provider, model?.id])
  const thinkingLevels = useMemo(() => {
    if (cachedModel?.thinking || cachedModel?.reasoning === false) return effortSelectors(cachedModel)
    if (state.thinkingLevels?.length) return effortSelectors({ thinking: state.thinkingLevels, reasoning: model?.reasoning })
    if (cachedModel || model?.thinking || model?.reasoning != null) return effortSelectors(cachedModel || model)
    return null
  }, [cachedModel, model, state.thinkingLevels])
  const levelHint = effortHint(cachedModel || model, level)
  const effortError = state.effortError || (level && thinkingLevels && !thinkingLevels.includes(level) && (thinkingLevels.length || !['auto','off'].includes(level))
    ? `当前模型不支持「${efforts[level] || level}」。请重新选择档位或更换模型。` : '')
  const menuCatalog = useMemo(() => ({ ...commands.catalog, thinkingLevels }), [commands.catalog, thinkingLevels])
  const hasDraft = Boolean(draft.text.trim() || draft.files.length)
  const blocked = disabled || !loaded || switching || !!reading || sending || stopping || pending
  const mention = useMemo(() => palette === null ? mentionAt(draft.text, caret) : null, [palette, draft.text, caret])
  const parsed = useMemo(() => parseCommand(draft.text, commands.catalog), [draft.text, commands.catalog])
  const suggesting = !refreshing && !menu && !pending && !sending && (palette !== null || (!waitingCommand && (mention || (parsed && caret === draft.text.length && !draft.text.includes('\n')))))
  function dismiss() { setCaret(null); setPalette(null); setMenu(null) }
  function closeSuggestions() { dismiss(); textarea.current?.focus() }
  function focusEditor() {
    if (!focusOnOpen || pending || disabled) return
    const active = document.activeElement
    if (active !== document.body && active !== textarea.current && active?.closest('.oc-chat, .dock-body, dialog, input, textarea, [contenteditable="true"]')) return
    textarea.current.focus({ preventScroll: true })
  }
  useLayoutEffect(focusEditor, [])
  useLayoutEffect(() => {
    if (!loaded) return
    if (!initialDraft && !initialImages?.length) { used.current = null; return }
    if (used.current === (initialDraft || initialImages)) return
    used.current = initialDraft || initialImages
    const current = latest.current
    update({ ...current, text: [current.text, initialDraft].filter(Boolean).join('\n\n'),
      files: initialImages?.length ? [...current.files, ...imageAttachments(initialImages)] : current.files })
    onDraftUsed?.()
    focusEditor()
  }, [loaded, initialDraft, initialImages, onDraftUsed])
  useEffect(() => {
    if (refreshing) return
    const editor = textarea.current
    const open = () => { setMenu(null); setCaret(null); setPalette('/') }
    editor.addEventListener('forge:commands', open)
    return () => editor.removeEventListener('forge:commands', open)
  }, [refreshing])
  useEffect(() => {
    if (menu === 'model' || (!menu && !suggesting)) return
    const outside = event => { if (!box.current.contains(event.target)) dismiss() }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [menu, !!suggesting])
  useEffect(() => {
    if (refreshing || getCachedCatalog()) return
    let active = true
    if (offline) {
      window.forge.call('restoreCatalog', { cwd: session.cwd, refresh: false })
        .then(models => { if (active && Array.isArray(models)) setCachedCatalog(combine(models)) })
        .catch(() => {})
    } else {
      loadCatalog(window.forge.call, session.id, { action: 'snapshot' }, () => {}, () => active).catch(() => {})
    }
    return () => { active = false }
  }, [offline, session.cwd, session.id, refreshing])
  useEffect(() => {
    const chat = box.current.closest('.oc-chat')
    function over(e) {
      if (e.dataTransfer.types.includes(sessionDrag)) {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        setDrag('session')
      } else if (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes('application/x-forge-artifact')) { e.preventDefault(); setDrag('file') }
    }
    function leave(e) { if (!chat.contains(e.relatedTarget)) setDrag(false) }
    function drop(e) {
      setDrag(false)
      if (e.dataTransfer.types.includes(sessionDrag)) {
        e.preventDefault()
        if (sending || !loaded) return toast('请等待输入框就绪')
        const item = droppedSession(e.dataTransfer.getData(sessionDrag))
        if (!item) return toast('无法识别这个会话引用')
        if (item.sessionId === sid || item.sessionId === session.id) return toast('这是当前会话')
        const current = latest.current
        if (current.files.some(f => f.sessionId === item.sessionId)) return toast('这条会话已在引用中')
        update({ ...current, files: [...current.files, item] })
        closeSuggestions()
        return
      }
      const path = e.dataTransfer.getData('application/x-forge-artifact')
      if (path || e.dataTransfer.files.length) { e.preventDefault(); if (!sending && loaded) attach(path ? [path] : [...e.dataTransfer.files]) }
    }
    chat.addEventListener('dragover', over)
    chat.addEventListener('dragleave', leave)
    chat.addEventListener('drop', drop)
    return () => {
      chat.removeEventListener('dragover', over)
      chat.removeEventListener('dragleave', leave)
      chat.removeEventListener('drop', drop)
    }
  }, [loaded, sending, session.cwd, session.id, sid, toast])
  function toggle(name) { setPalette(null); setCaret(null); setMenu(value => value === name ? null : name) }
  async function selectModel(selected) {
    await pickChatModel(rpc, selected)
    if (!offline) await refresh()
  }
  async function change(type, params) {
    setMenu(null)
    setSwitching(true)
    try { await rpc(type, params); await refresh() }
    catch (err) { toast(err.message) }
    finally { setSwitching(false); textarea.current?.focus() }
  }
  async function attach(files, { folder = false, pasted, clipboard = false } = {}) {
    setReading(n => n + 1)
    try {
      const results = await Promise.allSettled(files.map(file => attachment(file, folder, clipboard)))
      if (pasted) {
        // Pasted paths stay path-only unless the user switches the chip to media.
        const { start, text } = pasted, current = latest.current
        if (results.some(r => r.status === 'rejected') || current.text.slice(start, start + text.length) !== text) return
        const editor = textarea.current
        const caret = editor?.selectionStart
        update({ ...current, text: current.text.slice(0, start) + current.text.slice(start + text.length),
          files: [...current.files, ...results.map(r => r.value)] })
        if (editor && caret >= start + text.length) {
          const end = editor.selectionEnd
          requestAnimationFrame(() => {
            if (textarea.current === editor && editor.value === latest.current.text) editor.setSelectionRange(caret - text.length, end - text.length)
          })
        }
        return
      }
      const added = []
      for (const result of results) {
        if (result.status === 'fulfilled') added.push(result.value)
        else toast(result.reason.message)
      }
      update({ ...latest.current, files: [...latest.current.files, ...added] })
      textarea.current?.focus()
    } finally { setReading(n => n - 1) }
  }
  function paste(event) {
    const data = event.clipboardData
    if (!loaded || sending || composing.current) return
    // Explicit path text wins even when Windows also supplies files.
    const text = data.getData('text/plain').replace(/\r\n?/g, '\n')
    const editor = event.currentTarget, start = editor.selectionStart, end = editor.selectionEnd
    if (text && (editor.value[start - 1] === '@' || editor.value.slice(0, start).endsWith('@"') || text.startsWith('@'))) return
    const paths = text && text.length <= 65536 && pastedMediaPaths(text, session.cwd)
    if (!paths?.length) {
      if (data.files.length && !text.trim()) {
        event.preventDefault()
        void attach([...data.files], { clipboard: true })
      }
      return
    }
    event.preventDefault()
    const current = latest.current
    update({ ...current, text: current.text.slice(0, start) + text + current.text.slice(end) })
    setCaret(null)
    queueMicrotask(() => editor.setSelectionRange(start + text.length, start + text.length))
    void attach(paths, { clipboard: true, pasted: { start, text } })
  }
  async function pick(kind) {
    setMenu(null)
    try {
      const path = await window.forge.call('pick', { kind, multiple: kind === 'file' })
      if (path) await attach(Array.isArray(path) ? path : [path], { folder: kind === 'folder' })
    } catch (err) { toast(err.message) }
  }
  function restore(items, response) {
    if (items.length) {
      const restored = queuedDraft(items)
      const text = [restored.text, latest.current.text].filter(Boolean).join('\n\n')
      update({ ...latest.current, text, files: [...restored.files, ...latest.current.files] })
      textarea.current?.focus()
    }
    if (response.imagesDropped || response.truncated) toast('队列过大，OMP 未能返回全部内容')
  }
  async function stop() {
    setStopping(true)
    try {
      const result = await rpc('abort_and_restore_queue')
      restore([...result.steering, ...result.followUp], result)
    } catch (err) { toast(err.message) }
    finally { setStopping(false) }
  }
  function replace(value, done) {
    if (palette !== null) return setPalette(value)
    const text = mention ? draft.text.slice(0, mention.start) + value + draft.text.slice(mention.end) : value
    const end = (mention?.start || 0) + value.length
    update({ ...draft, text })
    setCaret(done ? null : end)
    requestAnimationFrame(() => {
      textarea.current?.focus()
      textarea.current?.setSelectionRange(end, end)
    })
  }
  function editQueued({text, files}) {
    dismiss()
    update({ text, files, saved: latest.current })
    textarea.current?.focus()
  }
  function promoteLatest() {
    if (!loaded || disabled || pending || reading || stopping || switching || working || draft.saved || menu || palette !== null) return
    // Enter can clear the editor before OMP acknowledges admission. Tie an
    // immediate correction to that send, never to an older visible queue row.
    const inflight = admitting.current
    if (inflight) {
      inflight.promote = true
      return
    }
    if (!busy && !queue?.followUp?.length) return
    void queueAction('latest')
  }
  function hostCommand(action) {
    const { id } = session
    if (action.event === 'rewind') window.dispatchEvent(new CustomEvent('forge:rewind', { detail: { id } }))
    else window.dispatchEvent(new CustomEvent('forge:command', { detail: { id, name: action.event, search: action.search } }))
  }
  // Resume only from the live render, so invocation sees the worker's command
  // aliases, mode flags, busy state and RPC callbacks, never the offline snapshot.
  useEffect(() => {
    if (refreshing || !waitingCommand) return
    if (waitingCommand.draft !== latest.current || waitingCommand.palette !== palette) {
      waitForCommand(null)
      return
    }
    const ready = waitingCommand.wait === 'worker' ? !offline : commands.ready
    if (!ready && !commands.error) return
    if (ready && pending) return
    waitForCommand(null)
    if (!ready) return toast(commands.error)
    if (!isCurrent() || blocked || composing.current) return toast('会话状态已变化，命令未执行。')
    void submit(waitingCommand.behavior, waitingCommand.value, true)
  }, [waitingCommand, offline, commands.ready, commands.error, draft, palette, refreshing, pending])
  async function submit(behavior = localStorage.getItem('forge.queue')==='steer'?'steer':'followUp', value = draft.text, resumed = false) {
    const separate = palette !== null
    if (blocked || (waitingCommand && !resumed) || (!separate && !hasDraft) || composing.current) return
    const files = separate ? [] : draft.files
    const call = separate ? parseCommand(value, commands.catalog) : parsed
    const wait = commandWait(call, offline, commands.ready)
    if (wait) {
      waitForCommand({draft, palette, behavior, value, wait})
      void commands.reload()
      return
    }
    let action
    try {
      if ((separate || resumed) && !call) throw new Error('请选择有效的命令')
      action = call ? invocation(call, state) : { type: 'prompt', params: { message: value }, acceptsFiles: true }
      if (files.length && !action.acceptsFiles) throw new Error('此命令无法携带附件。请移除附件或使用 Ctrl + Shift + P 单独执行。')
      if (busy && (action.mode || call?.command?.name === 'compact')) throw new Error('请等待本轮结束后再执行此命令')
      if (call?.command?.source === 'builtin' && /^(?:\/session\s+delete\b|\/share\b|\/forget-approvals\b)/.test(action.params?.message) && !await confirmAction('确认执行',`确认执行 ${action.params.message}？`)) return
      if (action.type === 'goal' && action.params.op === 'drop' && !await confirmAction('放弃目标','确认放弃当前目标？')) return
    } catch (err) { toast(err.message); return }
    // A slash command can run for minutes. Release the editor immediately,
    // just like the context menu, without clearing a later draft on return.
    if (action.type === 'compact') {
      if (!separate) update(draft.saved || {text:'', files:[]})
      dismiss()
      rememberCommand('compact')
      void onCompact(action.params)
      textarea.current?.focus()
      return
    }
    setSending(true)
    setMenu(null)
    try {
      if (action.mode) action = await switchMode(rpc, action.mode, action.args)
      if (action.type === 'prompt') {
        const media = files.filter(f => f.path && f.kind && !f.pathOnly && !f.image)
        const paths = files.filter(f => f.path && !f.kind && !f.image).map(f => f.path)
        const only = files.filter(f => f.path && f.kind && f.pathOnly).map(f => f.path)
        // A draft can outlive its source. OMP silently skips missing mentions.
        await Promise.all(media.map(async f => {
          try { await attachment(f.path) }
          catch { throw Error(`无法读取 ${f.name}，请检查文件或选择仅发送路径`) }
        }))
        const ids = files.filter(f => f.sessionId).map(f => f.sessionId)
        const refs = ids.length ? await window.forge.call('sessionReferences', { ids }) : ''
        // File and extension commands split only at a literal space. A newline
        // immediately after the name would send the raw invocation as prose.
        const delimiter = call && !call.args ? ' ' : '\n\n'
        const imagesByPath = new Set(), audio = new Set(), videos = new Set()
        for (const file of media) {
          if (file.kind === 'audio') audio.add(file.path)
          else if (file.kind === 'video') videos.add(file.path)
          else imagesByPath.add(fileMention(file.path))
        }
        const message = [action.params.message, refs, paths.length && `附件路径\n${paths.join('\n')}`,
          [...imagesByPath].join('\n'), audio.size && [audioHeader, ...audio].join('\n'),
          videos.size && [videoHeader, ...videos].join('\n'), only.length && `${pathOnlyHeader}\n${only.join('\n')}`].filter(Boolean).join(delimiter)
        const images = files.filter(f => f.image && !f.pathOnly).map(f => f.image)
        const preview = !call || call.command.name === 'queue'
        const cleared = preview && !separate && latest.current === draft
        const streamingBehavior = action.params.streamingBehavior || behavior
        const follow = cleared && busy && streamingBehavior === 'followUp' ? { promote:false } : null
        admitting.current = follow
        if (cleared) update(draft.saved || {text:'', files:[]})
        try {
          await sendPrompt({ message, ...(images.length ? { images } : {}), streamingBehavior }, preview, call ? '' : value)
        } catch (error) {
          if (cleared) {
            const current = latest.current
            update(current === draft.saved || (!current.text && !current.files.length) ? draft : {
              ...draft, text: [draft.text, current.text].filter(Boolean).join('\n\n'), files: [...draft.files, ...current.files]
            })
          }
          throw error
        } finally { admitting.current = null }
        if (follow?.promote) {
          if (queue?.followUp?.includes(message)) toast('队列中有相同内容，OMP 只能先引导第一条')
          else await queueAction('promote', message)
        }
      } else if (action.type === 'goal') {
        const result = await goalCommand(rpc, action.params)
        const goal = result.goal
        if (result.event) action = result
        else toast(goal?.objective ? `${goal.status === 'paused' ? '目标已暂停' : '当前目标'} · ${goal.objective}` : '当前没有目标')
      } else if (action.type === 'btw' || action.type === 'get_btw_history') {
        if (action.type === 'btw') await rpc('btw', action.params)
        setAside(true)
      } else if (action.type) {
        const result = await rpc(action.type, action.params)
        if (typeof result?.enabled === 'boolean') toast(`/${call.command.name} ${result.enabled ? '已开启' : '已关闭'}`)
      }
      if (action.event === 'tui') {
        if (busy) throw new Error('请等待本轮结束后再切换到原生终端')
        const prefill = action.args || !['/vibe','/plan','/loop'].includes(action.command)
        if (!await confirmAction('打开原生终端',`在同一会话的 OMP 原生终端${prefill ? '预填' : '进入'} ${action.command}？${prefill ? '请在终端确认后执行。' : ''}输入 /quit 返回桌面对话，OMP 可能会保留模式。`)) return
        await window.forge.call('enterNativeMode',{id:session.id,command:action.command,args:action.args})
      }
      if (action.notice) toast(action.notice)
      if (call) rememberCommand(call.command.name)
      if (!separate && latest.current === draft) update(draft.saved || { text: '', files: [] })
      dismiss()
      if (action.event === 'tui') return
      if (action.event) hostCommand(action)
      else if (action.tab) openTab(action.tab)
      else if (action.menu) setMenu(action.menu)
      else if (call && action.type !== 'prompt') refresh().catch(err => toast(err.message))
    } catch (err) { toast(err.message) }
    finally {
      setSending(false)
      if (!action.menu && !action.event && !action.tab) textarea.current?.focus()
    }
  }
  const metrics = useMemo(() => usageMetrics(state, lastAssistant), [state, lastAssistant])
  return <div ref={box} className="oc-compose-wrap" onKeyDown={e => {
    if (e.nativeEvent.isComposing || composing.current || e.keyCode === 229) { e.stopPropagation(); return }
    if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyM' && !switching) {
      e.preventDefault(); e.stopPropagation()
      if (!e.repeat) toggle('model')
      return
    }
    if (e.key === 'Escape' && (menu || suggesting || waitingCommand)) { waitForCommand(null); closeSuggestions(); e.stopPropagation() }
  }}>
    {aside && <SideQuestions id={session.id} rpc={rpc} toast={toast} close={() => setAside(false)}/>}
    <Queue queue={queue} action={queueAction} editing={!!draft.saved} disabled={!loaded || sending || stopping || working || !!reading || disabled}/>
    {submitting && <div className="oc-queue"><div><small>{submitting.queue === 'steering' ? '正在引导' : '正在排队'}</small><span>{submitting.text || '图片附件'}</span></div></div>}
    <div className={'oc-compose' + (drag ? ' oc-drag' : '')}>
      {draft.saved && <div className="oc-edit-banner"><Pencil/><span>已撤回 · 编辑后重新发送，原草稿已暂存</span>
        <button disabled={sending || !!reading} onClick={async () => { if (await confirmAction('放弃编辑','放弃这条已撤回的消息并恢复原草稿？')) { update(draft.saved); closeSuggestions() } }}>放弃编辑</button>
      </div>}
      {draft.files.length > 0 && <div className="oc-attachments" data-media-group="">{draft.files.map((file, i) => <span key={i} title={file.sessionId ? `${file.name}\n${file.sessionId}` : file.path || file.name}>
        {!file.pathOnly && (file.image || file.thumbnail || file.kind === 'image' || file.kind === 'video') ? <AttachmentImage file={file}/> : <>
          {file.sessionId ? <MessageSquareText/> : file.pathOnly ? <Link2/> : file.kind === 'audio' ? <AudioLines/> : <File/>}
          <span>{file.name}</span>
        </>}
        {file.kind && <button className="oc-attach-mode" disabled={sending} title={file.pathOnly ? '作为媒体附件发送' : '仅发送路径'} onClick={() => update({ ...draft,
          files: draft.files.map((f, index) => index === i ? { ...f, pathOnly: !f.pathOnly } : f) })}>
          {file.pathOnly ? '仅路径' : <Link2/>}</button>}
        <button disabled={sending} className="icon" title={file.sessionId ? '移除会话引用' : '移除附件'} onClick={() => update({ ...draft, files: draft.files.filter((_, index) => index !== i) })}><X/></button>
      </span>)}</div>}
      <textarea ref={textarea} rows={1} readOnly={!loaded} value={draft.text}
        placeholder={drag === 'session' ? '释放以引用会话' : drag ? '释放以添加附件' : !hasDraft && !draft.saved && queue?.followUp?.length ? 'Alt + Enter 将最后一条排队消息改为引导' : busy ? (localStorage.getItem('forge.queue')==='steer'?'Enter 引导 · Shift + Enter 换行':'Enter 排队 · Alt + Enter 引导 · Shift + Enter 换行') : '输入消息，/ 选择命令，@ 引用文件或会话'}
        aria-label="消息" aria-autocomplete="list" aria-controls={suggesting ? menuId : undefined} aria-activedescendant={suggesting ? active : undefined}
        onFocus={() => { setMenu(null); setPalette(null) }}
        onCompositionStart={() => { composing.current = true; setCaret(null) }}
        onCompositionEnd={e => { composing.current = false; setCaret(e.currentTarget.selectionStart) }}
        onChange={e => { update({ ...draft, text: e.target.value }); if (!composing.current) setCaret(e.target.selectionStart) }}
        onClick={e => setCaret(e.currentTarget.selectionStart === e.currentTarget.selectionEnd ? e.currentTarget.selectionStart : null)}
        onPaste={paste}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || composing.current || e.keyCode === 229) return
          if (suggestion.current?.keyDown(e)) { e.preventDefault(); e.stopPropagation(); return }
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) setCaret(null)
          if (e.key !== 'Enter' || e.shiftKey) return
          e.preventDefault()
          if (e.repeat) return
          if (e.altKey && !e.ctrlKey && !e.metaKey && !hasDraft && !e.currentTarget.value) {
            e.stopPropagation()
            promoteLatest()
          } else submit(e.altKey ? 'steer' : undefined)
        }}/>
      <div className="oc-controls">
        <button className="icon" title="添加文件或文件夹" disabled={sending || !loaded} onClick={() => toggle('attach')}>{reading ? <BusyDots/> : <Paperclip/>}</button>
        <button className="oc-model" aria-label="选择模型" aria-haspopup="dialog" title={`${model?.provider || ''}/${model?.id || '选择模型'} · Alt+M`} aria-keyshortcuts="Alt+M" disabled={switching} onClick={() => toggle('model')}><span>{model?.id || '选择模型'}</span><ChevronDown/></button>
        <button className="oc-effort" title="推理强度" aria-expanded={menu === 'effort'} aria-invalid={!!effortError} disabled={switching} onClick={() => toggle('effort')}>
          <Brain/><span title={effortError || levelHint || level}>{efforts[level] || level || '默认'}{efforts[level] && <small> · {level}</small>}{effortError && ' · 不可用'}</span><ChevronDown/>
        </button>
        <button className="oc-effort oc-permission" aria-label={approvalLabel} title={approvalLabel+' · 当前会话的工具权限'} disabled={switching||sending} onClick={()=>toggle('approval')}>{approval==='yolo'?<ShieldCheck/>:<ShieldQuestion/>}<span>{approvalLabel}</span><ChevronDown/></button>
        <div ref={setFuseHost} style={{display:'contents'}}/>
        <div className="oc-actions">
          <UsageButton metrics={metrics} expanded={menu === 'stats'} onClick={() => toggle('stats')}/>
          {(busy || sending) && <button className="oc-stop" disabled={stopping} onClick={stop} title="停止并撤回排队的消息"><Square fill="currentColor"/></button>}
          {(!busy || hasDraft) && <button className="oc-send" title={waitingCommand ? '命令已提交，连接后自动执行 · Esc 取消' : busy ? (localStorage.getItem('forge.queue')==='steer'?'Enter 引导':'Enter 排队 · Alt + Enter 引导') : '发送 · Enter'} disabled={blocked || !!waitingCommand || !hasDraft} onClick={() => submit()}>{waitingCommand ? <BusyDots/> : <ArrowUp/>}</button>}
        </div>
      </div>
    </div>
    {suggesting && <CommandMenu ref={suggestion} id={menuId} commands={{ ...commands, catalog: menuCatalog }} value={palette ?? draft.text} palette={palette !== null}
      mention={mention} cwd={session.cwd} sid={sid} replace={replace} submit={value => submit(undefined, value)} close={closeSuggestions} setActive={setActive}/>}
    {!refreshing && menu === 'model' && <ModelPicker id={session.id} restoreCwd={offline ? session.cwd : undefined} current={model} onSelect={selectModel} onRefreshed={() => { if (!offline) refresh() }} onClose={() => {setMenu(null); textarea.current?.focus()}}/>}
    {menu && menu !== 'model' && <div className={`oc-pop oc-pop-${menu}`}>
      {menu === 'attach' && <><button onClick={() => pick('file')}><File/>添加文件</button><button onClick={() => pick('folder')}><FolderOpen/>添加文件夹</button></>}
      {menu === 'effort' && <>
        {effortError ? <p role="alert">{effortError}</p> : levelHint && <p>{levelHint}</p>}
        {thinkingLevels?.map(value => <button key={value} title={effortHint(cachedModel || model, value) || undefined}
          aria-pressed={value === level} onClick={() => change('set_thinking_level', { level: value })}>
          {efforts[value] || value}{efforts[value] && <small>{value}</small>}{value === level && <Check/>}
        </button>)}
        {!thinkingLevels?.length && <>
          <p>{thinkingLevels ? '该模型没有可调的思考档位。' : '未获取到模型档位，请选择模型或刷新目录。'}</p>
          <button onClick={() => toggle('model')}>选择模型<ChevronDown/></button>
        </>}
      </>}
      {menu==='approval' && [['yolo','最大放权','自动批准工具及文件操作，保留显式禁写规则'],['always-ask','要求许可','写入文件、执行命令等操作前询问']].map(([value,title,note])=><button key={value} onClick={()=>changeApproval(value)}><span>{title}<small>{note}</small></span>{approval===value&&<Check/>}</button>)}
      {menu === 'stats' && <Stats state={state} metrics={metrics} rpc={rpc} busy={busy || disabled} compact={() => { setMenu(null); onCompact() }} openTab={tab => { setMenu(null); openTab(tab) }}/>}
    </div>}
  </div>
}
