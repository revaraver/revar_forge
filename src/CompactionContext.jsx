import React, { memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, Check, ChevronRight, Copy, Search } from 'lucide-react'
import { contextGroups, readableJson } from './contextGroups.mjs'

function CopyText({label = '复制',text,payload}) {
  const [status,setStatus] = useState('')
  const timer = useRef()
  useEffect(() => () => clearTimeout(timer.current),[])
  async function copy() {
    try {
      await navigator.clipboard.writeText(text ?? JSON.stringify(payload,null,2))
      setStatus('已复制')
    } catch {
      setStatus('复制失败')
    }
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setStatus(''),1500)
  }
  return <button type="button" className="occ-copy" onClick={copy} aria-live="polite">
    {status === '已复制' ? <Check size={13}/> : <Copy size={13}/>}{status || label}
  </button>
}

function TokenCount({value}) {
  return Number.isFinite(value) && <span className="occ-count">约 {value.toLocaleString('zh-CN')} tokens</span>
}

function Disclosure({open,toggle,title,count,tokens}) {
  return <button type="button" className="occ-disclosure" aria-expanded={open} onClick={toggle}>
    <ChevronRight size={14} className="occ-toggle"/><span>{title}</span>
    {count != null && <span>{typeof count === 'number' ? `${count} 项` : count}</span>}<TokenCount value={tokens}/>
  </button>
}

function Text({text,hit}) {
  return <div className="occ-text">{hit ? <>{text.slice(0,hit.index)}<mark>{hit[0]}</mark>{text.slice(hit.index+hit[0].length)}</> : text}</div>
}

const Item = memo(function Item({item,group,collapsed,setClosed,hit,onLocateTurn}) {
  const [folded,setFolded] = useState(collapsed)
  const open = setClosed ? !collapsed : !folded
  function toggle() {
    if (!setClosed) return setFolded(open)
    setClosed(previous => {
      const next = new Set(previous)
      if (open) next.add(item)
      else next.delete(item)
      return next
    })
  }
  const title = group && group.title !== item.title ? `${group.title} · ${item.title}` : item.title
  const {text,turn} = item
  return <div className="occ-item">
    <div className="occ-row">
      <Disclosure title={title} tokens={item.tokens ?? group?.tokens} open={open} toggle={toggle}/>
      <div className="occ-actions">
        {turn != null && onLocateTurn && <button type="button" className="occ-locate" aria-label={`定位第 ${turn} 轮`} onClick={() => onLocateTurn(turn)}>
          <ArrowUpRight size={13}/>定位
        </button>}
        <CopyText text={item.raw ?? text}/>
      </div>
    </div>
    {open && <Text text={text} hit={hit}/>}
  </div>
})

function Group({group,items,hits,onLocateTurn}) {
  const [open,setOpen] = useState(!!hits)
  const [closed,setClosed] = useState(() => new Set())
  if (group.items.length === 1) return <Item item={items[0]} group={group} collapsed={!hits} hit={hits?.get(items[0])?.hit} onLocateTurn={onLocateTurn}/>
  const allOpen = !closed.size || !items.some(item=>closed.has(item))
  return <div className="occ-group">
    <div className="occ-row">
      <Disclosure title={group.title} count={!hits && group.detail || items.length} tokens={items.length === group.items.length ? group.tokens : undefined}
        open={open} toggle={() => setOpen(!open)}/>
      {open && <button type="button" className="occ-batch" onClick={()=>setClosed(allOpen ? new Set(items) : new Set())}>
        {allOpen ? '全部收起' : '全部展开'}
      </button>}
    </div>
    {open && items.map((item,i) => {
      const match = hits?.get(item)
      return <Item key={match?.index ?? i} item={item} collapsed={closed.has(item)} setClosed={setClosed} hit={match?.hit} onLocateTurn={onLocateTurn}/>
    })}
  </div>
}

const Results = memo(function Results({groups,json,query,onLocateTurn}) {
  const list = useRef(null)
  useLayoutEffect(() => {
    if (!query) return
    const first = list.current.querySelector('mark')
    if (first) first.scrollIntoView({block:'nearest',container:'nearest'})
    else list.current.scrollTop = 0
  },[query])
  const pattern = query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),'iu') : null
  const hits = pattern ? new Map() : null
  function matching(items,all) {
    if (!pattern) return items
    return items.filter((item,index) => {
      const hit = pattern.exec(item.text)
      if (!hit && !all && !pattern.test(item.title) && !(item.raw && pattern.test(item.raw))) return false
      hits.set(item,{index,hit})
      return true
    })
  }
  let count = 0
  let rows
  if (json != null) {
    const hit = pattern?.exec(json)
    if (!pattern || hit) {
      count = 1
      rows = <Text text={json} hit={hit}/>
    }
  } else {
    rows = groups.map(group => {
      const items = matching(group.items,pattern?.test(group.title))
      count += items.length
      return items.length ? <Group key={group.title} group={group} items={items} hits={hits} onLocateTurn={onLocateTurn}/> : null
    })
  }
  return <div className="occ-list" ref={list}>
    {((pattern && json == null) || !count) && <div role="status">{count ? `找到 ${count} 项` : pattern ? '没有匹配项' : '暂无可显示的内容'}</div>}
    {rows}
  </div>
})

