import React,{useEffect,useState} from 'react'
import {RefreshCw,SquareTerminal} from 'lucide-react'
import BusyDots from './BusyDots.jsx'
import './command-registration.css'

const labels={managed:'已注册',external:'已注册 · 已有脚本',missing:'未注册',conflict:'同名冲突',repair:'需要修复',migrate:'其他安装'}
const dismissed='forge.commandWelcomeDismissed'
const changed='forge-command-registration'
export default function CommandRegistration({toast,welcome=false}){
  const [hidden,hide]=useState(()=>welcome&&localStorage.getItem(dismissed)==='true')
  const [state,set]=useState(null),[busy,wait]=useState('status'),[error,fail]=useState('')
  const [confirm,ask]=useState('')
  async function request(action){
    ask('');wait(action);fail('')
    try{
      const next=await window.forge.call('commandRegistration',{action})
      set(next)
      if(next.changed){
        window.dispatchEvent(new CustomEvent(changed,{detail:next}))
        toast(next.warning||({register:'已注册命令，请打开新终端使用。',force:'已将 rf 和 fomp 注册到当前包，请重新打开终端。',unregister:'已注销 Forge 注册的命令，新终端生效。'})[action])
      }
    }catch(e){fail(String(e.message||e).replace(/^Error invoking remote method '.*?': Error: /,''))}
    finally{wait('')}
  }
  useEffect(()=>{
    if(hidden)return
    const update=event=>{set(event.detail);ask('');fail('')}
    window.addEventListener(changed,update)
    request('status')
    return ()=>window.removeEventListener(changed,update)
  },[hidden])
  if(hidden)return null
  const conflict=state?.commands.some(c=>c.status==='conflict')
  const external=state?.commands.some(c=>c.status==='external')
  const repair=state?.commands.some(c=>c.status==='repair')
  const others=state?.others.length>0
  const summary=busy?({status:'正在检查…',register:'正在注册…',force:'正在重新注册…',unregister:'正在注销…'})[busy]:
    !state?'检查失败':conflict?'同名冲突':state.registered?'已注册':state.previous?'其他安装':repair?'需要修复':external?'部分已注册':'未注册'
  return <section className="command-registration" aria-label="命令行快捷命令">
    <div className="command-heading">
      <SquareTerminal size={16}/><strong>命令行 · <code>rf</code> / <code>fomp</code></strong>
      <span role="status" data-ready={state?.registered}>{summary}</span>
      <button type="button" className="icon" aria-label="刷新命令状态" title="刷新命令状态" disabled={!!busy} onClick={()=>request('status')}>{busy==='status'?<BusyDots/>:<RefreshCw/>}</button>
    </div>
    <p>在终端或 Win+R 中启动当前包的 FOMP。注册时按需调整用户 PATH，请完全退出终端后重新打开。</p>
    {state?.blocked?<p role="alert">{state.blocked}</p>:conflict&&<p role="alert">已有同名命令。可强制重新注册，让当前包优先。</p>}
    {state?.previous&&<p>切换后，命令将改用当前程序包。原位置为 <code>{state.previous}</code></p>}
    {state&&(!welcome||state.previous||conflict||confirm)&&<p>当前包入口　<code>{state.target}</code></p>}
    {external&&<p>普通注册和注销都会保留已有脚本。</p>}
    {state&&(!welcome||conflict||external||repair)&&<ul>{state.commands.map(({name,status,file})=>
      <li key={name} data-conflict={status==='conflict'}><span>{name} · {labels[status]}</span><code>{file}</code></li>)}</ul>}
    {state?.backup&&<p className="command-backup">原脚本备份　<code>{state.backup}</code><br/>注销不会自动恢复旧版。如需恢复，请在注销后将备份中的脚本移回上一级目录。</p>}
    {others&&!state.blocked&&<p>以下同名文件会保留。终端若自行修改 PATH，仍可能优先使用它们。<br/>{state.others.map(file=><code className="command-path" key={file}>{file}</code>)}</p>}
    {confirm==='force'&&<div className="command-confirm">
      <p>将两个命令指向当前包，按需将 <code>{state.bin}</code> 移到用户 PATH 首位。不会修改系统 PATH。</p>
      {state.legacy.map(({file,target})=><p key={file}>将同目录备份并原位更新　<code>{file}</code><br/>原指向　<code>{target}</code></p>)}
    </div>}
    {confirm==='unregister'&&<p role="alert">注销后，其他同名命令可能重新生效。确定要注销吗？</p>}
    {error&&<p role="alert">{error}</p>}
    {state?.warning&&<p role="alert">{state.warning}</p>}
    {confirm?<div className="command-actions">
      <button type="button" className="minor" onClick={()=>request(confirm)}>{confirm==='force'?'确认重新注册':'仍要注销'}</button>
      <button type="button" onClick={()=>ask('')}>取消</button>
    </div>:<div className="command-actions">
      {state?.canRegister&&<button type="button" className="minor" disabled={!!busy} onClick={()=>request('register')}>
        {state.previous?'切换到当前安装':repair?'修复注册':'注册命令'}
      </button>}
      {state?.canForce&&(!welcome||conflict||external||repair||state.previous)&&<button type="button" className="minor" disabled={!!busy} onClick={()=>ask('force')}>强制重新注册</button>}
      {state?.canUnregister&&<button type="button" className="minor" disabled={!!busy} onClick={()=>others||state.legacy.length?ask('unregister'):request('unregister')}>注销命令</button>}
      {welcome&&<button type="button" onClick={()=>{localStorage.setItem(dismissed,'true');hide(true)}} title="可在设置 → 常规中管理">{state?.registered?'不再提示':'暂不注册'}</button>}
    </div>}
  </section>
}
