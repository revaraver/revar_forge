import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Copy, FileCode2, FileDiff, FileText, FolderSearch, WrapText } from 'lucide-react'
import { fileBadge } from './toolSummary.js'
import { Empty, Icon } from './PanelTools.jsx'
import './diff-reviewer.css'

function FileFullView({ cwd, path, wrap }) {
  const [state, setState] = useState({ loading: true, text: null, error: '' })
  useEffect(() => {
    let alive = true
    setState({ loading: true, text: null, error: '' })
    window.forge.call('readFile', { cwd: cwd || '', path })
      .then(res => {
        if (!alive) return
        setState({ loading: false, text: typeof res?.text === 'string' ? res.text : null, error: res?.text == null ? '当前文件无法以纯文本显示' : '' })
      })
      .catch(err => {
        if (!alive) return
        setState({ loading: false, text: null, error: err?.message || String(err) })
      })
    return () => { alive = false }
  }, [cwd, path])

  if (state.loading) return <div className="odr-status">正在读取文件内容…</div>
  if (state.error) return <div className="odr-status odr-error">{state.error}</div>
  const lines = (state.text || '').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  if (!state.text) return <div className="odr-status">空文件</div>
  return <div className={'odr-table-wrap' + (wrap ? ' is-wrap' : '')}>
    <table className="odr-table" cellSpacing="0" cellPadding="0">
      <tbody>
        {lines.map((line, i) => <tr key={i} className="odr-line odr-ctx">
          <td className="odr-num" data-line={i + 1} />
          <td className="odr-sign"> </td>
          <td className="odr-code">{line || '\u200b'}</td>
        </tr>)}
      </tbody>
    </table>
  </div>
}

function FileDiffCard({ file, cwd, wrap, active, openTab, toast, cardRef }) {
  const hasHunks = Array.isArray(file.hunks) && file.hunks.some(h => h?.lines?.length > 0)
  const [mode, setMode] = useState(hasHunks ? 'diff' : 'full')
  useEffect(() => { setMode(hasHunks ? 'diff' : 'full') }, [file.key, hasHunks])
  const badge = fileBadge(file.name)
  const relDir = useMemo(() => {
    if (!file.dir) return ''
    const norm = file.dir.replace(/\\/g, '/')
    const prefix = cwd ? cwd.replace(/\\/g, '/').replace(/\/$/, '') + '/' : ''
    return prefix && norm.toLowerCase().startsWith(prefix.toLowerCase()) ? norm.slice(prefix.length) : norm
  }, [file.dir, cwd])

  function act(action, okMsg) {
    window.forge.call('path', { action, path: file.path, cwd: cwd || '' })
      .then(() => { if (okMsg) toast?.(okMsg) })
      .catch(err => toast?.(err?.message || String(err)))
  }

  return <section ref={cardRef} className={'odr-card' + (active ? ' is-focused' : '')} data-file-key={file.key}>
    <header className="odr-card-head">
      <div className="odr-file-meta" title={file.path}>
        {badge ? <span className="or-badge" data-ext={badge[1]}>{badge[0]}</span> : <FileCode2 size={14} className="odr-file-icon" />}
        <strong className="odr-file-name">{file.name}</strong>
        {file.isNew && <span className="odr-tag odr-tag-new">新增</span>}
        {relDir && <span className="odr-file-dir">{relDir}</span>}
      </div>
      <div className="odr-card-tools">
        <span className="or-diff">
          <span className="or-add">+{file.additions}</span>
          <span className="or-del">-{file.deletions}</span>
        </span>
        {hasHunks && <div className="odr-seg" role="group" aria-label="视图切换">
          <button type="button" className={mode === 'diff' ? 'is-active' : ''} onClick={() => setMode('diff')}>增删</button>
          <button type="button" className={mode === 'full' ? 'is-active' : ''} onClick={() => setMode('full')}>全文</button>
        </div>}
        <Icon icon={FileText} title="在文件预览标签中打开" onClick={() => openTab?.({ kind: 'file', path: file.path, title: file.name })} />
        <Icon icon={Copy} title="复制文件路径" onClick={() => act('copy', '已复制路径')} />
        <Icon icon={FolderSearch} title="在资源管理器中显示" onClick={() => act('reveal')} />
      </div>
    </header>
    {mode === 'full' ? <FileFullView cwd={cwd} path={file.path} wrap={wrap} /> : <div className={'odr-table-wrap' + (wrap ? ' is-wrap' : '')}>
      {file.hunks.map((hunk, hi) => <div key={hi} className="odr-hunk">
        {hunk.header && <div className="odr-hunk-head">{hunk.header}</div>}
        <table className="odr-table" cellSpacing="0" cellPadding="0">
          <tbody>
            {hunk.lines.map((row, li) => row.type === 'sep'
              ? <tr key={li} className="odr-line odr-sep"><td colSpan={4}>{row.text || '⋯'}</td></tr>
              : <tr key={li} className={`odr-line odr-${row.type}`}>
                  <td className="odr-num" data-line={row.oldNo ?? ''} />
                  <td className="odr-num" data-line={row.newNo ?? ''} />
                  <td className="odr-sign">{row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' '}</td>
                  <td className="odr-code">{row.text || '\u200b'}</td>
                </tr>)}
          </tbody>
        </table>
      </div>)}
    </div>}
  </section>
}

