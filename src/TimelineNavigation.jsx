import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Bookmark, Check, FileClock, GitFork, Pencil, RotateCcw, Undo2, X } from 'lucide-react'
import { displayed, outline, preview } from './timelineModel.js'
import { messageText } from './ompMessage.js'
import { canForkMessage } from './chatRewind.mjs'

const bookmarkKey = 'forge.chat.bookmarks'
const readMarks = () => JSON.parse(localStorage.getItem(bookmarkKey) || '[]')
const pendingLocations = new Map()
export function locateMessage(detail) {
  pendingLocations.set(detail.sid || detail.id, detail)
  window.dispatchEvent(new CustomEvent('forge:locate-message', { detail }))
}

function signature(m, index) {
  return `${m.role}/${m.timestamp || `${index}/${preview(m)}`}`
}

export function useNavigation({ session, sid, model, store, toast, show, onLocateSession, close, openSearchHit }) {
  const [marks, setMarks] = useState(readMarks)
  const { id } = session
  const current = useMemo(() => {
    const found = new Map()
    for (const mark of marks) {
      if (mark.sid !== sid) continue
      const row = resolve(mark)
      if (row) found.set(row.key, mark)
    }
    return found
  }, [marks, sid, model])
  function messageIndex(detail) {
    const { messages } = store
    let index = detail.index
    if (detail.signature) {
      if (!messages[index] || signature(messages[index], index) !== detail.signature) index = messages.findIndex((m, i) => signature(m, i) === detail.signature)
    } else if (detail.timestamp && detail.timestamp !== messages[index]?.timestamp) {
      index = messages.findIndex(m => m.timestamp === detail.timestamp)
    }
    return index
  }
  function resolve(detail) {
    const index = messageIndex(detail)
    if (detail.callId) {
      const step = model.rows.find(row => row.index === index && !row.header && row.calls?.includes(detail.callId))
      if (step) return step
    }
    if (detail.segment != null) {
      const segment = model.rows.find(row => row.index === index && row.split?.from === detail.segment)
      if (segment) return segment
    }
    if (detail.process) {
      const process = model.rows.find(row => row.index === index && row.step != null && (detail.block == null || row.split?.block === detail.block))
      if (process) return process
    }
    return model.byIndex.get(index)
  }
  function update(next) {
    try {
      localStorage.setItem(bookmarkKey, JSON.stringify(next))
      window.dispatchEvent(new Event('forge:bookmarks'))
    } catch (err) { toast(`无法保存书签 · ${err.message}`) }
  }
  function remove(mark) { update(readMarks().filter(item => item.uid !== mark.uid)) }
  function rename(mark, title) { update(readMarks().map(item => item.uid === mark.uid ? { ...item, title: title.trim() || item.text } : item)) }
  function toggle(row) {
    if (current.has(row.key)) return remove(current.get(row.key))
    const m = store.messages[row.index]
    const shown = displayed(m, row.split)
    const text = preview(shown)
    const mark = { uid: crypto.randomUUID(), id, sid, index: row.index, signature: signature(m, row.index), callId: row.calls?.[0], process: row.step != null, block: row.split?.block, segment: row.split?.from, title: text, text, body: messageText(shown), session: session.title }
    update([mark, ...readMarks()])
  }
  function visit(mark) {
    if (mark.sid !== sid && (!onLocateSession || onLocateSession(mark) === false)) return
    close()
    locateMessage(mark)
  }
  useLayoutEffect(() => {
    const sync = () => setMarks(readMarks())
    function locate({ detail }) {
      if (detail.sid ? detail.sid !== sid : detail.id !== id && detail.id !== sid) return
      const key = detail.sid || detail.id
      if (detail.searchText) {
        pendingLocations.delete(key)
        let index = store.bodyIds?.[detail.eid] ?? detail.index
        if (Number.isInteger(index)) {
          const target = store.messages[index]
          if (!target || target.role !== detail.role || (!target.deferred && !messageText(target).toLowerCase().includes(detail.searchText.toLowerCase()))) index = undefined
        }
        if (!Number.isInteger(index)) {
          const query = detail.searchText.toLowerCase()
          index = store.messages.findLastIndex(m => m?.role === detail.role &&
            (detail.timestamp && +new Date(m.timestamp) === detail.timestamp ||
             !detail.timestamp && !m.deferred && messageText(m).toLowerCase().includes(query)))
        }
        openSearchHit({ ...detail, index })
        return
      }
      const index = messageIndex(detail)
      if (index >= 0 && store.history?.before > index) {
        // Resolve tool and split-message bookmarks against the loaded model.
        // Each completed page reruns this effect with the original destination.
        if (!store.history.loading) store.history.ensure(index).catch(error => {
          if (pendingLocations.get(key) !== detail) return
          pendingLocations.delete(key)
          toast(error.message)
        })
        return
      }
      pendingLocations.delete(key)
      const row = resolve(detail)
      if (row) show({ key: row.key })
      else toast('当前分支中未找到这条消息，请在会话分支中切回原路径')
    }
    const detail = pendingLocations.get(sid) || pendingLocations.get(id)
    if (detail) locate({ detail })
    function storage(e) { if (e.key === bookmarkKey) sync() }
    window.addEventListener('storage', storage)
    window.addEventListener('forge:bookmarks', sync)
    window.addEventListener('forge:locate-message', locate)
    return () => {
      window.removeEventListener('storage', storage)
      window.removeEventListener('forge:bookmarks', sync)
      window.removeEventListener('forge:locate-message', locate)
    }
  }, [model, id, sid, store, toast, show, openSearchHit])
  return { marks, current, toggle, rename, remove, visit }
}

