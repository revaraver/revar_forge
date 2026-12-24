import {confirmAction} from './confirmAction.js'
import React,{useEffect,useState} from 'react'
import {ChevronRight,RotateCw,Send,Square,SquareTerminal} from 'lucide-react'
import {Empty,Icon,Pending,Refresh,useFollow,useResource} from './PanelTools.jsx'

const labels={starting:'启动中',ready:'就绪',running:'运行中',stopping:'停止中',exited:'已退出',failed:'失败',stopped:'已停止'}
const running=unit=>['ready','starting','running'].includes(unit?.state)
const status=u=>(labels[u.state]||u.state)+(u.exitCode!=null?` · ${u.exitCode}`:'')
export default function Services({session:{cwd},tab,visible,openTab,toast}){
  const id=tab.serviceId
  const [text,edit]=useState(''),[pending,setPending]=useState(false)
  const read=useResource(`${cwd}:${id}:${visible}`,()=>!visible?null:id?window.forge.call('service',{cwd,id,action:'logs'}):window.forge.call('services',{cwd}))
  const unit=read.data?.unit,live=running(unit)
  const follow=useFollow(read.data?.text)
  useEffect(()=>{
    if(!visible||!live)return
    const timer=setInterval(read.refresh,2500)
    return ()=>clearInterval(timer)
  },[live,visible,read.refresh])
  async function perform(action){
    if(action!=='send'&&!await confirmAction(action==='stop'?'停止服务':'重启服务',`${action==='stop'?'停止':'重启'}项目服务「${unit.label}」？`))return
    setPending(true)
    try{await window.forge.call('service',{cwd,id,generation:unit.generation,action,text});edit('');read.refresh()}
    catch(e){toast(e.message)}finally{setPending(false)}
  }
  if(!visible)return null
  if(!read.data)return <Pending resource={read}/>
  return <>
    <div className="op-bar"><strong className="op-grow op-cut" title={unit?.label}>{unit?.label||'项目服务'}</strong>
      {unit&&<><span className="op-dim">{status(unit)}</span>{live&&<Icon icon={Square} title="停止服务" disabled={pending} onClick={()=>perform('stop')}/>}
        <Icon icon={RotateCw} title="重启服务" disabled={pending} onClick={()=>perform('restart')}/></>}
      <Refresh resource={read}/>
    </div>
    {unit?<><div className="op-scroll" {...follow}><pre className="op-code op-wrap">{read.data.text||'暂无服务输出'}</pre></div>
      {live&&<form className="op-bar op-nav" onSubmit={e=>{e.preventDefault();perform('send')}}><input placeholder="发送一行到标准输入" value={text} onChange={e=>edit(e.target.value)}/><Icon icon={Send} type="submit" title="发送输入" disabled={pending||!text.trim()}/></form>}</>:
      <div className="op-scroll">{read.data.map(item=><button className="op-item op-task" key={item.id} onClick={()=>openTab({kind:'service',serviceId:item.id,title:item.label})}>
        <SquareTerminal/><div className="op-grow"><strong className="op-cut">{item.label}</strong><span className="op-cut op-dim">{item.pids.length?'PID '+item.pids.join(', '):new Date(item.startedAt).toLocaleString()}</span></div><span className="op-dim">{status(item)}</span><ChevronRight/></button>)}
      {!read.data.length&&<Empty icon={SquareTerminal}>此目录没有由 OMP 托管的项目进程</Empty>}</div>}
  </>
}
