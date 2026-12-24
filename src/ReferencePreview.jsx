import React, { useLayoutEffect, useMemo, useRef } from 'react'
import { FileSearch, FileText, Folder, SearchX } from 'lucide-react'
import { Empty, Icon, Pending, Refresh, useResource } from './PanelTools.jsx'
import { pathMessage, previewTab, useReferenceActions } from './ReferenceLinks.jsx'
import { selectedLines } from './references.mjs'

export function PatternPreview({ tab, openTab, toast }) {
  const { pattern, selector } = tab
  const resource = useResource(tab.key, () => window.forge.call('path', { ...pattern, action: 'matches' }))
  const { files, truncated } = resource.data || {}
  const actions = useReferenceActions(async (path, menu, preview) => {
    const action = menu ? 'menu' : preview ? 'preview' : 'open'
    const result = await window.forge.call('path', { action, reference: true, path, cwd: pattern.cwd })
    if (result?.action === 'preview') openTab(previewTab(result.path, selector))
  }, toast, tab.key, pattern.cwd)
  return <>
    <div className="op-bar"><FileSearch size={16}/><strong className="op-grow op-cut" title={pattern.path}>{pattern.path}</strong>
      {files && <span className="op-dim">{truncated ? '仅显示前 ' : ''}{files.length} 项</span>}<Refresh resource={resource}/></div>
    {!files ? <Pending resource={resource.error ? { ...resource, error: pathMessage(resource.error) } : resource}/> :
      files.length ? <div className="op-scroll" {...actions}>{files.map(item => <div className="op-item" key={item.path}>
        <button className="op-name" data-forge-ref={item.path} title={item.path}>
          {item.dir ? <Folder size={15} className="op-folder"/> : <FileText size={15}/>}<span className="op-cut">{item.name}</span>
        </button>
        {!item.dir && <Icon icon={FileSearch} title={`预览 ${item.name}`} data-forge-ref={item.path} data-forge-preview=""/>}
      </div>)}</div> : <Empty icon={SearchX}>没有匹配的文件，请检查路径或调整通配符。</Empty>}
  </>
}

// A large preview can contain hundreds of thousands of lines. Split only at the
// requested boundaries, so text selection stays continuous and the DOM stays small.
function highlight(text, selector, truncated) {
  let total = 0
  for (let i = 0; i < text.length;) {
    total++
    const next = text.indexOf('\n', i)
    if (next < 0) break
    i = next + 1
  }
  const spans = selectedLines(selector, total, truncated)
  const sorted = spans.slice().sort((a, b) => a[0] - b[0])
  const merged = []
  for (const [start, end] of sorted) {
    const last = merged.at(-1)
    if (last && start === last[0]) last[1] = Math.max(last[1], end)
    else if (last && start <= last[1]) {
      merged.push([start, Math.max(last[1], end)])
      last[1] = start - 1
    } else merged.push([start, end])
  }
  let offset = 0, line = 1, cursor = 0
  function seek(n) {
    while (line < n) {
      const next = text.indexOf('\n', offset)
      offset = next < 0 ? text.length : next + 1
      line++
    }
    return offset
  }
  const body = []
  for (const [start, end] of merged) {
    const begin = seek(start), after = seek(end + 1)
    body.push(text.slice(cursor, begin), <mark key={start} data-line={start}>{text.slice(begin, after)}</mark>)
    cursor = after
  }
  body.push(text.slice(cursor))
  return { body, total, spans }
}

export function LinePreview({ text, wrap, tab, visible, truncated }) {
  const code = useRef(null)
  const previous = useRef(null)
  const { body, total, spans } = useMemo(() => highlight(text, tab.selector, truncated), [text, tab.selector, truncated])
  function jump(target) {
    const el = code.current?.querySelector(`[data-line="${target}"]`)
    if (el) el.scrollIntoView({ block: el.offsetHeight < code.current.parentElement.clientHeight ? 'center' : 'start', inline: 'start' })
  }
  useLayoutEffect(() => {
    if (!visible || !spans.length || previous.current === tab) return
    previous.current = tab
    jump(spans[0][0])
  }, [tab, spans, visible])
  return <>
    <div className="or-lines" role="group" aria-label="定位到引用行">
      {spans.length ? spans.map(([start, end], i) => <button type="button" key={i} onClick={() => jump(start)}>
        {start === end ? `第 ${start} 行` : `${start} – ${end} 行`}
      </button>) : <span>{truncated ? '引用位置超出预览范围' : `引用位置超出文件范围，共 ${total} 行`}</span>}
    </div>
    <pre ref={code} className={'op-code or-highlight' + (wrap ? ' op-wrap' : '')}>{body}</pre>
  </>
}
