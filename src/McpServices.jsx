import React,{useEffect,useState,useRef} from 'react'
import {Copy,RefreshCw,ExternalLink} from 'lucide-react'
import BusyDots from './BusyDots.jsx'
import {confirmAction} from './confirmAction.js'

const {call}=window.forge
const stateText={ready:'网页在线',offline:'网页未启动',unknown:'未确认服务身份'}
const labels={start:'启动',stop:'停止',restart:'重启'}
const errorText=e=>String(e.message||e).replace(/^Error invoking remote method '.*?': Error: /,'')

export default function McpServices({session,openTab,toast,choose}){
  const local=session?.source==='omp'
  const id=local?session.sid||session.id:undefined,cwd=local?session.cwd:undefined
  const [data,setData]=useState(null),[error,fail]=useState(''),[pending,setPending]=useState('')
  const [version,refresh]=useState(0),[loading,setLoading]=useState(false)
  const acting=useRef(false)
  useEffect(()=>{
    let stale=false,timer
    async function read(){
      try{
        const result=await call('mcpOverview',{id,cwd})
        if(!stale){setData(result);fail('')}
      }catch(e){
        if(!stale){setData(null);fail(/未知操作|不支持.*mcpOverview/.test(e.message)?'当前后台尚未加载服务管理功能。请在任务空闲后完整重启 Forge。':errorText(e))}
        return
      }finally{if(!stale)setLoading(false)}
      if(!stale)timer=setTimeout(read,6000)
    }
    setLoading(true);read()
    return ()=>{stale=true;clearTimeout(timer)}
  },[id,cwd,version])
  async function control(row,site,action){
    if(acting.current)return
    acting.current=true
    try{
      if(action!=='start'&&!await confirmAction(labels[action]+'服务',`确定${labels[action]} ${row.title} 网页服务？`,'所有连接该服务的会话和浏览器都会受到影响。'))return
      setPending(row.plugin)
      await call('mcpService',{id,cwd,action,plugin:row.plugin,owner:site.owner})
      toast(`${row.title} 网页服务已${labels[action]}`)
    }catch(e){toast(errorText(e))}
    finally{acting.current=false;setPending('');refresh(v=>v+1)}
  }
  const rows=data?[...data.rows]:[]
  const names=new Set(rows.map(row=>row.name))
  for(const s of data?.sessions||[])for(const server of s.servers||[]){
    if(!names.has(server.name)){
      names.add(server.name);rows.push({name:server.name,title:server.name,type:'会话上报'})
    }
  }
  const unavailable=data?.sessions.filter(s=>!s.servers).length
  return <section className="pf-services">
    <div className="pf-row"><div><strong>{local?session.title||'当前会话':'全局配置'}</strong>
      <p>开关在「配置与插件」中管理。这里只启动网页，不开启 AI，也不会启动对话。</p>
      {data&&<p>插件工作目录 · {data.work||'未设置'}</p>}</div>
      <div className="pf-control"><button className="minor" onClick={()=>choose('plugins')}>配置插件</button>
        <button className="icon" title="刷新服务状态" disabled={loading} onClick={()=>refresh(v=>v+1)}>{loading?<BusyDots/>:<RefreshCw/>}</button></div></div>
    {error&&<p role="alert">{error}</p>}
    {loading&&!data&&<p role="status">正在读取本地服务…</p>}
    {data&&<><p>按 MCP 服务名汇总已连接会话的工具，每 6 秒更新。工具已加载不代表正在调用。</p>
      {!!unavailable&&<p>{unavailable} 个会话暂未上报工具状态。</p>}
      {['网页服务','其他 MCP'].map((section,index)=>{
        const list=rows.filter(row=>Boolean(data.sites[row.plugin])===(index===0))
        if(!list.length)return null
        return <React.Fragment key={section}><h3>{section} · {list.length}</h3>
          {list.map((row,i)=>{
            const site=data.sites[row.plugin]
            const users=data.sessions.flatMap(s=>{
              const server=s.servers?.find(x=>x.name===row.name)
              return server?[{...s,tools:server.tools}]:[]
            })
            const busy=pending===row.plugin||site?.starting
            const command=action=><button className="minor" disabled={!!pending||busy} onClick={()=>control(row,site,action)}>{labels[action]}</button>
            const pathAction=action=>call('path',{path:site.url,action}).then(()=>{if(action==='copy')toast('网页地址已复制')}).catch(toast)
            return <article key={`${row.plugin}/${row.name}/${i}`}>
              <header><strong>{row.title}</strong>{site&&<span data-ready={site.state==='ready'}>{busy?'正在处理…':stateText[site.state]}{site.owner?' · Forge 托管':site.state==='ready'?' · 非本页托管':''}</span>}</header>
              <p>{row.name} · {row.type} · {row.enabled===undefined?'当前范围未登记':row.enabled?'配置已开启':'配置已关闭'}{row.reason&&` · ${row.reason}`}</p>
              {site&&<><div className="pf-service-actions"><code>{site.url}</code>
                <button className="icon" title="复制网页地址" onClick={()=>pathAction('copy')}><Copy/></button>
                {site.state==='ready'&&<>{session&&<button className="minor" onClick={()=>openTab({kind:'plugin',title:row.title,url:site.url})}>在 Forge 打开</button>}
                  <button className="minor" onClick={()=>pathAction('open')}>浏览器打开 <ExternalLink/></button></>}
                {site.canStart&&command('start')}{site.owner&&<>{!site.mismatch&&command('restart')}{command('stop')}</>}
              </div>
              {site.mismatch&&<p role="alert">此实例使用其他目录，请核对后再操作。工作目录为 {site.work}</p>}
              {site.missing&&<p>内置网页入口尚未安装。</p>}
              {!site.external&&!data.work&&<p>请先在「插件目录」设置工作目录。</p>}
              {site.external&&<p>由外部程序管理，Forge 仅查看状态和打开网页。</p>}</>}
              <details><summary>{users.length} 个会话已登记 · {users.reduce((n,u)=>n+u.tools.length,0)} 个可用工具{site?' · 服务日志':''}</summary>
                {users.map(u=><p key={u.id} title={u.id}>{u.title}{u.id===id?'（当前）':''} · {u.tools.join('、')||'无活动工具'}</p>)}
                {!users.length&&<p>暂无已连接会话上报此服务。</p>}
                {site&&(!site.logs.length?<p>本次后台未记录启停操作。</p>:site.logs.map((l,j)=><p key={j}>{new Date(l.at).toLocaleTimeString()} · {l.message}</p>))}
              </details>
            </article>
          })}
        </React.Fragment>
      })}
      {!rows.length&&<p>当前范围没有登记 MCP 服务。</p>}
    </>}
  </section>
}
