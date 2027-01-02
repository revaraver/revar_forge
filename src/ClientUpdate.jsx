import React,{useEffect,useState} from 'react'
import {Download,RefreshCw} from 'lucide-react'
import currentNotes from './release-notes.txt?raw'
import './client-update.css'
const {call,on}=window.forge

function UpdateNotes({current,version,downgrade}){
  const [notes,setNotes]=useState()
  useEffect(()=>{
    let active=true
    call('clientUpdate',{action:'notes'}).then(value=>{
      if(active)setNotes(value?.version===version?value:null)
    },()=>{if(active)setNotes(null)})
    return ()=>{active=false}
  },[version])
  const entries=downgrade?undefined:notes?.entries
  const grouped=entries?.length>1||(entries?.length===1&&entries[0].version!==version)
  const body=entries?entries[0]?.body??'本次说明中的改动已包含在当前版本中。':notes?.body
  const fallback=notes===undefined?'正在读取更新说明…':'此版本没有附带说明，请重新检查更新或查看 GitHub 发布页。'
  return <details className="pf-update-notes" open>
    <summary>{grouped&&`v${current} → `}v{version} 更新说明{notes?.signed?' · 签名已验证':notes?.body&&' · 历史摘要'}</summary>
    {notes?.incomplete&&<small role="status">仅获取到部分更新说明。</small>}
    <div>{grouped?entries.map(entry=><details key={entry.version} open>
      <summary>v{entry.version}</summary>
      <div>{entry.body}</div>
    </details>):body??fallback}</div>
  </details>
}

function VersionList({catalog,current,version,nightly,locked,refresh,select}){
  const {rows,message}=catalog||{}
  return <section className="pf-versions" aria-label="版本管理">
    <header>GitHub 正式版本{nightly&&' · 选择后切回 Stable'}<button className="minor" disabled={locked} onClick={refresh}>刷新列表</button></header>
    {!catalog?<span role="status">正在获取版本列表…</span>:message?
      <span role="status">{message} 可点击「刷新列表」重试。</span>:!rows.length&&<span>没有可用的正式版本。</span>}
    {rows?.length>0&&<ul>{rows.map(item=>{
      const active=item.version===current,selected=!nightly&&item.version===version
      const packages=[item.full&&'完整包',item.deltas.length>0&&'增量包'].filter(Boolean).join(' · ')
      return <li key={item.version}>
        <span>v{item.version}<small>{active?'当前版本':item.disabledReason||packages||'暂无安装包'}</small></span>
        <button className="minor" disabled={locked||active||selected||!!item.disabledReason}
          aria-label={`选择 v${item.version}`} onClick={()=>select(item.version)}>{selected?'已选择':'选择'}</button>
      </li>
    })}</ul>}
  </section>
}

const amount=bytes=>bytes<1048576?`${Math.ceil(bytes/1024)} KiB`:`${(bytes/1048576).toFixed(1)} MiB`
const installHint='普通模式下，检查和下载无需提权，仅在安装切换版本时申请管理员权限（UAC）。取消授权会保留当前版本。安装后仍以普通权限启动。管理员模式下重启后仍为管理员。'

