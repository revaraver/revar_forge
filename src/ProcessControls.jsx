import {confirmAction} from './confirmAction.js'
import React,{useEffect,useState} from 'react'
import {Power,RefreshCw,RotateCw} from 'lucide-react'
import BusyDots from './BusyDots.jsx'
import {restoreQueueDraft} from './commandDrafts.js'

const labels={stop:'停止任务',close:'关闭进程并解锁',restart:'重启会话进程'}
const pending=new Set()
const clean=e=>String(e?.message||e).replace(/^Error invoking remote method '.*?': Error: /,'')
export async function runWorkerAction(worker,action,toast){
  const {id,sid,title,pid,busy}=worker
  if(!labels[action]||pending.has(id))return
  if(!pid||!sid)return toast('进程尚未就绪，请稍后刷新')
  const description={
    stop:'停止当前任务，保留进程和会话锁。',
    close:'关闭这个 OMP 进程并释放会话锁。保留历史和草稿，可交给 CLI 打开。',
    restart:'关闭这个 OMP 进程并用最新配置重新打开原会话。不会重新发送任务。'
  }[action]
  const warning=busy&&action!=='stop'?'当前任务将被中断，已执行的操作不会回退。\n':''
  if(!await confirmAction(labels[action],`${labels[action]}？`,`${title||'未命名对话'} · PID ${pid}\n${worker.cwd}\n\n${warning}${description}\n其他会话进程和独立终端保持运行。`))return
  pending.add(id)
  toast(`正在${labels[action]}…`)
  try{
    const result=await window.forge.call('workerControl',{id,sid,pid,action,interrupt:!!busy})
    const queue=result.queue
    let extra=''
    if(queue){
      const items=[...(queue.steering||[]),...(queue.followUp||[])]
      if(items.length){await restoreQueueDraft(sid,items);extra='，排队消息已退回草稿'}
      if(queue.truncated||queue.imagesDropped)extra+='，队列过大，部分内容未能恢复'
    }
    if(result.error)throw Error(result.error+extra)
    toast(({stop:'任务已停止',close:'会话进程已关闭，锁已释放',restart:`会话已重启 · PID ${result.pid}`})[action]+extra)
  }catch(e){toast(clean(e))}
  finally{pending.delete(id);window.dispatchEvent(new Event('forge:process-changed'))}
}

