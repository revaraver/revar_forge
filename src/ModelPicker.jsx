import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import {useVirtualizer} from '@tanstack/react-virtual'
import {Check, ChevronDown, Clock3, Layers, RefreshCw, Search, X} from 'lucide-react'
import BusyDots from './BusyDots.jsx'
import './model-picker.css'

import {combine, loadCatalog, getCachedCatalog, subscribeCatalog, thinkingEfforts, keyOf, normalize} from './modelCatalog.mjs'

const errorText=e=>e.message.replace(/^Error invoking remote method '.*?': Error: /,'')
const size=n=>(n/1000).toLocaleString(undefined,{maximumFractionDigits:1})+'K'
const titleFollow={
  name:'命名模型',
  label:'跟随当前对话模型',
  title:'每次命名时使用该对话的主模型',
  hint:'当前跟随各对话的主模型，选择列表中的模型可改为固定使用',
}

export function ModelSettingButton({name,label,onClick,disabled}){
  return <button type="button" className="os-model-picker" aria-label={`选择${name}`} aria-haspopup="dialog" disabled={disabled} onClick={onClick}>
    <span title={label}>{label}</span><ChevronDown/>
  </button>
}

export default function ModelPicker({id,current,onSelect,onClose,onRefreshed,restoreCwd,defaultSetting=false,effort,effortError,
  followCurrent,onFollowCurrent,followOption=titleFollow,allowReselect=false}){
  const dialog=useRef(null),search=useRef(null),list=useRef(null)
  const cached=getCachedCatalog()
  const [filter,scope]=useState(''),[query,setQuery]=useState(''),[index,highlight]=useState(0)
  const [items,setItems]=useState(()=>cached||[]),[loading,setLoading]=useState(()=>!cached),[warning,warn]=useState(''),[applying,save]=useState(false)
  const saving=applying||effort?.busy
  const [notice,setNotice]=useState('')
  const ranking=useRef(null)
  const [activeRoute,setActiveRoute]=useState(null)
  const [request,requestCatalog]=useState(()=>({action:restoreCwd?'snapshot':'open'}))
  useLayoutEffect(()=>{
    const el=dialog.current
    el.showModal();search.current.focus()
    return ()=>el.close()
  },[])
  useLayoutEffect(()=>{
    ranking.current=null
    setActiveRoute(null)
    return subscribeCatalog(refresh=>{
      if(!refresh)return
      setItems(ranking.current?combine(refresh.rows,ranking.current):refresh.rows)
      setNotice(refresh.notice)
      warn('')
    })
  },[id,restoreCwd])
  useEffect(()=>{
    const currentCache=getCachedCatalog()
    if(restoreCwd&&request.action==='snapshot'&&currentCache){
      setItems(currentCache);setLoading(false);warn('');setNotice('')
      return
    }
    let active=true
    setLoading(true);warn('');setNotice('')
    const show=(next,msg,route,picker)=>{
      setItems(next);setNotice(msg)
      if(picker){
        ranking.current=picker
        setActiveRoute(route?{id,key:keyOf(route)}:null)
      }
    }
    const options=restoreCwd?{...request,cwd:restoreCwd}:request
    loadCatalog(window.forge.call,id,options,show,()=>active)
      .then(()=>{if(active&&request.action==='refresh')onRefreshed?.()})
      .catch(e=>{if(active)warn(errorText(e))}).finally(()=>{if(active)setLoading(false)})
    return ()=>{active=false}
  },[id,request,restoreCwd])
  const {matches,providers,recent,shown}=useMemo(()=>{
    const terms=query.trim().split(/\s+/).map(normalize).filter(Boolean)
    const matches=items.filter(m=>terms.every(t=>m.search.includes(t)))
    const counts=new Map()
    for(const m of matches)counts.set(m.provider,(counts.get(m.provider)||0)+1)
    const recent=matches.filter(m=>m.recent)
    const providers=[...counts].sort(([a],[b])=>a.localeCompare(b))
    return {matches,providers,recent,shown:filter==='@recent'?recent:filter?matches.filter(m=>m.provider===filter):matches}
  },[items,query,filter])
  const settingName=defaultSetting?'默认模型':onFollowCurrent?followOption.name:null
  const selectedModel=current?.id&&items.find(m=>m.key===keyOf(current))
  const windowChanged=current?.contextWindow>0&&selectedModel?.contextWindow>0&&current.contextWindow!==selectedModel.contextWindow
  const currentEfforts=thinkingEfforts(current?.thinking)
  const selectedEfforts=thinkingEfforts(selectedModel?.thinking)
  const thinkingChanged=!!selectedModel&&currentEfforts.length>0&&JSON.stringify(currentEfforts)!==JSON.stringify(selectedEfforts)
  const currentHint=windowChanged?`当前会话仍使用 ${size(current.contextWindow)}，重新选择 ${current.id} 即可应用 ${size(selectedModel.contextWindow)}`:
    thinkingChanged?'思考强度选项已更新，可在对话输入框下方重新选择档位':
    followCurrent?followOption.hint:
    defaultSetting?'选择后自动保存为本层默认模型':current?.id?'当前使用 '+keyOf(current):'选择要使用的模型'
  const getItemKey=React.useCallback(i=>shown[i].key,[shown])
  const virtual=useVirtualizer({count:shown.length,getScrollElement:()=>list.current,
    getItemKey,estimateSize:()=>62,overscan:6,scrollPaddingStart:10,scrollPaddingEnd:10})
  useLayoutEffect(()=>{highlight(0);list.current.scrollTop=0},[filter,query])
  function chooseScope(value){
    scope(value);search.current.focus()
    if (!restoreCwd && value && value!=='@recent') requestCatalog({action:'provider',provider:value})
  }
  async function apply(select){
    if(saving)return
    save(true);warn('')
    try{await select();onClose()}catch(e){warn(errorText(e));save(false)}
  }
  function choose(m){
    if(!m||saving)return
    if(m===selectedModel&&!windowChanged&&!thinkingChanged&&!defaultSetting&&!allowReselect)return onClose()
    return apply(()=>onSelect(m))
  }
  function keys(e){
    e.stopPropagation()
    if(e.nativeEvent.isComposing)return
    if(e.key==='Escape'||(e.altKey&&e.code==='KeyM')){e.preventDefault();if(!saving)onClose();return}
    if(e.target!==search.current)return
    if(e.key==='Enter'){e.preventDefault();choose(shown[index]);return}
    if(['ArrowDown','ArrowUp'].includes(e.key)&&shown.length){
      e.preventDefault()
      const i=(index+(e.key==='ArrowDown'?1:-1)+shown.length)%shown.length
      highlight(i);virtual.scrollToIndex(i,{align:'auto'})
    }
  }
  const group=(value,name,count,icon)=><button type="button" key={value} aria-pressed={value===filter} onClick={()=>chooseScope(value)}>{icon}<span>{name}</span><small>{count}</small></button>
  return createPortal(<dialog className="model-picker" ref={dialog} aria-label="选择模型" onKeyDown={keys} onCancel={e=>{e.preventDefault();if(!saving)onClose()}} onPointerDown={e=>{if(e.target===dialog.current&&!saving)onClose()}}>
    <section>
      <header><strong>选择{settingName||'模型'}</strong><label><Search/><input ref={search} placeholder="全局搜索模型、提供商或路由组" aria-label="全局搜索模型" value={query} onChange={e=>{setQuery(e.target.value);scope('')}}/>{query&&<button className="icon" title="清空搜索" onClick={()=>{setQuery('');search.current.focus()}}><X/></button>}</label>
        <button type="button" className="mp-refresh" title={!restoreCwd&&filter&&filter!=='@recent'?'刷新 OMP 提供商 · '+filter:'刷新 OMP 模型目录'} disabled={loading||saving} onClick={()=>requestCatalog({action:'refresh',provider:filter==='@recent'?'':filter})}>{loading?<BusyDots/>:<RefreshCw/>}刷新</button>
        <button className="icon" title="关闭模型选择" disabled={saving} onClick={onClose}><X/></button>
      </header>
      <div className="mp-body"><nav aria-label="模型提供商">
        {onFollowCurrent&&<button type="button" aria-label={followOption.label} aria-pressed={followCurrent} disabled={saving}
          title={followOption.title} onClick={()=>followCurrent&&!allowReselect?onClose():apply(onFollowCurrent)}>
          <span>{followOption.label}</span>{followCurrent&&<Check/>}
        </button>}
        {group('','全部模型',matches.length,<Layers/>)}{recent.length>0&&group('@recent','最近使用',recent.length,<Clock3/>)}
        <h4>提供商</h4>{providers.map(([provider,n])=>group(provider,provider,n))}
      </nav>
      <div className="mp-results" ref={list} aria-label="模型列表">
        <div className="mp-rows" style={{height:virtual.getTotalSize()}}>
        {virtual.getVirtualItems().map(({index:i,start})=>{
          const m=shown[i]
          const selected=current?.provider===m.provider&&current?.id===m.id
          return <div key={m.key} className="mp-row" ref={virtual.measureElement} data-index={i} style={{transform:`translateY(${start}px)`}}>
            <button aria-current={selected} data-highlight={index===i} disabled={saving} title={m.key} onClick={()=>choose(m)}>
            <span><strong>{m.name||m.id}</strong><small>{onFollowCurrent&&id&&activeRoute?.id===id&&activeRoute.key===m.key&&'当前对话 · '}{m.key}</small></span>
            <span className="mp-tags">{m.id.startsWith('group/')&&<em>路由组</em>}{m.overContext&&<em>超出上下文</em>}{m.input?.includes('image')&&<em>图片</em>}{m.reasoning&&<em>推理</em>}
              {m.contextWindow>0&&<em title={`OMP · ${m.contextWindow.toLocaleString()} tokens`}>{size(m.contextWindow)}</em>}
            </span>
            {selected&&<Check aria-label="当前模型"/>}
            </button>
          </div>
        })}
        </div>
        {!shown.length&&<p>{loading?'正在读取 OMP 模型目录…':'没有匹配的模型'}{filter&&<button onClick={()=>chooseScope('')}>查看全部提供商</button>}</p>}
      </div></div>
      <footer>{warning||effortError?<span role="alert">{warning||effortError}</span>:<span role="status">{saving?(settingName?`正在保存${settingName}…`:'正在切换模型…'):windowChanged&&(!notice||notice.startsWith('已刷新'))?currentHint:notice||currentHint}</span>}
        {effort && current?.id && !applying ? <label title={keyOf(current)}>当前{settingName}的思考强度{effort.select}</label> : !warning&&<small>↑ ↓ 选择　Enter 确认　Esc 关闭</small>}</footer>
    </section>
  </dialog>,document.body)
}
