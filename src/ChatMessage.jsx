import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { countMessageText, markdownBody } from './messageCount.mjs'
import { mentionFiles } from './attachmentPaths.mjs'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { ArrowUpRight, Bot, Check, ChevronRight, CircleAlert, Copy, CornerUpRight, GitFork, Globe, Terminal } from 'lucide-react'
import { Link, ReferenceText, linkPaths } from './ReferenceLinks.jsx'
import { buildSingleToolReview, displayToolName, fileBadge, toolArgumentText, toolSummary } from './toolSummary.js'
export { fileBadge }
import { StaggerText, StreamRevealProvider, useBlockReveal } from './streamReveal.jsx'
export { useChatLinks } from './ReferenceLinks.jsx'

import { blocks, messageText, thinkingStatus, thinkingText, toolText } from './ompMessage.js'
export { messageText, publicThinking } from './ompMessage.js'

const plugins = [remarkGfm, linkPaths]

function CopyButton({ text, getText }) {
  const [done, setDone] = useState(false)
  const [error, setError] = useState('')
  async function copy() {
    try {
      await navigator.clipboard.writeText(getText ? getText() : text)
      setDone(true)
      setTimeout(() => setDone(false), 1400)
    } catch (e) { setError(e.message) }
  }
  return <button type="button" className="icon" title={error || (done ? '已复制' : '复制')} onClick={copy}>
    {error ? <CircleAlert/> : done ? <Check/> : <Copy/>}
  </button>
}
function Code({ children, ...props }) {
  return <code>{props['data-forge-code'] ? <ReferenceText text={String(children)} mode="code"/> : children}</code>
}
const StreamingCode = React.createContext(false)
function CodeBlock({ node }) {
  const code = node.children[0]
  const language = code.properties?.className?.[0]?.replace(/^language-/, '')
  const text = code.children?.[0]?.value?.replace(/\n$/, '') || ''
  const follow = React.useContext(StreamingCode)
  const viewport = useTailScroll(text, follow)
  const reveal = useBlockReveal()
  return <div className="oc-code" style={reveal}><div>{language || '代码'}<CopyButton text={text}/></div><pre {...viewport}><code><ReferenceText text={text}/></code></pre></div>
}
function RevealParagraph({ node, children, ...props }) {
  return <p {...props}><StaggerText>{children}</StaggerText></p>
}
function revealHeading(Tag) {
  return function Heading({ node, children, ...props }) {
    return <Tag {...props}><StaggerText>{children}</StaggerText></Tag>
  }
}
function RevealListItem({ node, children, style, ...props }) {
  const reveal = useBlockReveal()
  return <li {...props} style={reveal ? { ...style, ...reveal } : style}><StaggerText>{children}</StaggerText></li>
}
function RevealBlockquote({ node, children, style, ...props }) {
  const reveal = useBlockReveal()
  return <blockquote {...props} style={reveal ? { ...style, ...reveal } : style}>{children}</blockquote>
}
function RevealHr({ node, style, ...props }) {
  const reveal = useBlockReveal()
  return <hr {...props} style={reveal ? { ...style, ...reveal } : style}/>
}
function RevealTable({ children }) {
  const reveal = useBlockReveal()
  return <div className="oc-table" style={reveal}><table>{children}</table></div>
}
const components = {
  a: Link, pre: CodeBlock, code: Code,
  p: RevealParagraph,
  h1: revealHeading('h1'), h2: revealHeading('h2'), h3: revealHeading('h3'),
  h4: revealHeading('h4'), h5: revealHeading('h5'), h6: revealHeading('h6'),
  li: RevealListItem, blockquote: RevealBlockquote, hr: RevealHr,
  img: ({src, alt}) => <Link href={src}>{alt || src}</Link>,
  table: RevealTable
}
const identity = url => url
function coalesceRecoveredText(content) {
  if (!content.some(b => b?.recovered)) return content
  const merged = []
  for (const block of content) {
    const prev = merged.at(-1)
    if (block?.type === 'text' && prev?.type === 'text' && (block.recovered || prev.recovered) &&
        !block.hidden && !block.redacted && block.display !== false &&
        !prev.hidden && !prev.redacted && prev.display !== false) {
      merged[merged.length - 1] = { ...prev, text: (prev.text || '') + (block.text || ''), recovered: true }
    } else merged.push(block)
  }
  return merged
}
// Collect visible text during the same synchronous Markdown pass that produces
// the reply. Streaming code keeps its existing scroll context and element keys.
function prepareText(m, user) {
  const content = coalesceRecoveredText(blocks(m))
  const countable = (user || m.role === 'assistant') && !m.hidden && !m.redacted && m.display !== false
  const parts = []
  const rendered = content.map((block, i) => {
    if (block.type !== 'text' || !block.text) return null
    const include = countable && !block.hidden && !block.redacted && block.display !== false
    if (user) {
      if (include) parts.push(block.text)
      return <PlainText key={i} text={block.text}/>
    }
    const collect = () => tree => { parts.push(markdownBody(tree)) }
    const children = Markdown({ children:block.text, remarkPlugins:plugins, components,
      urlTransform:identity, skipHtml:true, rehypePlugins:include ? [collect] : [] })
    return <div key={i} className="oc-markdown">{children}</div>
  })
  return {content, rendered, count:countable ? countMessageText(parts.join('\n'),user) : null}
}
function PlainText({ text }) {
  return <div className="oc-plain"><ReferenceText text={text}/></div>
}
function imageError(path) {
  return <span className="oc-error">图片无法加载{path && ` · ${path}`}</span>
}

