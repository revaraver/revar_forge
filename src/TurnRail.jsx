import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react'
import {preview, stamp} from './timelineModel.js'
import {messageText} from './ompMessage.js'
import {turnMarkers, turnChildren} from './turnGroups.mjs'
import './turn-rail.css'

const rangeLabel = ({start,end}) => `第 ${start+1} 至 ${end} 轮`
const clean = text => text.replace(/[*`#]+/g,'').replace(/\s+/g,' ').trim().slice(0,170)
function TurnPreview({index,users,messages,onGo,compact}) {
  const item=users[index], message=messages[item.index], date=compact ? NaN : stamp(message)
  let answer=''
  if(!compact)for(let i=(users[index+1]?.index ?? messages.length)-1;i>item.index;i--){
    const m=messages[i]
    if(m.role!=='assistant'||(m.hidden&&!m.deferred)||m.display===false)continue
    answer=clean(messageText(m))
    if(answer)break
  }
  return <button onClick={()=>onGo(index)}>
    <strong>{compact && <small>{index+1}</small>}{clean(preview(message))}</strong>
    {!compact && answer && <span>{answer}</span>}
    {!compact && <small>{index+1} / {users.length}<time>{Number.isFinite(date) && new Date(date).toLocaleString('zh-CN',{dateStyle:'medium',timeStyle:'short'})}</time></small>}
  </button>
}

function TurnCard({hover,users,messages,onGo,onDismiss,onEnter}) {
  const card=useRef(null)
  const [path,setPath]=useState([hover.group])
  const group=path.at(-1), grouped=group.unit>1
  const focus=useRef(hover.keyboard)
  useLayoutEffect(()=>{
    card.current.scrollTop=0
    if(focus.current)card.current.querySelector('button:not(.ot-turn-back)').focus({preventScroll:true})
  },[group])
  function navigate(next,keyboard){
    focus.current=keyboard
    setPath(next ? [...path,next] : path.slice(0,-1))
  }
  function key(e){
    if(e.key==='ArrowLeft'){
      e.preventDefault()
      if(path.length>1)navigate(null,true)
      else onDismiss()
    }else if(e.key==='ArrowUp' || e.key==='ArrowDown'){
      e.preventDefault()
      const sibling=e.key==='ArrowUp'?e.target.previousElementSibling:e.target.nextElementSibling
      if(sibling?.matches('button'))sibling.focus()
    }
  }
  const previewRow=index=><TurnPreview key={index} users={users} index={index} messages={messages} compact={grouped} onGo={onGo}/>
  return <div ref={card} className="ot-turn-card" data-grouped={grouped} style={{top:hover.top}}
    onMouseEnter={onEnter} onKeyDown={key}>
    {grouped ? <>
      <small className="ot-turn-range">{rangeLabel(group)}</small>
      {path.length>1 && <button className="ot-turn-back" onClick={e=>navigate(null,e.detail===0)}>‹ 返回上层</button>}
      {turnChildren(group).map(child=>child.unit===1 ? previewRow(child.start) :
        <button key={child.start} className="ot-turn-subgroup" onClick={e=>navigate(child,e.detail===0)}>
          {rangeLabel(child)}<i aria-hidden="true">›</i>
        </button>)}
    </> : previewRow(group.start)}
  </div>
}

export default function TurnRail({timeline}) {
  const {model:{users},store,scroll,list,items,start,end,show,close}=timeline
  const [selected,setActive]=useState(users.length-1),[hover,setHover]=useState(null)
  const [fade,setFade]=useState({top:false,bottom:false})
  const nav=useRef(null),stripRef=useRef(null),timer=useRef(null),pinnedTurn=useRef(null)
  const count=users.length,active=Math.max(0,Math.min(count-1,selected))
  const syncFade = el => {
    if (!el) return
    const top = el.scrollTop > 2
    const bottom = el.scrollHeight - el.clientHeight - el.scrollTop > 2
    setFade(prev => prev.top === top && prev.bottom === bottom ? prev : { top, bottom })
  }
  // The scroll area is a sibling. Wait for React to attach both DOM refs on first mount.
  useEffect(()=>{
    const node=scroll.current, container=list.current
    if(count<2 || !node || !container)return
    let frame=0
    function measure(){
      frame=0
      if(!node.clientHeight || !container.childElementCount)return
      if(pinnedTurn.current!=null){setActive(Math.min(count-1,pinnedTurn.current));return}
      if(end===items.length && node.scrollTop+node.clientHeight>=node.scrollHeight-28){setActive(count-1);return}
      const y=node.getBoundingClientRect().top+48
      const rows=container.children
      let lo=0,hi=rows.length-1
      while(lo<hi){const mid=(lo+hi)>>1;if(rows[mid].getBoundingClientRect().bottom<y)lo=mid+1;else hi=mid}
      const index=items[start+lo]?.index
      lo=0;hi=count-1
      while(lo<hi){const mid=Math.ceil((lo+hi)/2);if(users[mid].index<=index)lo=mid;else hi=mid-1}
      setActive(lo)
    }
    const schedule=()=>{if(!frame)frame=requestAnimationFrame(measure)}
    const unpin=()=>{if(pinnedTurn.current!=null){pinnedTurn.current=null;schedule()}}
    const observer=new ResizeObserver(schedule)
    observer.observe(node);observer.observe(container)
    node.addEventListener('scroll',schedule,{passive:true})
    node.addEventListener('wheel',unpin,{passive:true})
    node.addEventListener('touchmove',unpin,{passive:true})
    node.addEventListener('pointerdown',unpin,{passive:true})
    schedule()
    return ()=>{
      observer.disconnect();cancelAnimationFrame(frame)
      node.removeEventListener('scroll',schedule)
      node.removeEventListener('wheel',unpin)
      node.removeEventListener('touchmove',unpin)
      node.removeEventListener('pointerdown',unpin)
    }
  },[scroll,list,items,start,end,users,count])
  const markers=useMemo(()=>turnMarkers(count,active),[count,active])
  useLayoutEffect(()=>{
    const strip=stripRef.current
    if(!strip)return
    const button=strip.querySelector('[aria-current=true]')
    function follow(){
      if(pinnedTurn.current===active || !nav.current.matches(':hover,:focus-within')){
        if(button.offsetTop<strip.scrollTop || button.offsetTop+button.offsetHeight>strip.scrollTop+strip.clientHeight)
          strip.scrollTop=button.offsetTop+(button.offsetHeight-strip.clientHeight)/2
      }
      syncFade(strip)
    }
    follow()
    const observer=new ResizeObserver(follow)
    observer.observe(strip)
    return ()=>observer.disconnect()
  },[active,markers])
  useEffect(()=>()=>clearTimeout(timer.current),[])
  if(count<2)return null
  function isLeadingAttachment(m) {
    return m && (m.role === 'fileMention' || (m.role === 'custom' && (m.customType === 'forge-file-mention' || /^(?:image|video|audio)-attachment$/.test(m.customType || ''))))
  }
  function dismiss(){
    if(hover && nav.current.querySelector('.ot-turn-card:focus-within')){
      stripRef.current.querySelector(`[data-turn="${hover.group.start}"]`)?.focus({preventScroll:true})
    }
    clearTimeout(timer.current);setHover(null)
  }
  function go(i){
    const restore=nav.current.matches(':focus-within')
    clearTimeout(timer.current);setHover(null);pinnedTurn.current=i;setActive(i);close()
    const user=users[i]
    let targetKey=user.key
    // Deferred turns have no mounted row. show() loads their page by key.
    if(!user.deferred){
      let slot=0,hi=items.length
      while(slot<hi){
        const mid=Math.floor((slot+hi)/2)
        if(items[mid].index<user.index)slot=mid+1
        else hi=mid
      }
      if(items[slot]?.key===targetKey){
        while(slot>0 && !items[slot-1].header && items[slot-1].card==null && isLeadingAttachment(store.messages[items[slot-1].index])){
          targetKey=items[--slot].key
        }
      }
    }
    show({key:targetKey,offset:16,quiet:true,pulse:true})
    if(restore)requestAnimationFrame(()=>stripRef.current?.querySelector(`[data-turn="${i}"]`)?.focus({preventScroll:true}))
  }
  function enter(button,group,keyboard=false){
    clearTimeout(timer.current)
    const area=nav.current.getBoundingClientRect(), box=button.getBoundingClientRect()
    const half=Math.min(area.height/2,group.unit>1?165:85)
    const top=Math.max(half,Math.min(area.height-half,box.top+box.height/2-area.top))
    const open=()=>setHover({group,top,keyboard})
    if(keyboard)open()
    else timer.current=setTimeout(open,75)
  }
  function leave(){clearTimeout(timer.current);timer.current=setTimeout(()=>setHover(null),200)}
  function key(e){
    if(e.key==='Escape'){dismiss();return}
    const i=Number(e.target.dataset.turn)
    if(!Number.isFinite(i))return
    if(e.key==='ArrowRight'){
      e.preventDefault();enter(e.target,markers.find(m=>m.start===i),true);return
    }
    if(e.key==='PageUp'||e.key==='PageDown'){
      e.preventDefault()
      const sibling=e.key==='PageUp'?e.target.previousElementSibling:e.target.nextElementSibling
      sibling?.focus()
      return
    }
    const next={ArrowDown:i+1,ArrowUp:i-1,Home:0,End:count-1}[e.key]
    if(next==null)return
    e.preventDefault();go(Math.min(count-1,Math.max(0,next)))
  }
  const maskImage = fade.top && fade.bottom
    ? 'linear-gradient(to bottom, transparent, black 12%, black 88%, transparent)'
    : fade.top ? 'linear-gradient(to bottom, transparent, black 12%)'
    : fade.bottom ? 'linear-gradient(to bottom, black 88%, transparent)' : undefined
  return <nav ref={nav} className="ot-turn-rail" aria-label="对话轮次" onMouseLeave={leave} onKeyDown={key} onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))leave()}}>
    <div ref={stripRef} className="ot-markers" style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined} onScroll={e=>{clearTimeout(timer.current);setHover(null);syncFade(e.currentTarget)}}>
      {markers.map(group=><button key={group.start} data-turn={group.start} data-turn-unit={group.unit} data-grouped={group.unit>1}
        tabIndex={active===group.start?0:-1} aria-current={group.start===active}
        aria-label={group.unit>1?rangeLabel(group):`第 ${group.start+1} 轮，共 ${count} 轮`}
        onMouseEnter={e=>enter(e.currentTarget,group)} onFocus={e=>enter(e.currentTarget,group)} onClick={()=>go(group.start)}><i/></button>)}
    </div>
    {hover && markers.includes(hover.group) && <TurnCard key={`${hover.group.start}:${hover.keyboard}`} hover={hover}
      users={users} messages={store.messages} onGo={go} onDismiss={dismiss} onEnter={()=>clearTimeout(timer.current)}/>}
  </nav>
}
