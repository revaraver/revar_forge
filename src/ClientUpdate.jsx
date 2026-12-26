import React,{useEffect,useState} from 'react'
import {Download,RefreshCw} from 'lucide-react'
import currentNotes from './release-notes.txt?raw'
import './client-update.css'
const {call,on}=window.forge

function UpdateNotes({version}){
  const [notes,setNotes]=useState()
  useEffect(()=>{
    let active=true
    call('clientUpdate',{action:'notes'}).then(value=>{
      if(active)setNotes(value?.version===version?value:null)
    },()=>{if(active)setNotes(null)})
    return ()=>{active=false}
  },[version])
  return <details className="pf-update-notes" open>
    <summary>v{version} 更新说明 · GitHub</summary>
    <div>{notes?.body??(notes===undefined?'正在获取更新说明…':'暂时无法获取更新说明，仍可下载更新。')}</div>
    {notes?.truncated&&<small>仅显示前 4000 个字符，完整说明见 GitHub 发布页。</small>}
  </details>
}

export default function ClientUpdate({Row,toast}){
  const [state,set]=useState(null),[plan,planChanged]=useState(null)
  useEffect(()=>{
    let initial=true,initialPlan=true
    const off=on(event=>{
      if(event.type==='clientUpdate'){initial=false;set(event.state)}
      if(event.type==='desktopPlan'){initialPlan=false;planChanged(event.plan)}
    })
    call('clientUpdate',{action:'status'}).then(value=>{if(initial)set(value)}).catch(toast)
    call('desktopPlan').then(value=>{if(initialPlan)planChanged(value)}).catch(toast)
    return ()=>{initial=initialPlan=false;off()}
  },[])
  if(!state)return null
  const {current,stage,release,version,size,received,message,delta,fullSize}=state
  const amount=bytes=>bytes<1048576?`${Math.ceil(bytes/1024)} KiB`:`${(bytes/1048576).toFixed(1)} MiB`
  const installing=plan?.action==='update'
  const run=action=>call('clientUpdate',{action}).catch(toast)
  const descriptions={idle:'按需检查 GitHub 上的正式版本。',checking:'正在检查 GitHub Release…',current:'已是最新版本',
    available:`发现 v${version}，${delta?`增量 ${amount(size)}，完整包 ${amount(fullSize)}`:`完整包 ${amount(size)}`}。`,downloading:`正在下载${delta?'增量更新':'完整包'} v${version}，${Math.floor(received*100/size)}%`,
    unpacking:delta?'正在重建并校验新版程序…':'正在校验并解压更新…',ready:`v${version} 已就绪，安装会完整重启。`}
  const hint=installing?(plan.stage==='waiting'?'等待所有任务、终端和原生会话结束后安装。':'正在准备安装…'):
    [message||descriptions[stage],!release&&stage!=='saved'&&'仅下载便携包，保留本地开发改动。'].filter(Boolean).join(' ')
  return <>
  <Row name={`revar_forge v${current} · ${release?'正式版':'开发版'}`} desc={<span role="status">{hint}</span>}>
    <div className="pf-process-actions">
      {installing?plan.stage==='waiting'&&<button className="minor" onClick={()=>call('cancelDesktopPlan').catch(toast)}>取消等待</button>:
      stage==='ready'?<>
        <button className="minor" onClick={()=>run('discard')}>取消更新</button>
        <button className="minor" disabled={!!plan} onClick={()=>call('requestDesktopAction',{action:'update'}).catch(toast)}>安装并重启</button>
      </>:['checking','downloading'].includes(stage)?<button className="minor" onClick={()=>run('cancel')}>取消</button>:
      stage==='unpacking'?<RefreshCw className="spin" size={14}/>:<>
        {stage==='saved'&&<button className="minor" onClick={()=>run('reveal')}>查看文件</button>}
        {stage==='available'&&<button className="minor" onClick={()=>run('download')}><Download size={14}/>{delta?'下载增量更新':`下载完整包 ${amount(size)}`}</button>}
        {stage==='available'&&delta&&<button className="minor" onClick={()=>run('downloadFull')}>改用完整包</button>}
        <button className="minor" onClick={()=>run('check')}><RefreshCw size={14}/>检查更新</button>
      </>}
    </div>
  </Row>
  {version&&<UpdateNotes key={version} version={version}/>}
  <details className="pf-update-notes">
    <summary>本版更新说明 · v{current}</summary>
    <div>{currentNotes.trim()}</div>
  </details>
  </>
}