function Image({ block, path }) {
  if (typeof block.data !== 'string' || !block.data || !/^image\/(png|jpeg|jpg|webp|gif|avif)$/i.test(block.mimeType)) return imageError(path)
  const data = block.data.replace(/^data:[^;,]+;base64,/, '')
  if (data.startsWith('blob:')) {
    const hash = /^blob:sha256:([a-f0-9]{64})$/.exec(data)?.[1]
    return hash ? <BlobImage key={hash} hash={hash} mimeType={block.mimeType} path={path}/> : imageError(path)
  }
  return <ImagePreview source={`data:${block.mimeType};base64,${data}`} path={path}/>
}

// Resolve live references only while the image is visible in an expanded card.
// A new digest remounts this component, so late reads cannot replace a newer image.
function BlobImage({ hash, mimeType, path }) {
  const [data, setData] = useState(null)
  useEffect(() => {
    let active = true
    window.forge.call('readImageBlob', { hash }).then(value => {
      if (active) setData(value || '')
    }, () => { if (active) setData('') })
    return () => { active = false }
  }, [hash])
  if (data === null) return <small>正在加载图片…</small>
  return data ? <ImagePreview source={`data:${mimeType};base64,${data}`} path={path}/> : imageError(path)
}

function ImagePreview({ source, path }) {
  const [failed, setFailed] = useState(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!open) return
    const close = event => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('keydown', close)
    return () => document.removeEventListener('keydown', close)
  }, [open])
  if (failed === source) return imageError(path)
  const preview = open && typeof document !== 'undefined' ? createPortal(
    <div className="oc-image-lightbox" role="dialog" aria-modal="true" aria-label="图片预览" onClick={event => { if (event.target === event.currentTarget) setOpen(false) }}>
      <button type="button" className="oc-image-lightbox-close" aria-label="关闭图片预览" title="关闭图片预览" onClick={() => setOpen(false)}>×</button>
      <img className="oc-image-lightbox-image" src={source} alt="图片附件大图"/>
    </div>, document.body) : null
  return <>
    <button type="button" className="oc-image" onClick={() => setOpen(true)} title={path || '在页面内放大查看'}>
      <img loading="lazy" src={source} alt="图片附件" onError={() => { setOpen(false); setFailed(source) }}/>
    </button>
    {preview}
  </>
}

function chatSessionId(args, result) {
  if (result?.details?.source === 'agy' || (args.action === 'history' && !result?.details?.sessionId)) return ''
  const value = result?.details?.sessionId || args.sessionId
  const id = typeof value === 'string' && value.trim().replace(/^session:\/\//i,'').toLowerCase()
  return /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) ? id : ''
}