export function Directory({ timeline, mode, setMode, close }) {
  const { navigation, model, store, sid, show } = timeline
  const { marks, current, rename, remove, visit } = navigation
  const history = mode === 'outline' ? store.history : null
  const markCount = store.history?.before ? marks.filter(mark => mark.sid === sid).length : current.size
  const [value, setValue] = useState('')
  const [editing, edit] = useState(null)
  const entries = useMemo(() => mode === 'outline' ? outline(model.rows, store.messages) : mode === 'all' ? marks : marks.filter(m => m.sid === sid), [mode, model, store, marks, sid])
  const needle = value.trim().toLowerCase()
  const filtered = needle ? entries.filter(e => [e.text, e.title, e.session, e.body].some(v => v?.toLowerCase().includes(needle))) : entries
  useEffect(() => {
    function dismiss(event) { if (!event.target.closest('.ot-navigation,.title-tools')) close() }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [close])
  return <aside className="ot-directory" aria-label="对话目录与书签">
    <div className="ot-tabs">
      {Object.entries({ outline: '目录', marks: `书签 ${markCount}`, all: '全部会话书签' }).map(([key, label]) => <button key={key} aria-pressed={mode === key} onClick={() => { setMode(key); edit(null) }}>{label}</button>)}
      <button className="icon" title="关闭" onClick={close}><X/></button>
    </div>
    <input autoFocus aria-label="筛选目录与书签" placeholder={mode === 'outline' ? '筛选提问和标题' : '搜索书签名称、消息或会话'} value={value} onChange={e => setValue(e.target.value)}/>
    {history?.error && <div className="oc-error" role="alert">
      {history.error} <button disabled={history.loading} onClick={() => history.ensure().catch(() => {})}>重试</button>
    </div>}
    <div className="ot-entries">
      {!filtered.length && <div className="ot-blank">{needle ? '没有匹配项' : mode === 'outline' ? '还没有提问或标题' : '点击消息旁的书签图标即可收藏'}</div>}
      {filtered.map(entry => entry.uid ? <div className="ot-entry" key={entry.uid}>
        {editing === entry.uid ? <form onSubmit={e => { e.preventDefault(); rename(entry, e.currentTarget.elements.title.value); edit(null) }}>
          <input autoFocus name="title" aria-label="书签名称" defaultValue={entry.title} maxLength={180} onFocus={e => e.target.select()} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); edit(null) } }}/>
          <button className="icon" title="保存"><Check/></button>
        </form> : <>
          <button className="ot-destination" onClick={() => visit(entry)} title={entry.text}><Bookmark/><span>{entry.title}{mode === 'all' && <small>{entry.session || entry.sid}</small>}</span></button>
          <button className="icon" title="重命名书签" onClick={() => edit(entry.uid)}><Pencil/></button>
          <button className="icon" title="移除书签" onClick={() => remove(entry)}><X/></button>
        </>}
      </div> : <div className={'ot-entry' + (entry.heading != null ? ' ot-heading' : '')} key={`${entry.key}/${entry.heading ?? 'question'}`}>
        <button className="ot-destination" title={entry.text} onClick={() => { close(); show({ key: entry.key, heading: entry.heading }) }}>
          <small>{entry.number ? String(entry.number).padStart(2, '0') : '#'}</small><span>{entry.text}</span>
        </button>
      </div>)}
    </div>
  </aside>
}

