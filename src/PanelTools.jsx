import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { AlertCircle, ChartPie, RefreshCw } from 'lucide-react'
import BusyDots from './BusyDots.jsx'
import './compactions.css'

export function Icon({ icon: Glyph, title, ...props }) {
  return <button className="icon" type="button" title={title} aria-label={title} {...props}><Glyph size={16} /></button>
}

export function Empty({ icon: Glyph, children, retry }) {
  return <div className="op-empty">{Glyph && <Glyph size={22} />}<div>{children}</div>
    {retry && <button className="op-action" onClick={retry}><RefreshCw size={14} />重试</button>}
  </div>
}

export function Pending({ resource }) {
  if (resource.error) return <Empty icon={AlertCircle} retry={resource.refresh}>{resource.error}</Empty>
  return <Empty><BusyDots size={18}/> 正在读取…</Empty>
}

function subscribeVisibility(change) {
  document.addEventListener('visibilitychange', change)
  return () => document.removeEventListener('visibilitychange', change)
}
const pageVisible = () => !document.hidden
const hidden = () => false
const noSubscription = () => () => {}
export function useViewVisible(visible = true) {
  return useSyncExternalStore(visible ? subscribeVisibility : noSubscription, visible ? pageVisible : hidden)
}

export function useResource(key, load, matches, enabled = true) {
  const [state, setState] = useState({})
  const latest = useRef(null)
  latest.current = { load, matches }
  const reload = useRef(null)
  const refresh = useCallback(() => reload.current?.(), [])
  // Serialize reads. A burst of progress frames needs at most one trailing snapshot.
  useEffect(() => {
    if (!enabled) return
    let disposed = false, reading = false, dirty = false, timer
    function schedule() {
      if (!timer) timer = setTimeout(read, 125)
    }
    async function read() {
      clearTimeout(timer)
      timer = undefined
      if (reading) { dirty = true; return }
      reading = true
      setState(previous => ({ ...previous, error: '', loading: true }))
      try {
        const data = await latest.current.load()
        if (!disposed) setState({ data, key })
      } catch (error) {
        if (!disposed) setState({ key, error: error.message })
      } finally {
        reading = false
        if (dirty && !disposed) { dirty = false; schedule() }
      }
    }
    reload.current = read
    const off = latest.current.matches && window.forge.on(event => {
      if (latest.current.matches?.(event)) schedule()
    })
    read()
    return () => { disposed = true; clearTimeout(timer); off?.(); reload.current = null }
  }, [key, enabled])
  return state.key === key ? { ...state, refresh } : { loading: true, refresh }
}

export function Refresh({ resource }) {
  return <Icon icon={RefreshCw} title="刷新" onClick={resource.refresh} disabled={resource.loading} />
}

const categoryNames = {
  systemPrompt:'系统提示词', systemTools:'工具定义', systemContext:'系统上下文',
  instructionFiles:'指令文件', skills:'技能', messages:'对话消息'
}
const usageNames = { input:'输入', output:'输出', cacheRead:'缓存读取', cacheWrite:'缓存写入' }
const purposes = { conversation:'对话', 'cache-warm':'缓存预热', compaction:'上下文压缩', title:'生成标题', summary:'生成摘要' }
const units = n => n?.toLocaleString('zh-CN') ?? '—'
const dollars = n => n > 0 && n < 0.0001 ? '< $0.0001' : `$${n.toFixed(4)}`
const amount = item => item.priced ? dollars(item.cost) : '未计价'

function CostTable({sum,title}) {
  return <div className="occ-cost">
    <strong>{title}</strong>
    <div><span>{units(sum.calls)} 次调用</span><span>{units(sum.total)} tokens</span><b>{amount(sum)}</b></div>
    {Object.entries(sum.parts).map(([key,value]) => <div key={key}><span>{usageNames[key]}</span><span>{units(value.tokens)}</span><span>{amount(value)}</span></div>)}
    {Object.keys(sum.purposes).length > 1 && <details><summary>按用途查看</summary>
      {Object.entries(sum.purposes).map(([key,value]) => <div key={key}><span>{purposes[key] || key}</span><span>{units(value.calls)} 次</span><span>{amount(value)}</span></div>)}
    </details>}
    {sum.calls > sum.priced && <small>有 {units(sum.calls-sum.priced)} 次调用未记录费用。</small>}
  </div>
}
function ProjectUsage({id}) {
  const resource = useResource(id,() => window.forge.call('projectUsage',{id}))
  if (!resource.data || resource.error) return <Pending resource={resource}/>
  const {project,session,files,unavailable} = resource.data
  return <>
    <div className="op-line"><small>同一工作目录 · {units(files-unavailable)} 个已保存会话</small><Refresh resource={resource}/></div>
    {unavailable > 0 && <small>另有 {unavailable} 个会话暂时无法读取。</small>}
    <CostTable sum={session} title="当前会话记录"/>
    <CostTable sum={project} title="项目合计"/>
    <small>统计已写入会话文件的各分支调用。项目合计按记录去重，包含后台模型用量。与实时会话统计可能有差异。</small>
  </>
}

export function ContextBreakdown({id,state,stats}) {
  const [showCost,setShowCost] = useState(false)
  const resource = useResource(id,() => window.forge.call('contextBreakdown',{id}),event => event.id === id &&
    (event.type === 'reload' || (event.type === 'rpc' && ['agent_end','manual_compaction_end','auto_compaction_end','model_change','config_update'].includes(event.frame.type))))
  const data = resource.data
  const categories = data?.categories || []
  const cost = stats?.cost
  const limit = data?.contextWindow ?? state?.contextUsage?.contextWindow
  return <section className="occ-breakdown">
    <div className="op-line"><strong><ChartPie size={14}/> 上下文构成</strong><Refresh resource={resource}/></div>
    {resource.error ? <small>{resource.error}</small> : data ? <>
      {limit > 0 && <div className="occ-bar" aria-hidden="true">{categories.map(({id,tokens}) => <i key={id} data-category={id} style={{width:`${100*tokens/limit}%`}}/>)}</div>}
      {categories.map(({id,label,tokens}) => <div className="occ-category" key={id}>
        <i data-category={id}/><span>{categoryNames[id] || label}</span><span>{units(tokens)}</span>
        {limit > 0 && <span>{(100*tokens/limit).toFixed(1)}%</span>}
      </div>)}
      <div className="occ-meta"><span>已用 {units(data.usedTokens)}</span><span>可用 {units(data.freeTokens)}</span></div>
      <div className="occ-meta"><span>压缩阈值 {units(data.thresholdTokens)}</span><span>预留 {units(data.autoCompactBufferTokens)}</span></div>
    </> : <small>{resource.loading ? '正在读取上下文…' : '当前会话没有提供分类用量'}</small>}
    {cost && typeof cost === 'object' && <dl>{Object.entries({...usageNames,total:'合计'}).map(([key,label]) => Number.isFinite(cost[key]) && <div key={key}><dt>{label}费用</dt><dd>{dollars(cost[key])}</dd></div>)}</dl>}
    <details onToggle={event => setShowCost(event.currentTarget.open)}><summary>会话与项目费用明细</summary>
      {showCost && <ProjectUsage id={id}/>}
    </details>
  </section>
}

export function useFollow(value) {
  const ref = useRef(null)
  const following = useRef(true)
  useEffect(() => {
    const node = ref.current
    if (node && following.current) node.scrollTop = node.scrollHeight
  }, [value])
  return {
    ref,
    onScroll({ currentTarget: node }) {
      following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 40
    }
  }
}