function toolLinks(args, result, text, name, execution) {
  if (name.replace(/^functions\./,'') === 'forge_chat') return { jobId: undefined, agents: [] }
  const agents = new Set(execution?.agents)
  const details = result?.details
  if (name === 'task' || name === 'subagent') {
    for (const task of [args, ...(Array.isArray(args.tasks) ? args.tasks : []), ...(Array.isArray(details?.results) ? details.results : [])]) {
      const id = task?.subagentId || task?.id
      if (id) agents.add(String(id))
    }
    for (const [, id] of text.matchAll(/agent:\/\/([\w.-]+)/g)) agents.add(id)
    for (const [, id] of text.matchAll(/^\s*(?:- |Spawned agent )`([^`]+)`\s*\(job `[^`]+`\)/gm)) agents.add(id)
  }
  return { jobId: execution?.jobId, agents: [...agents] }
}
// Each nested viewport follows independently. The chat batches token updates
// per frame, so align before paint instead of restarting a smooth scroll per token.
function useTailScroll(text, follow) {
  const ref = useRef(null)
  const pinned = useRef(true)
  const previous = useRef(null)
  useLayoutEffect(() => {
    const node = ref.current
    // The last fragment and the end event can arrive in the same frame. Do
    // not move newly opened history or compete with a search jump (null).
    const finalUpdate = follow === false && previous.current?.follow && previous.current.text !== text
    previous.current = { follow, text }
    if ((follow || finalUpdate) && pinned.current && node.clientHeight) node.scrollTop = node.scrollHeight
  }, [text, follow])
  useLayoutEffect(() => {
    if (!follow) return
    const node = ref.current
    const observer = new ResizeObserver(() => {
      if (pinned.current && node.clientHeight) node.scrollTop = node.scrollHeight
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [follow])
  function onScroll({ currentTarget: node }) {
    if (node.clientHeight) pinned.current = node.scrollHeight - node.clientHeight - node.scrollTop <= 3
  }
  return { ref, onScroll }
}
const StreamText = memo(function StreamText({ as: Tag, text, error, follow, plain, fadeMask = false }) {
  const viewport = useTailScroll(text, follow)
  const [fade, setFade] = useState({ top: false, bottom: false })
  const syncFade = node => {
    if (!fadeMask || !node) return
    const top = node.scrollTop > 4
    const bottom = node.scrollHeight - node.clientHeight - node.scrollTop > 4
    setFade(prev => prev.top === top && prev.bottom === bottom ? prev : { top, bottom })
  }
  useLayoutEffect(() => {
    if (!fadeMask) return
    const node = viewport.ref.current
    if (!node) return
    syncFade(node)
    if (typeof ResizeObserver === 'undefined') return
    const obs = new ResizeObserver(() => syncFade(node))
    obs.observe(node)
    return () => obs.disconnect()
  }, [fadeMask, text])
  const maskImage = !fadeMask ? undefined
    : fade.top && fade.bottom ? 'linear-gradient(to bottom, transparent, black 10%, black 90%, transparent)'
    : fade.top ? 'linear-gradient(to bottom, transparent, black 10%)'
    : fade.bottom ? 'linear-gradient(to bottom, black 90%, transparent)' : undefined
  return <Tag
    ref={viewport.ref}
    onScroll={e => { viewport.onScroll(e); syncFade(e.currentTarget) }}
    style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined}
    className={error ? 'oc-error' : undefined}>{plain ? text : <ReferenceText text={text}/>}</Tag>
})

function Thinking({ message, block, process, reveal, onExpand }) {
  const [manual, setManual] = useState(null)
  const [hovered, setHovered] = useState(false)
  const prevLive = useRef(!!process?.live)
  useEffect(() => {
    const live = !!process?.live
    if (prevLive.current && !live) setManual(null)
    prevLive.current = live
  }, [process?.live])
  const autoActive = !!process?.active
  const [hoverHold, setHoverHold] = useState(false)
  useEffect(() => {
    if (autoActive && hovered) setHoverHold(true)
    else if (!hovered) setHoverHold(false)
  }, [autoActive, hovered])
  const open = reveal || (process?.manual ?? manual ?? (autoActive || hoverHold))
  const content = thinkingText(message, block)
  const text = /\S/.test(content) ? content : ''
  const ms = Number(block.duration)
  const [seconds,setSeconds] = useState(0)
  useEffect(()=>{
    if(!process?.live)return
    const since = Date.now()
    const timer = setInterval(()=>setSeconds(Math.floor((Date.now()-since)/1000)),1000)
    return ()=>clearInterval(timer)
  },[process?.live])
  const compactTime = ms > 0 ? (ms < 1000 ? Math.round(ms)+'ms' : Math.max(1, Math.round(ms/1000))+'s') : ''
  const label = block.summary === true ? '思考摘要' : '思考过程'
  const title = process?.inTray
    ? (process?.live ? '思考中' + (seconds ? ` ${seconds}s` : '') : compactTime ? `思考了 ${compactTime}` : text ? label : '已思考')
    : (text ? label + (process?.live ? ' · 生成中' : compactTime ? ` · ${compactTime}` : '')
      : process?.live ? '思考中'+(seconds ? ` ${seconds}s` : '') : compactTime ? '思考了 '+compactTime : '已思考')
  if(!text)return <section className="oc-thinking oc-thinking-status" role="status">
    <span className={process?.live ? 'ot-shimmer' : undefined}>{title}</span>
  </section>
  return <section className={'oc-thinking' + (process?.inTray ? ' oc-thinking-tray' : '')}
    onPointerEnter={() => setHovered(true)}
    onPointerLeave={() => setHovered(false)}>
    <button type="button" aria-expanded={open} onClick={() => {onExpand?.(!open);setManual(!open)}}>
      <span className={process?.live ? 'ot-shimmer' : undefined}>{title}</span><ChevronRight className="oc-chevron"/>
    </button>
    {open && <StreamText as="div" text={text} follow={reveal ? null : !!process?.live} fadeMask/>}
  </section>
}

export function ToolFiles({files,limit=Infinity,range='',diff=null,diffSelected=false,onOpenDiff=null}) {
  if(!files.length)return null
  const hasDiff = diff && (diff.additions > 0 || diff.deletions > 0)
  return <span className="or-paths">{files.slice(0,limit).map((file, idx)=>{
    const web=/^https?:\/\//i.test(file)
    let label=file.split(/[\\/]/).filter(Boolean).at(-1) || file
    if(web){
      try{
        const url=new URL(file)
        label=url.pathname.split('/').filter(Boolean).at(-1) || url.host
        label=decodeURIComponent(label)
      }catch{ /* Keep the original segment for malformed URL escapes. */ }
    }
    return <Link key={file} href={file}>{label}{idx === 0 && range && <span className="or-range" aria-hidden="true">{range}</span>}{web&&<Globe className="or-web" aria-hidden="true"/>}</Link>
  })}{hasDiff && (onOpenDiff
    ? <button type="button" className={'or-diff or-diff-btn' + (diffSelected ? ' is-selected' : '')} aria-pressed={diffSelected}
        title="点击在内置浏览器中审查此变更"
        aria-label={`审查变更：新增 ${diff.additions} 行，删除 ${diff.deletions} 行`}
        onClick={e => { e.stopPropagation(); onOpenDiff() }}>
        <span className="or-add">+{diff.additions}</span><span className="or-del">-{diff.deletions}</span>
      </button>
    : <span className="or-diff" aria-label={`新增 ${diff.additions} 行，删除 ${diff.deletions} 行`}><span className="or-add">+{diff.additions}</span><span className="or-del">-{diff.deletions}</span></span>
  )}{files.length>limit && <span className="or-more" title={files.slice(limit).join('\n')}>等 {files.length} 处</span>}</span>
}

function extractSubagentDispatch(op, args = {}, response = null, agents = []) {
  if (op === 'fuse_dispatch') {
    const items = []
    if (args.name || args.task) {
      items.push({
        id: args.name || '二级指挥官',
        role: args.role || args.delivery || 'captain',
        summary: args.i || args.rolePrompt?.split('\n', 1)[0] || '',
        prompt: typeof args.task === 'string' ? args.task.trim() : '',
        canOpen: false
      })
    }
    if (Array.isArray(args.plan?.tasks)) {
      for (const w of args.plan.tasks) {
        if (!w || typeof w !== 'object') continue
        items.push({
          id: w.name || '三级成员',
          role: w.role || w.agent || 'worker',
          summary: w.i || w.solutionSpace || '',
          prompt: typeof w.task === 'string' ? w.task.trim() : '',
          canOpen: false
        })
      }
    }
    const sharedContext = typeof args.plan?.context === 'string' ? args.plan.context.trim() : ''
    const headline = items.map(it => it.summary ? `${it.id}（${it.summary.slice(0, 18)}）` : it.id).slice(0, 3).join('、')
    return { sharedContext, items, headline }
  }

  const progress = Array.isArray(response?.details?.progress) ? response.details.progress : []
  const rawTasks = Array.isArray(args.tasks) && args.tasks.length
    ? args.tasks
    : (args.task || args.prompt || args.description || args.name || args.subagentId ? [args] : [])
  const total = Math.max(rawTasks.length, progress.length, agents.length)
  const items = []
  for (let i = 0; i < total; i++) {
    const t = rawTasks[i] || {}
    const p = progress[i] || {}
    const id = String(t.name || t.subagentId || t.id || p.id || agents[i] || `子代理 #${i + 1}`)
    const openId = agents.includes(id) ? id : (agents[i] || (p.id ? String(p.id) : ''))
    const role = t.agent || p.agent || ''
    const summary = String(t.i || t.description || t.solutionSpace || '').trim().split('\n', 1)[0]
    const prompt = String(t.task || t.prompt || p.assignment || p.task || '').trim()
    items.push({ id, openId, role, summary, prompt, canOpen: !!openId })
  }
  const sharedContext = typeof args.context === 'string' ? args.context.trim() : ''
  const headline = items.map(it => {
    const brief = it.summary ? it.summary.slice(0, 22) : ''
    return brief ? `${it.id}（${brief}）` : it.id
  }).slice(0, 3).join('、') + (items.length > 3 ? ` 等 ${items.length} 个` : '')
  return { sharedContext, items, headline }
}

const ToolCard = memo(function ToolCard({ call, execution, result, openTab, reveal, process, onExpand, selectedDiffKey, onOpenDiffReview }) {
  const [open, setOpen] = useState(null)
  function toggle() {
    onExpand?.(!expanded)
    setOpen(!expanded)
  }
  const name = displayToolName(call?.name || result?.toolName || execution?.toolName || '工具')
  const args = execution?.args || call?.arguments || {}
  const response = result || execution?.result || execution?.partialResult
  const text = toolText(execution, result)
  const { jobId, agents } = toolLinks(args, response, text, name, execution)
  const op = name.replace(/^functions\./, '')
  const chat = op === 'forge_chat'
  const status = chat && response?.details?.status
  const error = response?.isError || execution?.isError || ['failed','cancelled','interrupted'].includes(status)
  const running = process?.live ?? (!result && execution?.running)
  const rawIntent = call?.intent || execution?.intent || call?.arguments?.intent || call?.arguments?.toolSummary || call?.arguments?.i || args.toolSummary || args.i
  const {files,verb,detail:brief,intent,range,diff,matches}=toolSummary(name,args,response,rawIntent)
  const stepDiffKey = diff && files.length ? `step:${call?.id || result?.toolCallId || files[0]}` : ''
  const openStepDiff = stepDiffKey && (onOpenDiffReview || openTab) ? () => {
    const review = buildSingleToolReview(name, args, response, stepDiffKey)
    if (!review) return
    const label = review.files[0]?.name || '变更'
    if (onOpenDiffReview) onOpenDiffReview(stepDiffKey, review, label)
    else openTab({ kind: 'browser', key: 'browser:diff-review', title: `审查 · ${label}`, url: `forge://review/${encodeURIComponent(label)}`, review })
  } : null
  const sessionId = chat ? chatSessionId(args, response) : ''
  const agentCall = op === 'task' || op === 'subagent' || op === 'fuse_dispatch'
  const isSearchOp = op === 'grep' || op === 'find' || op === 'glob'
  const dispatch = agentCall ? extractSubagentDispatch(op, args, response, agents) : null
  // Keep subagent dispatch cards expanded by default so the user always sees
  // the dispatched subagent prompt(s) immediately, even when async launch finishes in 2ms.
  const expanded = reveal || (process?.manual ?? open ?? (agentCall ? true : (!process?.inTray && !!process?.active)))
  const argumentText = expanded && toolArgumentText(call, execution, running)
  const images = Array.isArray(response?.content) && response.content.filter(b => b.type === 'image').length
  const count = dispatch?.items.length || agents.length || args.tasks?.length || 1
  const title = op === 'fuse_dispatch'
    ? (error ? '派单失败' : running ? '正在派发子代理' : '已派发子代理')
    : agentCall ? (error?'启动失败':running?'正在启动':'已启动')+' '+count+' 个子代理'
    : status === 'review_required' ? '已查看对话' : (error?'未能':running?'正在':'已')+verb
  const inlineSummary = agentCall
    ? dispatch?.headline
    : (!files.length ? brief : (isSearchOp && intent ? intent : ''))
  const fileLimit = isSearchOp ? (inlineSummary ? 1 : 2) : 3
  return <section className={'oc-tool' + (agentCall ? ' oc-tool-agent' : '')}>
    <div className={'oc-tool-line' + (expanded ? ' oc-tool-open' : '')} onClick={e => { if (!e.target.closest('a,button')) toggle() }}>
      <button type="button" onClick={toggle} aria-expanded={expanded} title={[name,inlineSummary || brief,files.join('; ')].filter(Boolean).join(' · ')}>
        {error && <CircleAlert className="oc-error"/>}<b className={running ? 'ot-shimmer' : undefined}>{title}</b>
        {inlineSummary && <span className={running ? 'ot-shimmer' : undefined}>{inlineSummary}</span>}
        {!!images && <span>{images} 张图片</span>}
        {!files.length && matches === 0 && <ChevronRight className="oc-chevron"/>}
      </button>
      <ToolFiles files={files} limit={fileLimit} range={range} diff={diff} diffSelected={!!stepDiffKey && selectedDiffKey === stepDiffKey} onOpenDiff={openStepDiff}/>
      {matches > 0 && <small className="oc-tool-count">{matches} 项结果</small>}
      {(files.length > 0 || matches > 0) && <button type="button" className="oc-tool-caret" tabIndex={-1} aria-hidden="true" onClick={toggle}><ChevronRight className="oc-chevron"/></button>}
      {sessionId && <Link href={`session://${sessionId}`}>查看对话</Link>}
    </div>
    {expanded && agentCall && dispatch && (dispatch.items.length > 0 || dispatch.sharedContext) && <div className="oc-agent-dispatch" data-agents="true">
      {dispatch.sharedContext && <div className="oc-agent-context">
        <div className="oc-agent-label">共享背景提示词</div>
        <pre>{dispatch.sharedContext}</pre>
      </div>}
      {dispatch.items.map((item, i) => <div key={item.id + ':' + i} className="oc-agent-card">
        <div className="oc-agent-head">
          <span className="oc-agent-title">
            <Bot/>
            <strong>{item.id}</strong>
            {item.role && <small className="oc-agent-role">{item.role}</small>}
            {item.summary && <span className="oc-agent-summary">{item.summary}</span>}
          </span>
          {item.canOpen && openTab && <button type="button" className="oc-agent-open" onClick={() => openTab({ kind: 'agent', agentId: item.openId, title: item.id })}>查看子代理<ArrowUpRight/></button>}
        </div>
        {item.prompt && <pre className="oc-agent-prompt">{item.prompt}</pre>}
      </div>)}
    </div>}
    {expanded && !agentCall && jobId && <div className="oc-tool-links">
      <button onClick={() => openTab({ kind: 'job', jobId, title: brief?.slice(0, 48) || name })}><Terminal/>{running ? '实时输出' : '查看输出'}<ArrowUpRight/></button>
    </div>}
    {expanded && (!agentCall || (!dispatch?.items.length && !dispatch?.sharedContext) || error || reveal) && <div className="oc-tool-detail">
      {(!agentCall || (!dispatch?.items.length && !dispatch?.sharedContext)) && argumentText && <StreamText as="pre" plain text={argumentText} follow={reveal ? null : !!running}/>}
      {text && <div><CopyButton text={text}/><StreamText as="pre" text={text} error={error} follow={reveal ? null : !!running}/></div>}
      {Array.isArray(response?.content) && response.content.map((block, i) => block.type === 'image' && <Image key={i} block={block}/>)}
    </div>}
  </section>
})

function formatRelativeTime(date, now) {
  const diffSec = Math.max(0, Math.floor((now - date.getTime()) / 1000))
  if (diffSec < 60) return '刚刚'
  const min = Math.floor(diffSec / 60)
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  const day = Math.floor(hr / 24)
  if (day < 30) return `${day} 天前`
  return date.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })
}