function rewindFiles(rows, model, store, index) {
  const turns = new Set(model.users.filter(row => row.index >= index).map(row => store.messages[row.index].timestamp).filter(t => t != null).map(String))
  const files = new Map()
  for (const row of rows) {
    if (!turns.has(row.turn) || row.tool === '恢复') continue
    const key = row.path.toLowerCase()
    if (!files.has(key)) files.set(key, { id: row.id, path: row.path, count: 0 })
    const file = files.get(key)
    file.count++
    file.note ||= row.note
  }
  return [...files.values()]
}

export function Rewind({ timeline, selected, dismiss }) {
  const { store, model, branch, open, disabled, sid, session } = timeline
  const dialog = useRef(null)
  const [index, setIndex] = useState(selected)
  const [restore, setRestore] = useState(false)
  const [data, setData] = useState(null)
  const [excluded, setExcluded] = useState([])
  const [confirm, setConfirm] = useState(null)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState('')
  const message = store.messages[index]
  const context = useMemo(() => ({ id: session.id, sid, cwd: session.cwd }), [session.id, sid, session.cwd])
  const files = useMemo(() => data ? rewindFiles(data.rows || [], model, store, index) : [], [data, model, store, index])
  const ids = files.filter(f => !f.note && !excluded.includes(f.id)).map(f => f.id)
  const blocked = data && (!data.connected || data.project.readOnly || data.conversation.readOnly)
  const locked = disabled || checking || (restore && (blocked || !ids.length || ids.length > 128))
  const retry = confirm?.action === 'retry'
  const clean = err => String(err.message || err).replace(/^Error invoking remote method '.*?': Error: /, '')
  useLayoutEffect(() => {
    const node = dialog.current
    node.showModal()
    return () => node.close()
  }, [])
  useEffect(() => {
    if (!restore) return
    let live = true
    Promise.resolve(timeline.ensure?.()).then(() => window.forge.call('changes', context)).then(value => { if (live) setData(value) }, err => { if (live) setError(clean(err)) })
    return () => { live = false }
  }, [restore, context, timeline.ensure])
  function reset(checked) {
    setExcluded([]); setError(''); setData(null); setRestore(checked)
  }
  function choose(action, review) {
    dismiss()
    if (action === 'changes') open({ kind: 'changes', key: `changes:${message.timestamp}`, title: '此后的文件变更', since: message.timestamp })
    else branch(message, action, review)
  }
  async function prepare(action) {
    if (!restore) return action === 'retry' ? setConfirm({ action }) : choose(action)
    setChecking(true); setError('')
    try {
      const review = await window.forge.call('previewRewind', { ...context, timestamp: message.timestamp, ids })
      setConfirm({ action, review: { ...review, ids } })
    } catch (err) { setError(clean(err)) }
    finally { setChecking(false) }
  }
  if (message.role === 'assistant') return <dialog className="ot-rewind" aria-label="回到这条回复之后" ref={dialog} onCancel={dismiss} onClick={e => { if (e.target === dialog.current) dismiss() }}>
    <div>
      <div className="ot-title"><strong>回到这条回复之后</strong><button className="icon" title="取消" onClick={dismiss}><X/></button></div>
      <p>{preview(message)}</p>
      <p>保留这条回复，撤销此后的消息和上下文压缩。原对话保留在「会话分支」中。不会恢复文件或重新发送消息。</p>
      <div className="ot-confirm">
        <button onClick={dismiss}>取消</button>
        <button className="primary" disabled={disabled || !canForkMessage(store, index)} onClick={() => choose('after')}>确认回退</button>
      </div>
    </div>
  </dialog>
  return <dialog className="ot-rewind" aria-label="回到这条消息之前" ref={dialog} onCancel={dismiss} onClick={e => { if (e.target === dialog.current) dismiss() }}>
    <div><div className="ot-title"><strong>{confirm ? retry ? '确认重新生成？' : '确认回退并恢复文件？' : '回到这条消息之前'}</strong><button className="icon" title="取消" onClick={dismiss}><X/></button></div>
      <select aria-label="选择要回退的消息" value={index} disabled={!!confirm || checking} onChange={e => { setIndex(Number(e.target.value)); reset(false) }}>
        {model.users.map(({ index }, i) => <option value={index} key={index}>{i + 1} · {preview(store.messages[index])}</option>)}
      </select>
      {confirm ? <>
        {confirm.review && <>
          <p>将撤销以下 {ids.length} 个文件的所选变更。恢复前的版本会记入「文件变更」。</p>
          <div className="ot-file-list">{confirm.review.files.map(f => <div key={f.path}><strong>{f.action}{f.merged && ' · 保留其他改动'}</strong><span>{f.path}</span></div>)}</div>
        </>}
        {retry && <p>将重新发送这条消息及其图片，可能产生用量并再次执行工具。</p>}
        <div className="ot-confirm">
          <button onClick={() => setConfirm(null)}>返回</button>
          <button autoFocus className="primary" disabled={locked} onClick={() => choose(confirm.action, confirm.review)}>{retry ? restore ? '恢复文件并重新发送' : '确认重新发送' : '确认回退并恢复文件'}</button>
        </div>
      </> : <>
        <p>原对话保留在「会话分支」中。{!restore && '默认保留所有文件修改。'}</p>
        <label className="ot-restore"><input type="checkbox" checked={restore} disabled={checking || !message.timestamp || (disabled && !restore)} onChange={e => reset(e.target.checked)}/>同时撤销从这条提问开始的文件修改</label>
        {restore && <>
          <p>仅限当前分支中有快照的工具修改，不含终端和外部程序写入。请先保存编辑器中的修改。</p>
          {blocked ? <p role="alert">当前会话未连接或已设为只读，无法恢复文件。</p> : !data ? !error && <p>正在读取变更…</p> : !files.length ? <p>这几轮没有可用的文件记录。</p> : <>
            <div className="ot-file-list">{files.map(f => <label key={f.id} title={f.note || f.path}>
              <input type="checkbox" checked={!f.note && !excluded.includes(f.id)} disabled={checking || !!f.note} onChange={e => {
                setError(''); setExcluded(e.target.checked ? excluded.filter(id => id !== f.id) : [...excluded, f.id])
              }}/><span>{f.path}</span><small>{f.note ? '无快照' : `${f.count} 次`}</small>
            </label>)}</div>
            <p>已选 {ids.length} / {files.length} 个文件{ids.length > 128 && '，一次最多恢复 128 个'}。{checking && '正在核对文件…'}</p>
          </>}
          {error && <p role="alert">{error}</p>}
        </>}
        <div className="ot-choices">
          <button disabled={locked} onClick={() => prepare('edit')}><Undo2/>{restore ? '回退并重新编辑 · 预览文件…' : '回退并重新编辑'}</button>
          <button disabled={timeline.forkDisabled || !canForkMessage(store, index) || checking || restore} title={restore ? '独立分支共享工作目录，请先取消文件恢复' : undefined} onClick={() => choose('fork')}><GitFork/>从这里创建独立分支</button>
          <button disabled={locked} onClick={() => prepare('retry')}><RotateCcw/>重新生成…</button>
          <button disabled={checking || !message.timestamp} onClick={() => choose('changes')}><FileClock/>查看此后发生的修改</button>
        </div>
      </>}
    </div>
  </dialog>
}
