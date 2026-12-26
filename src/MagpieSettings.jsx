import React,{useEffect,useState} from 'react'
import {RefreshCw} from 'lucide-react'
import './magpie-settings.css'

const labels={missing:'未登记',disabled:'已停用',current:'已启用',conflict:'登记冲突',broken:'文件异常'}

function Plugin({name,plugin,children}){
  const {status,version,path}=plugin
  return <article aria-label={name}>
    <header>
      <strong>{name}</strong>
      <span data-status={status}>{labels[status]}</span>
    </header>
    {children}
    {version&&<p>已安装版本　{version}</p>}
    {path&&<p>插件路径　<code>{path}</code></p>}
    {status==='missing'&&<p>如需使用，请自行获取插件，在 Magpie 的插件管理中添加后刷新状态。</p>}
    {status==='disabled'&&<p>如需使用，请在 Magpie 的插件管理中启用此插件。</p>}
    {status==='broken'&&<p role="alert">无法读取插件或文件不完整。请在 Magpie 中核对登记路径，恢复插件文件后刷新状态。</p>}
    {status==='conflict'&&<p role="alert">无法确认唯一有效的登记。请在 Magpie 中核对插件名称、路径和配置后刷新状态。</p>}
  </article>
}

export default function MagpieSettings({pretty}){
  const [state,set]=useState(null),[busy,wait]=useState(true),[error,fail]=useState('')
  async function refresh(){
    wait(true);fail('')
    try{set(await window.forge.call('magpieSetup',{action:'status'}))}
    catch(e){set(null);fail(pretty(e))}
    finally{wait(false)}
  }
  useEffect(()=>{refresh()},[])
  const {found,exe,config,agentDir,agent,compat}=state||{}
  const status=busy?'正在检测…':error?'检测失败':!found?'未检测到 Magpie':exe?'已检测到 Magpie':'已检测到 Magpie 配置'
  return <section className="pf-magpie" aria-label="Magpie 外部应用">
    <header>
      <strong>本机应用</strong>
      <span role="status">{status}</span>
      <button type="button" className="minor" disabled={busy} onClick={refresh}><RefreshCw size={14} className={busy?'spin':''}/>刷新状态</button>
    </header>
    <p>Forge 不随附 Magpie 插件。这里只读取本机登记状态，已安装的插件可继续使用。请在 Magpie 中管理插件并查看实际加载结果。</p>
    {error&&<p role="alert">{error} 处理后请刷新状态。</p>}
    {state&&<>
      {exe&&<p>应用路径　<code>{exe}</code></p>}
      <p>插件配置　<code>{config}</code></p>
      {!found&&<p>如需本机接入，请在当前 Windows 用户下安装并启动一次 Magpie，完成初始化后刷新状态。使用远程网关时无需在本机安装兼容插件。</p>}
      {found&&<>
        <Plugin name="Forge Agent" plugin={agent}>
          <p>通过 <code>forge-adapter</code> 可在 Magpie 的 Agents 中为本机 Forge 选择模型。</p>
          <p>本机模型目录　<code>{agentDir}</code></p>
        </Plugin>
        <Plugin name="模型兼容插件" plugin={compat}>
          <p>可选 · 只有向上游转发请求的 Magpie 网关才需要 <code>magpie-model-compat</code>。连接远程网关时无需重复安装。</p>
        </Plugin>
        {agent.status==='current'&&<>
          <h3>选择模型</h3>
          <p>启动网关，在 Magpie → Agents → <code>revar_forge</code> 核对模型目录并选择模型，再回到 Forge 模型选择器点击「刷新」。</p>
          <p>若插件未加载，请在 Magpie 重新加载插件或重启 Magpie，运行 <code>magpie plugin list</code> 查看报错。</p>
        </>}
      </>}
    </>}
  </section>
}
