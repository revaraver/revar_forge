import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react'
import {preview, stamp} from './timelineModel.js'
import {messageText} from './ompMessage.js'
import './turn-rail.css'

const batch = 10
const clean = text => text.replace(/[*`#]+/g,'').replace(/\s+/g,' ').trim().slice(0,170)
function TurnPreview({index,users,messages,onGo,compact}) {
  const item=users[index], message=messages[item.index], date=stamp(message)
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

export default function TurnRail({timeline}) {
  const {model:{users},store,scroll,list,items,start,end,show,close}=timeline
  const [active,setActive]=useState(users.length-1),[hover,setHover]=useState(null)
  const [fade,setFade]=useState({top:false,bottom:false})
  const nav=useRef(null),stripRef=useRef(null),timer=useRef(null),pinnedTurn=useRef(null)
  const count=users.length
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
      while(lo<hi){const mid=(lo+hi+1)>>1;if(users[mid].index<=index)lo=mid;else hi=mid-1}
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
  const markers=useMemo(()=>{
    const result=[]
    for(let i=0;i<count;){
      const size=count>24 && Math.floor(i/batch)!==Math.floor(active/batch) ? Math.min(batch,count-i) : 1
      result.push({i,size});i+=size
    }
    return result
  },[count,active])
  useLayoutEffect(()=>{
    const strip=stripRef.current
    const button=nav.current?.querySelector('[aria-current=true]')
    if(button && !nav.current.matches(':hover,:focus-within') && strip){
      if(button.offsetTop<strip.scrollTop || button.offsetTop+button.offsetHeight>strip.scrollTop+strip.clientHeight)strip.scrollTop=button.offsetTop-strip.clientHeight/2
    }
    syncFade(strip)
  },[active,markers])
  useEffect(()=>()=>clearTimeout(timer.current),[])
  if(count<2)return null
  function isLeadingAttachment(m) {
    return m && (m.role === 'fileMention' || (m.role === 'custom' && (m.customType === 'forge-file-mention' || /^(?:image|video|audio)-attachment$/.test(m.customType || ''))))
  }
  function go(i){
    clearTimeout(timer.current);setHover(null);pinnedTurn.current=i;setActive(i);close()
    let targetKey = users[i].key
    let slot = items.findIndex(r => r.key === targetKey)
    while (slot > 0 && !items[slot - 1].header && items[slot - 1].card == null && isLeadingAttachment(store.messages[items[slot - 1].index])) {
      slot--
      targetKey = items[slot].key
    }
    show({key:targetKey,offset:16,quiet:true,pulse:true})
  }
  function enter(button,i,size){
    clearTimeout(timer.current)
    const area=nav.current.getBoundingClientRect(), box=button.getBoundingClientRect()
    const half=Math.min(area.height/2,size>1?165:85)
    const top=Math.max(half,Math.min(area.height-half,box.top+box.height/2-area.top))
    timer.current=setTimeout(()=>setHover({i,size,top}),75)
  }
  function leave(){clearTimeout(timer.current);timer.current=setTimeout(()=>setHover(null),200)}
  function key(e){
    const i=Number(e.target.dataset.turn)
    if(e.key==='Escape'){clearTimeout(timer.current);setHover(null);return}
    if(!Number.isFinite(i))return
    const next={ArrowDown:i+1,ArrowUp:i-1,Home:0,End:count-1}[e.key]
    if(next==null)return
    e.preventDefault();const n=Math.min(count-1,Math.max(0,next));go(n)
    requestAnimationFrame(()=>nav.current?.querySelector(`[data-turn="${n}"]`)?.focus())
  }
  const maskImage = fade.top && fade.bottom
    ? 'linear-gradient(to bottom, transparent, black 12%, black 88%, transparent)'
    : fade.top ? 'linear-gradient(to bottom, transparent, black 12%)'
    : fade.bottom ? 'linear-gradient(to bottom, black 88%, transparent)' : undefined
  return <nav ref={nav} className="ot-turn-rail" aria-label="对话轮次" onMouseLeave={leave} onKeyDown={key} onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))leave()}}>
    <div ref={stripRef} className="ot-markers" style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined} onScroll={e=>{clearTimeout(timer.current);setHover(null);syncFade(e.currentTarget)}}>
      {markers.map(({i,size})=><button key={i} data-turn={i} data-grouped={size>1} tabIndex={active===i?0:-1} aria-current={i===active}
        aria-label={size>1?`第 ${i+1} 至 ${i+size} 轮`:`第 ${i+1} 轮，共 ${count} 轮`}
        onMouseEnter={e=>enter(e.currentTarget,i,size)} onFocus={e=>enter(e.currentTarget,i,size)} onClick={()=>go(i)}><i/></button>)}
    </div>
    {hover && hover.i<count && <div className="ot-turn-card" data-grouped={hover.size>1} style={{top:hover.top}} onMouseEnter={()=>clearTimeout(timer.current)}>
      {Array.from({length:Math.min(hover.size,count-hover.i)},(_,j)=><TurnPreview key={j} users={users} index={hover.i+j} messages={store.messages} compact={hover.size>1} onGo={go}/>)}
    </div>}
  </nav>
}
