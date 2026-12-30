import React,{useEffect,useState} from 'react'
import BusyDots from './BusyDots.jsx'
import ModelPicker from './ModelPicker.jsx'
import './recovery-options.css'

const unsupported='当前后台不支持断流恢复。请等所有任务和终端结束后，在「运行状态」中退出并关闭空闲后台，再重新打开 revar_forge。'

export default function RecoveryOptions({session,toast,Row,Toggle,pretty}){
  const [draft,set]=useState(null),[busy,wait]=useState(true),[error,fail]=useState(''),[picking,pick]=useState(false)
  async function request(save){
    wait(true);fail('')
    try{
      const value=await window.forge.call('recoverySettings',save?{save}:{})
      if(!value){fail(unsupported);return}
      set(value)
      if(save)toast('已保存断流恢复设置')
    }catch(e){
      const message=pretty(e)
      fail(/未知操作|不支持|unknown (method|operation)|unsupported|no handler registered/i.test(message)?unsupported:message)
    }finally{wait(false)}
  }
  useEffect(()=>{request()},[])
  if(!draft)return busy?<p role="status"><BusyDots/> 正在读取断流恢复设置…</p>:<>
    <p role="alert">{error}</p><button className="minor" onClick={()=>request()}>重新读取</button>
  </>

  const change=patch=>{set({...draft,...patch});fail('')}
  const canPick=session?.id&&!session.held&&(!session.source||session.source==='omp')
  const {enabled,attempts,fallback}=draft,delaySec=Number(draft.delaySec)
  const provider=fallback?.provider.trim()||'',id=fallback?.id.trim()||''
  const invalidDelay=!Number.isInteger(delaySec)||delaySec<1||delaySec>30
  const incomplete=!!provider!==!!id
  const save=()=>request({enabled,attempts,delaySec,fallback:provider?{provider,id}:null})
  return <div className="pf-recovery">
    <h3>自动续写</h3>
    <Row name="断流后自动续写" desc="网络断流或模型服务报错（server_error）导致回复中断时，保留已生成的公开正文，在确认安全后尝试续写。每次续写都会产生额外用量。">
      <Toggle label="断流后自动续写" value={enabled} disabled={busy} change={enabled=>change({enabled})}/>
    </Row>
    <Row name="最多续写次数" desc="同一轮内的自动续写共用此上限。">
      <select aria-label="最多续写次数" disabled={busy} value={attempts} onChange={e=>change({attempts:Number(e.target.value)})}>
        {[1,2,3,4,5].map(n=><option key={n} value={n}>{n} 次</option>)}
      </select>
    </Row>
    <Row name="首次延时" desc="首次续写前等待 1 至 30 秒。之后每次等待时间翻倍，最长 30 秒。">
      <input aria-label="首次延时（秒）" type="number" min="1" max="30" step="1" disabled={busy} aria-invalid={invalidDelay} value={draft.delaySec} onChange={e=>change({delaySec:e.target.value})}/>秒
    </Row>
    <p>如果无法确认工具的执行结果，后台不会自动重放该工具调用。OMP 因输出积压退出时会尝试重连一次，涉及工具或子代理时需先核对。</p>
    <h3>模型切换</h3>
    <p>仅最后一次续写切换到备用模型。续写成功或次数用尽后，自动恢复原模型。</p>
    <Row name="备用模型（可选）" desc={canPick?'留空则始终使用原模型。':'当前没有可选择模型的会话，可手动填写或留空使用原模型。'}>
      {canPick&&<button className="minor" disabled={busy} onClick={()=>pick(true)}>选择可用模型</button>}
      {fallback&&<button className="minor" disabled={busy} onClick={()=>change({fallback:null})}>清除</button>}
    </Row>
    <div className="pf-recovery-model pf-control">
      <input aria-label="备用模型提供商" placeholder="提供商 (provider)" disabled={busy} spellCheck={false} value={fallback?.provider??''} onChange={e=>change({fallback:{provider:e.target.value,id:fallback?.id??''}})}/>
      <input aria-label="备用模型 ID" placeholder="模型 ID" disabled={busy} spellCheck={false} value={fallback?.id??''} onChange={e=>change({fallback:{provider:fallback?.provider??'',id:e.target.value}})}/>
    </div>
    {canPick&&picking&&<ModelPicker id={session.id} restoreCwd={session.file && !session.live ? session.cwd : undefined} current={fallback} onClose={()=>pick(false)} onSelect={({provider,id})=>change({fallback:{provider,id}})}/>}
    <div className="pf-recovery-save">
      {(invalidDelay||incomplete||error)&&<p role="alert">{invalidDelay?'首次延时请输入 1 至 30 的整数。':incomplete?'请同时填写提供商和模型 ID，或清除备用模型。':error}</p>}
      <button className="primary" disabled={busy||invalidDelay||incomplete} onClick={save}>{busy?'正在保存…':'保存设置'}</button>
    </div>
  </div>
}
