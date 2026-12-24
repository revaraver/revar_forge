import React,{useEffect,useRef,useState} from 'react'
import {Search,ArrowRight,ChevronRight} from 'lucide-react'
const api=window.forge
export function useScope(session,toast){
  const id=session?.sid||session?.id,cwd=session?.cwd
  const [value,set]=useState(null)
  useEffect(()=>{
    let latest=0
    const read=()=>{
      const n=++latest
      api.call('scopeGet',{id,cwd}).then(({config})=>{if(n===latest)set({id,cwd,config})},toast)
    }
    read()
    const off=api.on(e=>{if(e.type==='scopeChanged'&&(e.scope==='global'||e.scope==='project'||e.id===id||e.cwd===cwd))read()})
    return ()=>{latest++;off()}
  },[id,cwd])
  return value?.id===id&&value?.cwd===cwd?value?.config:null
}
export function typography(config){
  const c=config||{}
  return {'--font':c.fontFamily,'--mono':c.monoFont,'--chat-size':c.fontSize?`${c.fontSize}px`:undefined,'--input-line':c.lineHeight,'--chat-line':c.lineHeight,zoom:c.zoom?c.zoom/100:undefined}
}
export function useNavigator(active,activate,sessions,dock,home,toast){
  const [stack,set]=useState({back:[],forward:[]})
  const held=useRef(null)
  useEffect(()=>api.on(e=>{
    if(e.type!=='sessionDeleted')return
    const keep=item=>item.id!==e.id&&item.tab?.sessionId!==e.id
    if(held.current&&!keep(held.current))held.current=null
    set(old=>({back:old.back.filter(keep),forward:old.forward.filter(keep)}))
  }),[])
  const select=(s,tab,travel)=>{
    if(s.id!==active){
      const visit={id:active,tab:dock.current?.current?.()}
      set(old=>travel==='back'?{back:old.back.slice(0,-1),forward:old.forward.concat(visit)}:travel==='forward'?{back:old.back.concat(visit),forward:old.forward.slice(0,-1)}:{back:old.back.slice(-79).concat(visit),forward:[]})
      held.current=tab?.kind?{id:s.id,tab}:null
      activate(s.id)
    }else if(tab?.kind)dock.current?.open(tab)
    if(home)localStorage.setItem('forge.last',JSON.stringify(s.id))
  }
  useEffect(()=>{if(held.current?.id===active&&dock.current){dock.current.open(held.current.tab);held.current=null}},[active,sessions])
  function travel(direction){
    const item=stack[direction].at(-1)
    if(!item)return
    const target=!item.id?item:sessions.find(s=>s.id===item.id)
    if(target)select(target,item.tab,direction)
    else{set(old=>({...old,[direction]:old[direction].slice(0,-1)}));toast('上次访问的对话已不可用')}
  }
  return {select,back:()=>travel('back'),forward:()=>travel('forward'),canBack:!!stack.back.length,canForward:!!stack.forward.length}
}
export function CommandPanel({items,close}){
  const [filter,query]=useState(''),[index,set]=useState(0)
  const rows=items.filter(r=>r&&r[0].toLowerCase().includes(filter.toLowerCase().trim()))
  function run(i){if(rows[i]){close();rows[i][1]()}}
  const list=useRef(null)
  useEffect(()=>list.current?.children[index]?.scrollIntoView({block:'nearest'}),[index])
  return <div className="hub-shade" onMouseDown={e=>e.target===e.currentTarget&&close()}><section role="dialog" aria-label="命令面板" className="hub-menu" onKeyDown={e=>{
    e.stopPropagation();if(e.nativeEvent.isComposing)return
    if(e.key==='Escape')close()
    if(e.key==='Enter')run(index)
    if(['ArrowDown','ArrowUp'].includes(e.key)&&rows.length){e.preventDefault();set((index+(e.key==='ArrowUp'?-1:1)+rows.length)%rows.length)}
  }}><header><Search size={17}/><input autoFocus placeholder="搜索操作、面板或对话" value={filter} onChange={e=>{query(e.target.value);set(0)}}/></header>
    <div ref={list}>{rows.map(([label,_,hint],i)=><button key={i} aria-selected={index===i} onMouseMove={()=>set(i)} onClick={()=>run(i)}><ChevronRight/><span>{label}</span><small>{hint}</small>{index===i&&<ArrowRight/>}</button>)}{!rows.length&&<p>没有匹配的操作</p>}</div></section></div>
}
