import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { ArrowLeft, ArrowRight, Copy, Eraser, Globe, RefreshCw, RotateCw, Square, Terminal as TerminalIcon, X } from 'lucide-react'
import { Empty, Icon } from './PanelTools.jsx'
import DiffReviewer from './DiffReviewer.jsx'

export function Shell({ session: { id, cwd }, tab, toast }) {
  const host = useRef(null)
  const terminal = useRef(null)
  const connected = useRef(false)
  const notify = useRef(toast)
  notify.current = toast
  const key = tab.key || 'terminal'
  const [state, setState] = useState('opening')
  const [confirm, setConfirm] = useState(false)
  const [epoch, setEpoch] = useState(0)
  useEffect(() => {
    const node = host.current
    const term = new Terminal({
      cursorBlink: true, scrollback: Number(localStorage.getItem('forge.scrollback')||8000), fontSize: Number(localStorage.getItem('forge.terminalSize')||13), lineHeight: 1.16,
      fontFamily: '"Cascadia Mono", Consolas, "Microsoft YaHei UI", monospace',
      theme: { background: '#191b20', foreground: '#e2e6ed', cursor: '#e2e6ed', selectionBackground: '#3b506d' }
    })
    const fit = new FitAddon()
    terminal.current = term
    term.loadAddon(fit)
    term.open(node)
    let disposed = false, started = false, animation
    const send = (method, fields) => window.forge.call(method, { id, key, ...fields })
    const report = error => { if (!disposed) notify.current(error.message) }
    function resize({ cols, rows }) {
      if (connected.current) send('termResize', { cols, rows }).catch(report)
    }
    term.onResize(resize)
    term.onData(text => { if (connected.current) send('termInput', { text }).catch(report) })
    term.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown' || !event.ctrlKey) return true
      if (event.code === 'KeyC' && term.hasSelection()) {
        event.preventDefault()
        navigator.clipboard.writeText(term.getSelection()).catch(report)
        term.clearSelection()
        return false
      }
      if (event.shiftKey && event.code === 'KeyV') {
        event.preventDefault()
        navigator.clipboard.readText().then(text => { if (!disposed && connected.current) term.paste(text) }, report)
        return false
      }
      return true
    })
    const off = window.forge.on(event => {
      if (event.type !== 'term' || event.id !== id || event.key !== key || !connected.current) return
      if (event.text) term.write(event.text)
      if (event.exited) { connected.current = false; setState('exited') }
    })
    async function measure() {
      if (node.clientWidth < 32 || node.clientHeight < 24) return
      fit.fit()
      if (started) return
      started = true
      setState('opening')
      try {
        const result = await send('termOpen', { cwd, cols: term.cols, rows: term.rows })
        if (disposed) return
        if (result.buffer) term.write(result.buffer)
        connected.current = !result.exited
        setState(connected.current ? 'ready' : 'exited')
        resize(term)
        if (connected.current && node.clientWidth) term.focus()
      } catch (error) {
        if (disposed) return
        term.writeln(error.message)
        setState('failed')
      }
    }
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(animation)
      animation = requestAnimationFrame(measure)
    })
    observer.observe(node)
    return () => {
      disposed = true
      connected.current = false
      cancelAnimationFrame(animation)
      observer.disconnect()
      off()
      term.dispose()
      terminal.current = null
      // The daemon owns the PTY. Only an explicit close or restart terminates it.
    }
  }, [id, key, cwd, epoch])
  async function close(restart) {
    try {
      await window.forge.call('termClose', { id, key })
      connected.current = false
      setState(restart ? 'opening' : 'closed')
      if (restart) setEpoch(value => value + 1)
    } catch (error) { toast(error.message) }
    finally { setConfirm(false) }
  }
  const active = state === 'ready'
  return <>
    <div className="op-bar"><TerminalIcon size={15} /><span className="op-cut op-grow op-tail" title={cwd}>{cwd}</span>
      {confirm && active ? <><button className="op-action" onClick={() => setConfirm(false)}>取消</button>
        <button autoFocus className="op-action op-danger" onClick={() => close(false)}>结束进程</button></>
        : active ? <>{key.startsWith('mode-')&&<span className="op-dim">输入 /quit 返回</span>}<Icon icon={Eraser} title="清空滚动记录" onClick={() => { terminal.current.clear(); terminal.current.focus() }} />
          <Icon icon={Square} title="关闭终端进程" onClick={() => setConfirm(true)} /></>
        : state === 'opening' ? <span className="op-dim">正在连接…</span>
        : <button className="op-action" onClick={() => close(true)}><RotateCw size={14} />重新启动</button>}
    </div>
    <div className="op-shell" ref={host} />
    {state === 'closed' && <div className="op-inset op-dim">终端已关闭</div>}
  </>
}

function httpURL(value, typed = false) {
  const input = value?.trim()
  if (!input) return ''
  const bare = typed && (!/^[a-z][\w+.-]*:/i.test(input) || /^(localhost|[\w.-]+\.[\w.-]+):\d+(?:\/|$)/i.test(input))
  try {
    const url = new URL(bare ? `https://${input}` : input)
    return /^https?:$/.test(url.protocol) && url.hostname ? url.href : ''
  } catch { return '' }
}

