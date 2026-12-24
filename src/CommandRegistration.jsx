import React,{useEffect,useState} from 'react'
import {RefreshCw,SquareTerminal} from 'lucide-react'
import './command-registration.css'

const labels={managed:'已注册',external:'已注册 · 已有脚本',missing:'未注册',conflict:'同名冲突',repair:'需要修复',migrate:'其他安装'}
const dismissed='forge.commandWelcomeDismissed'
const changed='forge-command-registration'
export default function CommandRegistration({toast,welcome=false}){
  const [hidden,hide]=useState(()=>welcome&&localStorage.getItem(dismissed)==='true')
  const [state,set]=useState(null),[busy,wait]=useState('status'),[error,fail]=useState('')
  async function request(action){
    wait(action);fail('')
    try{
      const next=await window.forge.call('commandRegistration',{action})
      set(next)
      if(next.changed){
        window.dispatchEvent(new CustomEvent(changed,{detail:next}))
        toast(next.warning||(action==='register'?'已注册命令，请打开新终端使用。':'已注销 Forge 注册的命令，新终端生效。'))
      }
    }catch(e){fail(String(e.message||e).replace(/^Error invoking remote method '.*?': Error: /,''))}
    finally{wait('')}
  }
  useEffect(()=>{
    if(hidden)return
    const update=event=>{set(event.detail);fail('')}
    window.addEventListener(changed,update)
    request('status')
    return ()=>window.removeEventListener(changed,update)
  },[hidden])
  if(hidden)return null
  const conflict=state?.commands.some(c=>c.status==='conflict')
  const external=state?.commands.some(c=>c.status==='external')
  const repair=state?.commands.some(c=>c.status==='repair')
  const summary=busy?({status:'正在检查…',register:'正在注册…',unregister:'正在注销…'})[busy]:
    !state?'检查失败':conflict?'同名冲突':state.registered?'已注册':state.previous?'其他安装':repair?'需要修复':external?'部分已注册':'未注册'
  return <section className="command-registration" aria-label="命令行快捷命令">
    <div className="command-heading">
      <SquareTerminal size={16}/><strong>命令行 · <code>rf</code> / <code>fomp</code></strong>
      <span role="status" data-ready={state?.registered}>{summary}</span>
      <button type="button" className="icon" aria-label="刷新命令状态" title="刷新命令状态" disabled={!!busy} onClick={()=>request('status')}><RefreshCw className={busy==='status'?'spin':''}/></button>
    </div>
    <p>在任意目录的终端或 Win+R 中启动当前包的 FOMP。仅在注册时按需添加用户 PATH，新开的终端生效。</p>
    {conflict&&<p role="alert">已有同名命令。请先自行处理冲突，再刷新状态。Forge 会保留原文件。</p>}
    {state?.previous&&<p>切换后，命令将改用当前程序包。原位置为 <code>{state.previous}</code></p>}
    {state&&(!welcome||state.previous)&&<p>当前包入口　<code>{state.target}</code></p>}
    {external&&<p>已有脚本可继续使用，注销时也会保留。</p>}
    {state&&(!welcome||conflict||external||repair)&&<ul>{state.commands.map(({name,status,file})=>
      <li key={name} data-conflict={status==='conflict'}><span>{name} · {labels[status]}</span><code>{file}</code></li>)}</ul>}
    {error&&<p role="alert">{error}</p>}
    {state?.warning&&<p role="alert">{state.warning}</p>}
    <div className="command-actions">
      {state?.canRegister&&<button type="button" className="minor" disabled={!!busy} onClick={()=>request('register')}>
        {state.previous?'切换到当前安装':repair?'修复注册':'注册命令'}
      </button>}
      {state?.canUnregister&&<button type="button" className="minor" disabled={!!busy} onClick={()=>request('unregister')}>注销命令</button>}
      {welcome&&<button type="button" onClick={()=>{localStorage.setItem(dismissed,'true');hide(true)}} title="可在设置 → 常规中管理">{state?.registered?'不再提示':'暂不注册'}</button>}
    </div>
  </section>
}