function RelativeTime({ stamp, title }) {
  const [now, setNow] = useState(Date.now)
  const timestamp = stamp.getTime()
  useEffect(() => {
    const age = Math.max(0, Date.now() - timestamp)
    if (age >= 30 * 86400000) return
    const unit = age < 3600000 ? 60000 : age < 86400000 ? 3600000 : 86400000
    const id = setTimeout(() => setNow(Date.now()), unit - age % unit)
    return () => clearTimeout(id)
  }, [timestamp, now])
  return <time title={title} dateTime={stamp.toISOString()}>{formatRelativeTime(stamp, now)} · {stamp.toTimeString().slice(0,8)}</time>
}

function UserBubbleBody({ children, text }) {
  const ref = useRef(null)
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node || expanded) return
    const check = () => setOverflowing(node.scrollHeight > node.clientHeight + 2)
    check()
    if (typeof ResizeObserver === 'undefined') return
    const obs = new ResizeObserver(check)
    obs.observe(node)
    return () => obs.disconnect()
  }, [text, expanded])
  useEffect(() => {
    if (!expanded) return
    const collapse = () => {
      if (ref.current) ref.current.scrollTop = 0
      setExpanded(false)
    }
    function onMouseDown(e) {
      const target = e.target
      if (!target || ref.current?.contains(target)) return
      const bubble = ref.current?.closest('.oc-user')
      if (bubble?.querySelector('.oc-message-actions')?.contains(target)) return
      if (target.closest?.('dialog[open], [role="dialog"], [role="menu"], .oc-pop')) return
      collapse()
    }
    function onKey(e) {
      if (e.key === 'Escape' && !e.defaultPrevented) collapse()
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [expanded])
  const canExpand = overflowing && !expanded
  function onClick(e) {
    if (!canExpand) return
    const interactive = e.target.closest?.('a, button, [role="button"]')
    if (interactive && interactive !== e.currentTarget && e.currentTarget.contains(interactive)) return
    if (window.getSelection()?.isCollapsed === false) return
    e.stopPropagation()
    setExpanded(true)
  }
  function onKeyDown(e) {
    if (!canExpand || e.target !== e.currentTarget) return
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      e.stopPropagation()
      setExpanded(true)
    }
  }
  return <div
    ref={ref}
    className={'oc-body' + (canExpand ? ' oc-user-collapsible' : '') + (expanded ? ' oc-user-expanded' : '')}
    tabIndex={canExpand || expanded ? 0 : undefined}
    aria-expanded={overflowing || expanded ? expanded : undefined}
    aria-label={canExpand ? '点击展开完整消息' : undefined}
    title={canExpand ? '点击展开完整消息' : undefined}
    onClick={canExpand ? onClick : undefined}
    onKeyDown={canExpand ? onKeyDown : undefined}
  >
    {children}
    {expanded && <div className="oc-user-collapse-bar">
      <button type="button" onClick={e => { e.stopPropagation(); if (ref.current) ref.current.scrollTop = 0; setExpanded(false) }}>收起</button>
    </div>}
  </div>
}

