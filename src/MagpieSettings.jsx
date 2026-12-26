import React,{useEffect,useState} from 'react'
import {RefreshCw} from 'lucide-react'
import './magpie-settings.css'

const labels={missing:'未安装',legacy:'旧版接入',outdated:'可更新',disabled:'已停用',current:'已启用',conflict:'登记冲突'}
const actions={missing:'安装',legacy:'迁移',outdated:'更新',disabled:'启用'}

function Plugin({name,plugin,action,busy,run,children}){
  const {status,version,bundledVersion,path}=plugin
  const agent=action==='installAgent'
  const verb=agent&&status==='missing'?'接入':status==='disabled'&&version&&version!==bundledVersion?'更新并启用':actions[status]
  return <article aria-label={name}>
    <header>
      <strong>{name}</strong>
      <span data-status={status}>{labels[status]}</span>
      {verb&&<button type="button" className={agent?'primary':'minor'} disabled={!!busy} onClick={()=>run(action)}>{busy===action?'处理中…':verb+(agent?' Forge Agent':'兼容插件')}</button>}
    </header>
    {children}
    <p>{status!=='missing'&&`现有版本 ${version||'未知'} · `}内置版本 {bundledVersion}</p>
    {path&&<p>插件路径　<code>{path}</code></p>}
    {status==='legacy'&&<p>迁移前请记下原来的模型，完成后在 Magpie 重新确认选择。</p>}
    {status==='conflict'&&<p role="alert">请在 Magpie 的插件管理页核对路径，备份后移除重复或错误的登记，再刷新状态。</p>}
  </article>
}

export default function MagpieSettings({pretty}){
  const [state,set]=useState(null),[busy,wait]=useState('status'),[error,fail]=useState('')
  async function run(action){
    wait(action);fail('')
    try{set(await window.forge.call('magpieSetup',{action}))}
    catch(e){set(null);fail(pretty(e))}
    finally{wait('')}
  }
  useEffect(()=>{run('status')},[])
  const {found,exe,config,agentDir,agent,compat,message,backup,changed}=state||{}
  const status=busy==='status'?'正在检测…':error?'操作失败':!found?'未检测到 Magpie':exe?'已检测到 Magpie':'已检测到 Magpie 配置'
  const both=found&&agent.status===compat.status&&actions[agent.status]
  return <section className="pf-magpie" aria-label="Magpie 外部应用">
    <header>
      <strong>本机应用</strong>
      <span role="status">{status}</span>
      <button type="button" className="minor" disabled={!!busy} onClick={()=>run('status')}><RefreshCw size={14} className={busy==='status'?'spin':''}/>刷新状态</button>
    </header>
    {error&&<p role="alert">{error} 处理后请刷新状态。</p>}
    {state&&<>
      {exe&&<p>应用路径　<code>{exe}</code></p>}
      <p>插件配置　<code>{config}</code></p>
      {!found&&<p>如需本机接入，请在当前 Windows 用户下安装并启动一次 Magpie，完成初始化后刷新状态。使用朋友的远程网关时，无需在本机重复安装兼容插件。</p>}
      {message&&<p role="status">{message}</p>}
      {backup&&<p>配置备份　<code>{backup}</code></p>}
      {found&&<>
        <Plugin name="Forge Agent" plugin={agent} action="installAgent" busy={busy} run={run}>
          <p>接入 <code>forge-adapter</code> 后，可以在 Magpie 的 Agents 中为本机 Forge 选择模型。接入时不会代选模型。</p>
          <p>目标目录　<code>{agentDir}</code></p>
        </Plugin>
        <Plugin name="模型兼容插件" plugin={compat} action="installCompat" busy={busy} run={run}>
          <p>可选 · 只有向上游转发请求的 Magpie 网关才需要 <code>magpie-model-compat</code>。连接远程网关的朋友无需重复安装。</p>
        </Plugin>
        {actions[agent.status]&&actions[compat.status]&&<button type="button" className="minor" disabled={!!busy} onClick={()=>run('installBoth')}>
          {busy==='installBoth'?'正在处理两个插件…':`同时${both||'安装或更新并启用'}两个插件`}
        </button>}
        <h3>{changed?'配置已保存，请重载插件':'重载与选模型'}</h3>
        <p>在 Magpie 重新加载插件或重启 Magpie，等待 Bun 运行时就绪。若加载失败，运行 <code>magpie plugin list</code> 查看报错。</p>
        <p>启用 Forge Agent 后，启动网关，在 Magpie → Agents → <code>revar_forge</code> 核对目标目录并选择模型，再回到 Forge 模型选择器点击「刷新」。</p>
      </>}
    </>}
  </section>
}