const fullLabels={restartAll:'完整重启',quitAll:'全部退出',update:'安装更新'}
const planStages={confirming:'请在系统对话框中确认',waiting:'等待空闲后自动执行，可先结束任务、关闭终端并退出原生会话',stopping:'正在关闭会话和后台',forcing:'正在中断剩余任务并关闭后台'}
function planError(e){
  const message=clean(e)
  return /未知操作|无效的桌面操作|不支持的 revar_forge 操作|unknown (method|operation|action)|no handler registered/i.test(message)?'请先从托盘重启桌面端，再使用完整重启或全部退出。后台任务会保留。':message
}
export function DesktopControls({data,toast}){
  const [waiting,setWaiting]=useState(false)
  const [confirmReload,askReload]=useState(false)
  const [plan,setPlan]=useState(null),[error,fail]=useState('')
  useEffect(()=>{
    let initial=true
    const off=window.forge.on(e=>{
      if(e.type!=='desktopPlan')return
      initial=false
      fail('')
      setPlan(e.plan)
    })
    window.forge.call('desktopPlan').then(value=>{if(initial)setPlan(value)},e=>{if(initial)fail(planError(e))})
    return ()=>{initial=false;off()}
  },[])
  const scheduled=plan?.stage==='waiting'
  const disabled=!!waiting||!!plan&&!scheduled
  const active=data&&(data.workers.some(w=>w.busy)||data.terminals>0||data.native>0)
  const status=waiting==='cancel'?'正在取消等待…':plan?`${fullLabels[plan.action]} · ${planStages[plan.stage]}。`:
    fullLabels[waiting]?`${fullLabels[waiting]} · 正在请求确认…`:error||(active?'可选择等待空闲后完整重启，或立即中断任务并关闭终端。':'空闲时可安全执行完整重启。它会先关闭后台，再自动重启后台和桌面端。历史、草稿和项目数据会保留。')
  async function request(action){
    if(disabled||(action==='cancel'&&!scheduled))return
    askReload(false)
    setWaiting(action)
    try{
      if(action==='cancel')await window.forge.call('cancelDesktopPlan')
      else await window.forge.call('requestDesktopAction',{action})
    }catch(e){toast(planError(e))}
    finally{setWaiting(false)}
  }
  async function act(action){
    if(disabled)return
    // On Windows a synchronous native confirm followed by navigation can leave
    // the new document unfocused even though the BrowserWindow is focused.
    if(action==='reload'){
      if(!confirmReload)return askReload(true)
    }else{
      const title=action==='restart'?'重启桌面端':'退出桌面端'
      if(!await confirmAction(title,`${title}？`,`保留后台任务、会话连接和终端。\n未保存的设置会丢失。`))return
    }
    askReload(false)
    setWaiting(action)
    if(action==='reload'){
      toast('正在重新加载窗口…')
      // If the old document survives a cancelled navigation, unblock its controls.
      const timer=setTimeout(()=>setWaiting(false),15000)
      try{await window.forge.call('desktopAction',{action})}
      catch(e){
        clearTimeout(timer);setWaiting(false)
        toast(/无效的桌面操作|未知操作/.test(clean(e))?'请从托盘重启桌面端以启用窗口重载，后台任务会保留':clean(e))
      }
      return
    }
    try{await window.forge.call('desktopAction',{action})}
    catch(e){toast(clean(e));setWaiting(false)}
  }
  return <>
    <div className="pf-row" onKeyDown={e=>{if(confirmReload&&e.key==='Escape'){e.stopPropagation();askReload(false)}}}>
      <div><strong>当前窗口</strong><p role="status">{confirmReload?'仅重载当前界面，未保存的设置会丢失。后台任务和终端继续运行。':`界面加载于 ${new Date(performance.timeOrigin).toLocaleString('zh-CN',{hour12:false})}，仅刷新当前窗口。`}</p></div>
      {confirmReload?<div className="pf-process-actions">
        <button className="minor" onClick={()=>askReload(false)}>取消</button>
        <button autoFocus className="minor" disabled={disabled} onClick={()=>act('reload')}>确认重载</button>
      </div>:<button className="minor" disabled={disabled} onClick={()=>act('reload')}>{waiting==='reload'?<BusyDots size={14}/>:<RefreshCw size={14}/>}{waiting==='reload'?'正在重新加载…':'重新加载窗口'}</button>}
    </div>
    <div className="pf-row"><div><strong>桌面端</strong><p>重启界面和桌面主进程。后台任务、终端和会话继续运行，后台代码保持不变。</p></div>
      <div className="pf-process-actions"><button className="minor" disabled={disabled} onClick={()=>act('restart')}><RotateCw size={14}/>重启桌面端</button>
        <button className="minor" disabled={disabled} onClick={()=>act('quit')}><Power size={14}/>退出桌面端</button></div></div>
    <div className="pf-row"><div><strong>桌面端和后台</strong><p>完整重启会先安全关闭后台，再自动重启后台和桌面端。全部退出会关闭两者并保持退出。</p><p role="status">{status}</p></div>
      <div className="pf-process-actions">
        {scheduled&&<button className="minor" disabled={disabled} onClick={()=>request('cancel')}>取消等待</button>}
        <button className="minor" disabled={disabled} onClick={()=>request('restartAll')}>完整重启</button>
        <button className="minor" disabled={disabled} onClick={()=>request('quitAll')}>全部退出</button></div></div>
  </>
}
