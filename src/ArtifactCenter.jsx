import React, { useEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { mathComponents, remarkMath } from './MarkdownMath.jsx'
import { MermaidPre } from './MarkdownMermaid.jsx'
import { Archive, ArrowLeft, ArrowUpRight, AudioLines, ChevronLeft, ChevronRight, Code2, Copy, File, FileText, FolderOpen, Image as ImageIcon, Images, MessageSquareText, Search, Video, X } from 'lucide-react'
import workerURL from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

const api = window.forge
const types = { image: ['图片', ImageIcon], video: ['视频', Video], audio: ['音频', AudioLines], doc: ['文档', FileText], code: ['代码', Code2], archive: ['压缩包', Archive], other: ['其他', File] }
const nameOf = file => file.split(/[\\/]/).at(-1)
const clean = error => String(error.message || error).replace(/^Error invoking remote method '.*?': Error: /, '')

function Pdf({ encoded }) {
  const canvas = useRef(null)
  const [pdf, set] = useState(), [number, go] = useState(1), [error, fail] = useState('')
  useEffect(() => {
    let live = true, task
    async function load() {
      const lib = await import('pdfjs-dist')
      if (!live) return
      lib.GlobalWorkerOptions.workerSrc = workerURL
      const data = Uint8Array.fromBase64 ? Uint8Array.fromBase64(encoded) : Uint8Array.from(atob(encoded), c => c.charCodeAt(0))
      task = lib.getDocument({ data, isEvalSupported: false, useSystemFonts: true, disableFontFace: true, maxImageSize: 16000000 })
      const document = await task.promise
      if (live) set(document)
    }
    load().catch(e => { if (live) fail(clean(e)) })
    return () => { live = false; task?.destroy() }
  }, [encoded])
  useEffect(() => {
    if (!pdf) return
    let live = true, render
    pdf.getPage(number).then(page => {
      if (!live) return
      const raw = page.getViewport({ scale: 1 })
      const viewport = page.getViewport({ scale: Math.min(1500 / raw.width, 2200 / raw.height) })
      const node = canvas.current
      node.width = Math.ceil(viewport.width); node.height = Math.ceil(viewport.height)
      render = page.render({ canvas: node, viewport })
      return render.promise
    }).catch(e => { if (live) fail(clean(e)) })
    return () => { live = false; render?.cancel() }
  }, [pdf, number])
  if (error) return <p className="ch-danger">PDF 预览失败 · {error}</p>
  if (!pdf) return <p>正在读取 PDF…</p>
  return <div className="ch-pdf"><div className="ch-row">
    <button title="上一页" disabled={number === 1} onClick={() => go(number - 1)}><ChevronLeft/></button>{number} / {pdf.numPages}
    <button title="下一页" disabled={number === pdf.numPages} onClick={() => go(number + 1)}><ChevronRight/></button></div>
    <canvas ref={canvas}/></div>
}
function Thumbnail({ row }) {
  const [broken, fail] = useState(false)
  const Icon = types[row.kind][1]
  if (row.url && !broken) return <img src={row.url} loading="lazy" decoding="async" alt="" draggable={false} onError={() => fail(true)}/>
  return <span className="ch-thumb"><Icon size={24}/></span>
}
function Media({ row, detail }) {
  const [failed, fail] = useState(false)
  if (!detail) return <p>正在读取产物…</p>
  if (detail.error) return <p className="ch-danger">无法读取文件 · {detail.error}</p>
  if (failed || detail.external) return <p>此格式或文件大小不支持内置预览，请使用外部程序打开。</p>
  const media = { src: detail.url, onError: () => fail(true) }
  if (detail.kind === 'image') return <img className="ch-picture" alt={nameOf(row.path)} {...media}/>
  if (detail.kind === 'video') return <video controls preload="metadata" {...media}/>
  if (detail.kind === 'audio') return <audio controls preload="metadata" {...media}/>
  if (detail.pdf) return <Pdf encoded={detail.pdf}/>
  if (detail.ext === 'md' || detail.ext === 'markdown') return <article className="ch-markdown"><ReactMarkdown skipHtml remarkPlugins={[remarkGfm, remarkMath]} components={{
    ...mathComponents,
    pre: MermaidPre,
    a: ({ children }) => <span>{children}</span>, img: ({ alt }) => <span>{alt}</span>
  }}>{detail.text}</ReactMarkdown></article>
  return <pre className="ch-source">{detail.text}</pre>
}
function draggable(row) {
  return { draggable: true, onDragStart(event) {
    event.dataTransfer.effectAllowed = 'copy'
    event.dataTransfer.setData('application/x-forge-artifact', row.path)
    event.dataTransfer.setData('text/plain', row.path)
  } }
}
function Viewer({ row, back, jump, toast, time, size, refresh, visible }) {
  const [detail, show] = useState()
  useEffect(() => {
    if (!visible) { show(null); return }
    let live = true
    api.call('artifactPreview', { artifact: row.id }).then(item => { if (live) show(item) }, error => { if (live) show({ error: clean(error) }) })
    return () => { live = false }
  }, [row.id, refresh, visible])
  async function action(name) {
    try {
      await api.call('path', { path: row.path, action: name })
      if (name === 'copy') toast('已复制完整路径')
    } catch (err) { toast(err) }
  }
  return <div className="ch-scroll ch-viewer">
    <div className="ch-row"><button className="icon" title="返回产物列表" onClick={back}><ArrowLeft/></button><strong className="ch-grow ch-cut" {...draggable(row)} title={row.path}>{nameOf(row.path)}</strong>
      {row.timestamp && <button className="icon" title="定位来源消息" onClick={() => jump(row)}><MessageSquareText/></button>}
    </div>
    <p className="ch-muted">{row.path}</p>
    <div className="ch-row ch-links">
      <button onClick={() => action('open')}><ArrowUpRight/>打开</button><button onClick={() => action('reveal')}><FolderOpen/>定位</button><button onClick={() => action('copy')}><Copy/>复制路径</button>
    </div>
    <div className="ch-meta">{row.tool} · {time(row.time)} · {size(detail?.size ?? row.size)}</div>
    {detail?.params && <details><summary>生成参数</summary><dl>{Object.entries(JSON.parse(detail.params)).map(([name, value]) => <React.Fragment key={name}><dt>{name}</dt><dd>{String(value)}</dd></React.Fragment>)}</dl></details>}
    {visible && <Media key={refresh} {...{ row, detail }}/>}
    {detail?.truncated && <p>仅预览文件开头的 384 KiB。</p>}
  </div>
}

export default function ArtifactCenter({ context, refresh, jump, toast, visible, time, size }) {
  const [scope, setScope] = useState('session'), [date, setDate] = useState(''), [query, search] = useState(''), [type, filter] = useState('')
  const [rows, receive] = useState(), [selected, select] = useState(), [count, more] = useState(90), [error, fail] = useState('')
  const list = useRef(), scrollTop = useRef(0)
  useEffect(() => {
    if (!visible || selected) return
    let live = true
    const start = date && new Date(date + 'T00:00:00')
    const since = start ? start.getTime() : 0
    const until = start ? start.setDate(start.getDate() + 1) : undefined
    api.call('artifacts', { ...context, scope, since, until }).then(items => { if (live) { receive(items); fail('') } }, e => { if (live) fail(clean(e)) })
    return () => { live = false }
  }, [context, refresh, visible, scope, date, selected])
  useEffect(() => { more(90); scrollTop.current = 0; if (list.current) list.current.scrollTop = 0 }, [scope, date, query, type])
  useEffect(() => { if (!selected && list.current) list.current.scrollTop = scrollTop.current }, [selected])
  const matching = useMemo(() => {
    const term = query.trim().toLowerCase()
    return (rows || []).filter(row => !term || `${row.path} ${row.tool} ${row.project}`.toLowerCase().includes(term))
  }, [rows, query])
  const grouped = useMemo(() => Object.groupBy(matching, row => row.kind), [matching])
  if (selected) return <Viewer {...{ row: selected, jump, toast, visible, time, size, refresh }} back={() => select(null)}/>
  const items = type ? grouped[type] || [] : matching
  return <>
    <div className="ch-row ch-options"><select value={scope} aria-label="产物范围" onChange={e => setScope(e.target.value)}>
      <option value="session">本会话</option><option value="project">本项目</option><option value="all">全部项目</option></select>
      <input type="date" value={date} aria-label="产物日期" onChange={e => setDate(e.target.value)}/>
      {date && <button title="清除日期" className="icon" onClick={() => setDate('')}><X/></button>}</div>
    <div className="ch-filter"><Search size={15}/><input type="search" aria-label="查找产物" placeholder="按路径、项目或工具筛选" value={query} onChange={e => search(e.target.value)}/></div>
    <div className="ch-tabs"><button aria-pressed={!type} onClick={() => filter('')}>全部 {matching.length}</button>
      {Object.entries(types).map(([key, [label]]) => (grouped[key] || key === type) && <button key={key} aria-pressed={key === type} onClick={() => filter(key)}>{label} {grouped[key]?.length || 0}</button>)}
    </div>
    <div className="ch-scroll" ref={list}>
      {error ? <p className="ch-error">{error}</p> : !rows ? <div className="ch-empty">正在加载产物…</div> : !items.length ? <div className="ch-empty"><Images size={28}/><strong>未找到产物</strong><p>这里会收录工具写入的文件、输出中提到的本地文件及回复引用。可按项目或日期筛选。</p></div>
        : <><div className="ch-grid">{items.slice(0, count).map(row => <button key={row.id} className="ch-card" {...draggable(row)} title={`${row.path}\n拖到消息框可作为附件引用`} onClick={() => { scrollTop.current = list.current.scrollTop; select(row) }}>
          <Thumbnail row={row}/><span className="ch-cut">{nameOf(row.path)}</span><small className="ch-cut">{row.tool} · {time(row.time)}</small>
        </button>)}</div>
          {count < items.length && <button className="minor" onClick={() => more(count + 90)}>显示更多</button>}
          <p className="ch-muted">可将产物拖到消息框。列表显示当前文件，引用不代表由本会话生成。{rows.length >= 4096 && '仅显示最近 4,096 项。'}</p></>}
    </div>
  </>
}