const Viewer = memo(function Viewer({snapshot,onLocateTurn}) {
  const [mode,setMode] = useState('分类查看')
  const [search,setSearch] = useState('')
  const query = useDeferredValue(search.trim())
  const {groups} = useMemo(() => contextGroups(snapshot),[snapshot])
  const json = useMemo(() => mode === '原始顺序' ? readableJson(snapshot.payload) : null,[mode,snapshot])
  return <>
    <div className="occ-meta" role="status">
      <strong>{snapshot.preview ? '压缩后本地预览 · 未发送' : '压缩后首次主模型请求'}</strong>
      <time>{new Date(snapshot.capturedAt).toLocaleString('zh-CN')}</time>
      <span>{[snapshot.provider,snapshot.model,snapshot.api].filter(Boolean).join(' · ')}</span>
      <TokenCount value={snapshot.counts?.total}/>
    </div>
    {snapshot.preview
      ? <div>下一次真实请求会自动替换此预览，实际发送的内容可能有所不同。隐藏推理和内联媒体原文已省略。</div>
      : <div title="before_provider_request">FOMP 发送前捕获。网关可能进一步转换请求。隐藏推理和内联媒体原文已省略。</div>}
    <div className="occ-toolbar">
      <div className="occ-modes" role="group" aria-label="上下文视图">
        {['分类查看','原始顺序'].map(name => <button type="button" key={name} aria-pressed={mode === name} onClick={() => setMode(name)}>{name}</button>)}
      </div>
      <label className="occ-search"><Search size={14}/><input type="search" aria-label="搜索上下文" placeholder="搜索上下文"
        value={search} onChange={event => setSearch(event.target.value)}/></label>
      <CopyText label="复制全部" payload={snapshot.payload}/>
    </div>
    <Results key={`${mode}/${!!query}`} groups={groups} json={json} query={query} onLocateTurn={onLocateTurn}/>
  </>
})

export default function CompactionContext({id,sid,entryId,firstKeptEntryId,onToggle,onLocateTurn,children}) {
  const [requested,setRequested] = useState(false)
  const [attempt,retry] = useState(0)
  const [loaded,setResult] = useState(null)
  // A late native ID can disambiguate a boundary shared by multiple cards.
  const result = (entryId ? loaded?.entryId === entryId : loaded?.firstKeptEntryId === firstKeptEntryId) ? loaded : null
  // Only a captured request is final. Keep listening while showing a preview.
  const watch = requested && result?.state !== 'ready'
  useEffect(() => {
    if (!watch) return
    if (!entryId && !firstKeptEntryId) {
      setResult({state:'empty',entryId,firstKeptEntryId})
      return
    }
    let generation = 0
    async function load() {
      const request = ++generation
      try {
        const snapshot = await window.forge.call('compactionContext',{sid,id,entryId,firstKeptEntryId})
        if (generation !== request) return
        const state = !snapshot ? 'empty' : snapshot.reconstructed ? 'reconstructed' : snapshot.preview ? 'preview' : 'ready'
        setResult({state,snapshot,entryId:entryId ?? snapshot?.entryId,firstKeptEntryId})
      } catch (error) {
        if (generation === request) setResult({state:'error',error:error.message,entryId,firstKeptEntryId})
      }
    }
    const off = window.forge.on(event => {
      if (event.type !== 'compactionContext' || event.sid !== sid) return
      if (entryId ? event.entryId === entryId : event.firstKeptEntryId === firstKeptEntryId) load()
    })
    load()
    return () => { generation++; off() }
  },[watch,id,sid,entryId,firstKeptEntryId,attempt])
  const visible = requested && !!result
  function select(event,context) {
    if (requested === context) return
    onToggle?.(event.currentTarget)
    if (!context && result?.state !== 'ready') setResult(null)
    setRequested(context)
  }
  return <>
    <div className="occ-tabs" role="group" aria-label="压缩详情">
      <button type="button" aria-pressed={!visible} onClick={event=>select(event,false)}>压缩摘要</button>
      <button type="button" aria-pressed={visible} aria-busy={requested && !visible} onClick={event=>select(event,true)}>完整上下文</button>
    </div>
    {!visible && children}
    {result && <ContextBody hidden={!visible} result={result} identified={!!(entryId || firstKeptEntryId)} onLocateTurn={onLocateTurn}
      onRetry={()=>{setResult(null); retry(attempt+1)}}/>}
  </>
}

function ContextBody({hidden,result,identified,onLocateTurn,onRetry}) {
  const {state,snapshot} = result
  const rebuilt = snapshot?.reconstructed && [snapshot.summary,snapshot.excerpt].filter(Boolean).join('\n\n')
  return <div className="occ-context" data-state={state} hidden={hidden}>
    {state === 'empty' && <div role="status">{identified ?
      '暂无请求快照。若仍在等待压缩后的首次主模型请求，捕获后会自动显示。未采集快照的历史记录无法还原完整请求。' :
      '此记录缺少压缩标识和保留边界，无法关联历史请求快照。'}</div>}
    {state === 'error' && <div role="alert">读取上下文失败 · {result.error} <button type="button" onClick={onRetry}>重试</button></div>}
    {state === 'reconstructed' && <>
      <div className="occ-toolbar"><strong>按历史记录重建 · 仅保存的摘要和原话摘录，非当时请求</strong><CopyText text={rebuilt}/></div>
      <div className="occ-text">{rebuilt}</div>
    </>}
    {(state === 'ready' || state === 'preview') && <Viewer snapshot={snapshot} onLocateTurn={onLocateTurn}/>}
  </div>
}