const isReviewURL = value => /^forge:\/\/review\b/i.test(value?.trim() || '')

export function Browser({ session, tab, openTab, toast, rememberURL }) {
  const plugin = tab.kind === 'plugin'
  const view = useRef(null)
  const address = useRef(null)
  const initialReview = isReviewURL(tab.url) || (!!tab.review && !tab.url)
  const [src, setSrc] = useState(() => initialReview ? '' : httpURL(tab.url))
  const [url, setURL] = useState(() => initialReview ? (tab.url || 'forge://review') : httpURL(tab.url))
  const [draft, setDraft] = useState(() => initialReview ? (tab.url || 'forge://review') : (httpURL(tab.url) || tab.url || ''))
  const [history, setHistory] = useState({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(tab.url && !initialReview && !httpURL(tab.url) ? '请输入有效的 HTTP 或 HTTPS 地址' : '')
  const [epoch, setEpoch] = useState(0)
  useEffect(() => {
    if (isReviewURL(tab.url) || (tab.review && !tab.url)) {
      const next = tab.url || 'forge://review'
      setSrc('')
      setURL(next)
      setDraft(next)
      setError('')
    } else if (tab.url) {
      const target = httpURL(tab.url)
      if (target && target !== src) {
        setError('')
        setDraft(target)
        setURL(target)
        setSrc(target)
        setEpoch(previous => previous + 1)
      }
    }
  }, [tab.url, tab.review])
  useLayoutEffect(() => {
    const web = view.current
    if (!web) return
    let ready = false
    const sync = () => {
      if (!ready) return
      const current = httpURL(web.getURL())
      if (current) {
        setURL(current)
        if (!plugin) rememberURL(tab.key, current)
        if (document.activeElement !== address.current) setDraft(current)
      }
      setHistory({ back: web.canGoBack(), forward: web.canGoForward(), ready: true })
    }
    const listeners = {
      'dom-ready': () => { ready = true; sync() },
      'did-navigate': sync,
      'did-navigate-in-page': event => { if (event.isMainFrame) sync() },
      'did-start-loading': () => { setLoading(true); setError('') },
      'did-stop-loading': () => { setLoading(false); sync() },
      'did-fail-load': event => {
        if (event.isMainFrame && event.errorCode !== -3) setError(event.errorDescription || '网页加载失败')
      },
      'render-process-gone': () => { ready = false; setError('网页进程已停止'); setLoading(false); setHistory({}) }
    }
    for (const [type, listener] of Object.entries(listeners)) web.addEventListener(type, listener)
    return () => { for (const [type, listener] of Object.entries(listeners)) web.removeEventListener(type, listener) }
  }, [!!src, epoch])
  function navigate(value) {
    if (isReviewURL(value)) {
      const next = value.trim()
      setError('')
      setSrc('')
      setURL(next)
      setDraft(next)
      address.current?.blur()
      return
    }
    const target = httpURL(value, true)
    if (!target) { toast('请输入有效的 HTTP 或 HTTPS 地址'); return }
    setError('')
    setDraft(target)
    setURL(target)
    address.current?.blur()
    if (view.current && history.ready) {
      view.current.loadURL(target).catch(failure => { if (failure.code !== 'ERR_ABORTED') setError(failure.message) })
    } else {
      setSrc(target)
      setEpoch(previous => previous + 1)
    }
  }
  return <>
    {!plugin && <form className="op-bar op-nav" onSubmit={event => { event.preventDefault(); navigate(draft) }}>
      <Icon icon={ArrowLeft} title="后退" disabled={!history.back} onClick={() => view.current.goBack()} />
      <Icon icon={ArrowRight} title="前进" disabled={!history.forward} onClick={() => view.current.goForward()} />
      <Icon icon={loading ? X : RefreshCw} title={loading ? '停止' : '刷新'} disabled={!history.ready}
        onClick={() => loading ? view.current.stop() : view.current.reload()} />
      <input ref={address} type="text" spellCheck={false} value={draft} placeholder="输入网址" aria-label="网址" onFocus={event => event.target.select()}
        onChange={event => setDraft(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') { setDraft(url); address.current.blur() } }} />
      <Icon icon={Copy} title="复制网址" disabled={!url} onClick={() => navigator.clipboard.writeText(url).then(() => toast('已复制网址'), failure => toast(failure.message))} />
    </form>}
    {error && <div className="op-bar"><span className="op-cut op-grow op-danger" title={error}>{error}</span>
      {url && <button className="op-action" onClick={() => navigate(url)}>重试</button>}</div>}
    {src ? <webview key={epoch} ref={view} partition="persist:forge-web" src={src} /> :
      (isReviewURL(url) || tab.review) ? <DiffReviewer session={session} tab={tab} openTab={openTab} toast={toast} /> :
      <Empty icon={Globe}>{plugin ? '插件地址不可用' : '在地址栏输入网址后按 Enter 打开'}</Empty>}
  </>
}