export const ChatMessage = memo(function ChatMessage({ message: m, streaming, animate, liveReply, inlineProgress, footerSlot, actions, duration, resultMap, active, openTab, selectedDiffKey, onOpenDiffReview, onFork, onInherit, readonly, disabled, revealMatch, process, onExpand }) {
  const [showNotice, setShowNotice] = useState(false)
  const user = m.role === 'user' && m.attribution !== 'agent'
  const body = useMemo(() => user || m.role === 'assistant' ? prepareText(m,user) : null, [m,user])
  const compactActions = () => actions && <div className="oc-message-actions">{actions}{duration}</div>
  if (m.role === 'toolResult') return <><ToolCard result={m} openTab={openTab} selectedDiffKey={selectedDiffKey} onOpenDiffReview={onOpenDiffReview} reveal={revealMatch === 0} process={process} onExpand={onExpand}/>{compactActions()}</>
  const mentions = mentionFiles(m)
  if (Array.isArray(mentions)) return <><div className="oc-mention-files">{mentions.filter(f => typeof f?.path === 'string').map((file, index) => {
    const image = file.video?.preview || file.image
    const kind = file.video ? (image?.data ? '视频预览' : '视频') : file.audio ? '音频' : file.image ? '图片' : '文件'
    const meta = file.video?.metadata || file.video || file.audio
    const seconds = meta?.durationSeconds
    const resolution = Number.isFinite(meta?.width) && Number.isFinite(meta?.height) ? ` · ${meta.width}×${meta.height}` : ''
    return <div key={index}>
      <span>{kind}{resolution}{Number.isFinite(seconds) ? ` · ${Math.round(seconds * 10) / 10} 秒` : ''}</span>
      <ToolFiles files={[file.path]}/>
      {file.skippedReason && <span className="oc-error">{file.skippedReason === 'tooLarge' ? '文件过大，OMP 已跳过' : 'OMP 未能读取此附件'} {file.content?.slice(0, 160)}</span>}
      {typeof image?.data === 'string' && <Image block={image} path={file.path}/>}
    </div>
  })}</div>{compactActions()}</>
  const text = messageText(m)
  const content = body?.content ?? blocks(m)
  const stamp = m.timestamp ? new Date(m.timestamp) : null
  const title = stamp && !Number.isNaN(stamp.getTime()) ? stamp.toLocaleString('zh-CN') : ''
  const hasText = !!text.trim() || !!m.mentionImages?.length || content.some(b => b.type === 'image')
  const reply = m.role === 'custom' && m.customType === 'irc:incoming'
  const notice = reply || (m.role === 'custom' && m.customType === 'async-result')
  const noticeOpen = (process?.manual ?? showNotice) || revealMatch != null
  const contact = m.role === 'custom' && ['forge-contact','forge-contact-reply'].includes(m.customType)
  const advisor = m.role === 'custom' && m.customType === 'advisor'
  const userImages = user ? content.filter(b => b.type === 'image') : []
  const imageCount = userImages.length + (m.mentionImages?.length || 0)
  const revealStream = !user && revealMatch == null && !!(animate || streaming)
  const innerBody = <>
      {advisor ? <div className="oc-plain oc-advisor">{text}</div> : contact ? <PlainText text={text}/> : notice ? <>
        <button className="oc-job-notice" aria-expanded={noticeOpen} onClick={() => { onExpand?.(!noticeOpen); setShowNotice(!noticeOpen) }}>
          {reply ? <><Bot/>{String(m.details?.from || '子代理')} 的回信</> : <><Terminal/>后台任务结果</>}<ChevronRight/>
        </button>
        {noticeOpen && <PlainText text={text}/>}
      </> : <StreamRevealProvider animate={revealStream}>{content.map((block, i) => {
        if (block.type === 'text' && block.text) {
          if (user) return body.rendered[i]
          return <StreamingCode.Provider key={i} value={revealMatch != null ? null : !!streaming}>
            {body ? body.rendered[i] : <div className="oc-markdown"><Markdown remarkPlugins={plugins} components={components} urlTransform={identity} skipHtml>{block.text}</Markdown></div>}
          </StreamingCode.Provider>
        }
        if (block.type === 'image') return user ? null : <Image key={i} block={block}/>
        if (thinkingStatus(block)) return <Thinking key={i} message={m} block={block} onExpand={onExpand} process={process} reveal={revealMatch === i}/>
        if (block.type === 'toolCall') return <ToolCard key={block.id || i} call={block} execution={active?.get(block.id)} result={resultMap?.get(block.id)} openTab={openTab} selectedDiffKey={selectedDiffKey} onOpenDiffReview={onOpenDiffReview} reveal={revealMatch === i} process={process} onExpand={onExpand}/>
        return null
      })}</StreamRevealProvider>}
      {m.recoveryCount > 0 && <small className="ot-recovery">
        {m.errorMessage || m.stopReason === 'error' || m.stopReason === 'aborted' ? '自动续写再次中断' : '连接中断后已自动恢复'}
        {m.recoveryCount > 1 && ` · 续写 ${m.recoveryCount} 次`}
      </small>}
      {m.errorMessage && <div className="oc-error">{m.errorMessage}</div>}
      {m.stopReason === 'aborted' && <small>已停止</small>}
  </>
  return <article className={'oc-message' + (user ? ' oc-user' : m.role === 'assistant' ? ' oc-assistant' : ' oc-system')}>
    {imageCount > 0 && <div className={'oc-user-media' + (imageCount > 1 ? ' oc-user-media-scroll' : '')}>
      {userImages.map((block, i) => <Image key={i} block={block}/>)}
      {m.mentionImages?.map((file, i) => file.video ? <div className="oc-user-video" key={i}>
        <Image block={file.video.preview || file.image} path={file.path}/>
        <span>视频{Number.isFinite(file.video.metadata?.durationSeconds) && ` · ${file.video.metadata.durationSeconds.toFixed(1)} 秒`} <ToolFiles files={[file.path]}/></span>
      </div> : <Image key={i} block={file.image} path={file.path}/>)}
    </div>}
    {user ? <UserBubbleBody text={text}>{innerBody}</UserBubbleBody> : <div className="oc-body">{innerBody}</div>}
    {footerSlot}
    {hasText && (!notice || noticeOpen) ? <div className="oc-message-actions">
      <span className="oc-message-buttons">
        {text && <CopyButton text={text}/>}
        {!readonly && onFork && <button className="icon" title="从此处创建分支" disabled={disabled} onClick={() => onFork(m)}><GitFork/></button>}
        {readonly && onInherit && text && <button className="icon" title="从此消息继续" onClick={() => onInherit(text)}><CornerUpRight/></button>}
        {actions}
      </span>
      {liveReply && inlineProgress && <span className="oc-reply-progress ot-shimmer" role="status">{streaming ? '正在回复' : '正在处理'}</span>}
      <span className="oc-message-meta">
        {title && <RelativeTime stamp={stamp} title={title}/>}
        {body?.count != null && <span className="oc-message-count" title="统计正文中的非空白字符，含标点。不计思考、工具和附件内容。">{body.count} 字</span>}
        {duration}
      </span>
    </div> : compactActions()}
  </article>
})
