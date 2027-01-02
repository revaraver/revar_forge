import React, { useEffect, useState } from 'react'
import CopyButton from './CopyButton.jsx'
import './markdownMermaid.css'

export function mermaidSource(node) {
  const code = node.children[0]
  if (!code?.properties?.className?.some(name => name.toLowerCase() === 'language-mermaid')) return null
  return (code.children[0]?.value || '').replace(/\n$/, '')
}

export function MermaidPre({ node, children, ...props }) {
  const text = mermaidSource(node)
  return text === null ? <pre {...props}>{children}</pre> : <MermaidBlock key={text} text={text}/>
}

// A history page can mount many blocks at once. Limit work to one render at a
// time and discard queued blocks that have since scrolled out of the timeline.
let worker, idle
let queue = Promise.resolve()
function stopWorker() {
  worker?.terminate()
  worker = null
}
function render(text) {
  return new Promise((resolve, reject) => {
    clearTimeout(idle)
    worker ??= new Worker(new URL('./mermaid.worker.js', import.meta.url), { type: 'module' })
    function fail(message) {
      clearTimeout(timer)
      stopWorker()
      reject(new Error(message))
    }
    const timer = setTimeout(() => fail('绘制超时'), 10000)
    worker.onerror = () => fail('无法加载绘图组件')
    worker.onmessage = ({ data }) => {
      clearTimeout(timer)
      idle = setTimeout(stopWorker, 60000)
      resolve(data)
    }
    worker.postMessage(text)
  })
}

export function MermaidBlock({ text, reveal }) {
  const [result, setResult] = useState(null)
  const [source, setSource] = useState(false)
  const [zoom, setZoom] = useState(false)
  useEffect(() => {
    let live = true, url
    queue = queue.then(async () => {
      if (!live) return
      try {
        const data = await render(text)
        if (!live) return
        // Only display the SVG as an image. It never joins the application's DOM.
        if (data.image) url = URL.createObjectURL(data.image)
        setResult({ url, width: data.width, height: data.height, type: data.diagramType, error: data.error })
      } catch (error) {
        if (live) setResult({ error: error.message })
      }
    })
    return () => {
      live = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [text])
  const error = result?.error
  return <section className="oc-code forge-mermaid" ref={reveal}>
    <div>Mermaid<span className="mermaid-actions">
      {!error && <button type="button" onClick={() => setSource(!source)}>{source ? '图表' : '源码'}</button>}
      <CopyButton text={text} label="复制 Mermaid 源码"/>
    </span></div>
    {error && <small className="mermaid-error" title={error}>无法绘制图表 · 已显示源码</small>}
    {source || error ? <pre><code>{text}</code></pre> : !result ? <small>正在绘制图表…</small> :
      <section className="mermaid-view">
        <button type="button" aria-label={zoom ? '适应宽度' : '放大图表'} aria-pressed={zoom}
          style={{ width: Math.ceil(result.width * (zoom ? 1.5 : 1)) }} onClick={() => setZoom(!zoom)}>
          <img className="mermaid-diagram" src={result.url} alt={`Mermaid ${result.type} 图表`}
            draggable={false} width={result.width} height={result.height}
            onError={() => setResult({ error: '图表图像无法显示' })}/>
        </button>
      </section>}
  </section>
}