export default function DiffReviewer({ session, tab, openTab, toast }) {
  const review = tab?.review
  const [wrap, setWrap] = useState(true)
  const [activeFile, setActiveFile] = useState(review?.focusFile || review?.files?.[0]?.key || '')
  const scrollRef = useRef(null)
  const cardsRef = useRef(new Map())

  useEffect(() => {
    const sessionId = session?.id
    if (!sessionId) return
    window.dispatchEvent(new CustomEvent('forge:diff-review-state', {
      detail: { sessionId, selectionKey: review?.selectionKey || null }
    }))
  }, [session?.id, review?.selectionKey])

  useEffect(() => {
    const sessionId = session?.id
    return () => {
      if (!sessionId) return
      window.dispatchEvent(new CustomEvent('forge:diff-review-state', {
        detail: { sessionId, selectionKey: null }
      }))
    }
  }, [session?.id])

  useEffect(() => {
    const target = review?.focusFile || review?.files?.[0]?.key || ''
    setActiveFile(target)
    if (target) {
      requestAnimationFrame(() => {
        const el = cardsRef.current.get(target)
        if (el && scrollRef.current) el.scrollIntoView({ block: 'start', behavior: 'instant' })
      })
    }
  }, [review])

  if (!review || !Array.isArray(review.files) || !review.files.length) {
    return <Empty icon={FileDiff}>点击对话中的 <span className="or-diff"><span className="or-add">+N</span> <span className="or-del">-M</span></span> 或「审查」按钮，即可在此审查代码增删明细</Empty>
  }

  function jumpToFile(key) {
    setActiveFile(key)
    const el = cardsRef.current.get(key)
    if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }

  return <div className="odr-root">
    <div className="odr-toolbar">
      <span className="odr-scope">{review.scopeLabel || '变更审查'}</span>
      <span className="odr-summary">
        <strong>{review.files.length}</strong> 个文件
        <span className="or-diff">
          <span className="or-add">+{review.additions}</span>
          <span className="or-del">-{review.deletions}</span>
        </span>
      </span>
      <span className="odr-grow" />
      <Icon icon={WrapText} title="自动换行" aria-pressed={wrap} onClick={() => setWrap(v => !v)} />
    </div>
    {review.files.length > 1 && <div className="odr-chips" role="tablist" aria-label="变更文件列表">
      {review.files.map(f => {
        const badge = fileBadge(f.name)
        const current = activeFile === f.key
        return <button key={f.key} type="button" role="tab" aria-selected={current} className={'odr-chip' + (current ? ' is-active' : '')} onClick={() => jumpToFile(f.key)} title={f.path}>
          {badge && <span className="or-badge" data-ext={badge[1]}>{badge[0]}</span>}
          <span className="odr-chip-name">{f.name}</span>
          <span className="or-diff"><span className="or-add">+{f.additions}</span><span className="or-del">-{f.deletions}</span></span>
        </button>
      })}
    </div>}
    <div ref={scrollRef} className="odr-scroll">
      {review.files.map(file => <FileDiffCard
        key={file.key}
        file={file}
        cwd={session?.cwd}
        wrap={wrap}
        active={review.files.length > 1 && activeFile === file.key}
        openTab={openTab}
        toast={toast}
        cardRef={node => {
          if (node) cardsRef.current.set(file.key, node)
          else cardsRef.current.delete(file.key)
        }}
      />)}
    </div>
  </div>
}