export default function ClientUpdate({Row,toast}){
  const [state,set]=useState(null),[plan,planChanged]=useState(null)
  const [open,setOpen]=useState(false),[catalog,setCatalog]=useState(null)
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
  const {current,currentBase,channel,stage,release,version,size,received,message,warning,delta,restore,fullSize,hasFull,route,downgrade,diskVersion,root}=state
  const nightly=channel==='nightly',targetNightly=!!state.commit
  const target=version&&`${targetNightly?'Nightly':'正式版'} v${version}`
  const installing=plan?.action==='update'
  const busy=['checking','downloading','unpacking'].includes(stage)
  const loading=open&&catalog===null
  const run=(action,options)=>call('clientUpdate',{action,...options}).catch(toast)
  async function refresh(){
    setCatalog(null)
    try{setCatalog(await call('clientUpdate',{action:'versions'}))}
    catch(error){setCatalog({rows:[],message:`获取版本列表失败：${error.message||error}`})}
  }
  function toggle(){
    if(!open)refresh()
    setOpen(!open)
  }
  const install=()=>call('requestDesktopAction',{action:'update'}).catch(toast)
  const alternative=delta||restore
  const kind=restore?'业务基线还原':targetNightly?'合计':state.viaBase?'基线还原及增量':state.baseFull?'完整包及增量':'增量'
  const packages=[alternative&&`${kind} ${amount(size)}`,hasFull&&`完整包 ${amount(fullSize)}`].filter(Boolean)
  const path=delta&&route?.length&&(state.baseFull||state.viaBase?route:[currentBase&&targetNightly?state.base:current,...route])
  const subscription=nightly?'Nightly 同时接收正式版和实验版更新，自动选择较新的一版。':'Stable 只接收正式版更新。'
  const idle=!nightly&&currentBase?'检查更新可返回最新正式版，也可在版本管理中选择正式版。':release?'下载后仍需确认安装。':'下载的独立版将另存。'
  const descriptions={idle,checking:'正在检查 GitHub Release…',current:'已是最新版本',
    available:[`${downgrade?(release?'降级到':'另存'):'发现'}${targetNightly?' ':''}${target}`,...packages].join('，')+'。',
    downloading:`正在下载 ${target} ${restore?'正式基线':delta?'增量更新':'完整包'}，${Math.floor(received*100/size)}%（${amount(received)} / ${amount(size)}）`,
    unpacking:alternative?`正在重建并校验 ${target}…`:`正在校验并解压 ${target}…`,ready:`${target} 已就绪，安装会完整重启。`}
  const hint=installing?(plan.stage==='waiting'?`等待所有任务、终端和原生会话结束后安装 ${target}。`:`正在准备安装 ${target}…`):
    message&&target?`${target} · ${message}`:message||descriptions[stage]
  return <>
  <Row name="更新通道" desc={subscription+(stage==='ready'?'切换通道会清除待安装的更新。':'切换后请手动检查更新。')}>
    <select aria-label="更新通道" value={channel} disabled={busy||loading||installing} onChange={e=>run('channel',{version:e.target.value})}>
      <option value="stable">Stable 正式版</option>
      <option value="nightly">Nightly 实验版</option>
    </select>
  </Row>
  {nightly&&<div className="pf-update-info pf-nightly-warning">Nightly 是实验版，可能崩溃或出现数据不兼容，请先备份重要会话和设置。通过「检查更新」安装正式版会保留 Nightly 通道，通过「版本管理」选择正式版会切回 Stable。</div>}
  {state.localBuild&&<div className="pf-update-info pf-nightly-warning">当前安装目录包含本地开发改动。安装线上版本会覆盖这些改动，检查和下载不会覆盖。</div>}
  <Row name={`revar_forge v${current} · ${!release?'开发版':currentBase?'Nightly 实验版':'正式版'}`} desc={<span role="status">{hint}</span>}>
    <div className="pf-process-actions">
      {installing?plan.stage==='waiting'&&<button className="minor" onClick={()=>call('cancelDesktopPlan').catch(toast)}>取消等待</button>:
      stage==='ready'?<>
        <button className="minor" onClick={()=>run('discard')}>取消更新</button>
        {release&&<button className="minor" disabled={!!plan} onClick={install}>{downgrade?'降级并重启':'安装并重启'}</button>}
      </>:busy?<button className="minor" onClick={()=>run('cancel')}>取消</button>:<>
        {stage==='saved'&&<button className="minor" onClick={()=>run('reveal')}>查看文件</button>}
        {stage==='available'&&alternative&&<button className="minor" disabled={loading} onClick={()=>run('download')}><Download size={14}/>{!release?'另存独立版':restore?'准备还原正式版':targetNightly?'下载 Nightly':'下载增量更新'}</button>}
        {stage==='available'&&hasFull&&<button className="minor" disabled={loading} onClick={()=>run(alternative?'downloadFull':'download')}>{release&&alternative?'改用完整包':`下载完整包 ${amount(fullSize)}`}</button>}
        <button className="minor" disabled={loading} aria-expanded={open} onClick={toggle}>版本管理</button>
        <button className="minor" disabled={loading} onClick={()=>run('check')}><RefreshCw size={14}/>检查更新</button>
      </>}
    </div>
  </Row>
  {warning&&<div className="pf-update-info pf-nightly-warning" role="status">{warning}</div>}
  {currentBase&&currentBase!==state.base&&<div className="pf-update-info">当前 Nightly 的正式基线为 v{currentBase}。</div>}
  {targetNightly&&<div className="pf-update-info pf-nightly-meta">
    <div>正式基线 v{state.base}</div>
    <code>提交 {state.commit}</code>
    {state.baseSize&&(state.baseCached?'已缓存正式基线，同基线更新无需重复下载。':`首次下载需缓存正式基线 ${amount(state.baseSize)}，已计入合计大小。`)}
  </div>}
  {restore&&<div className="pf-update-info">使用正式版业务基线还原 v{version}。如已有可用缓存，将直接复用。</div>}
  {!release&&<div className="pf-update-info">开发版不会被覆盖。{diskVersion&&diskVersion!==current&&`磁盘版本为 v${diskVersion}，请重启以加载。`}
    {root&&<code>{root}</code>}
    {delta&&'独立版将保存到下载目录，请手动启动。它使用独立的数据目录。'}
  </div>}
  {path&&<div className="pf-update-info">{state.viaBase?'先还原正式基线，再增量更新':state.baseFull?'重建路径':'更新路径'}：{path.map(v=>`v${v}`).join(' → ')}</div>}
  {release&&<div className="pf-update-info">
    {downgrade&&'请先备份重要会话和设置。降级不会回退数据，旧版可能无法读取新版写入的数据。'}
    {installHint}
  </div>}
  {open&&<VersionList catalog={catalog} current={current} version={version} nightly={nightly} locked={loading||busy||installing||stage==='ready'}
    refresh={refresh} select={version=>run('select',{version})}/>}
  {version&&<UpdateNotes key={version} current={current} version={version} downgrade={downgrade}/>}
  <details className="pf-update-notes">
    <summary>本版更新说明 · v{current}</summary>
    <div>{state.currentNotes||currentNotes.trim()}</div>
  </details>
  </>
}
