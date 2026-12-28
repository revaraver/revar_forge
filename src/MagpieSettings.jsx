import React,{useEffect,useState} from 'react'
import {RefreshCw} from 'lucide-react'
import BusyDots from './BusyDots.jsx'
import './magpie-settings.css'

const labels={missing:'未登记',disabled:'已停用',current:'已启用',conflict:'登记冲突',broken:'文件异常'}

function Plugin({name,plugin,install,busy,children}){
  const {status,version,path,managed}=plugin
  const action=install&&!managed&&status!=='conflict'&&(
    status==='missing'?'安装 Forge Agent':status==='broken'?'修复 Forge Agent':'更新为内置版'
  )
  return <article aria-label={name}>
    <header>
      <strong>{name}</strong>
      <span data-status={status}>{labels[status]}{managed&&' · 当前内置版'}</span>
      {action&&<button type="button" className="minor" disabled={!!busy} onClick={install}>{busy==='installAgent'?'正在安装…':action}</button>}
    </header>
    {children}
    {version&&<p>已安装版本　{version}</p>}
    {path&&<p>插件路径　<code>{path}</code></p>}
    {action&&(status==='current'||status==='disabled')&&<p>更新会将 Magpie 的登记路径切换到当前 Forge 随附的版本，保留原有启停设置。</p>}
    {status==='disabled'&&<p>如需使用，请在 Magpie 的插件管理中启用此插件，再刷新状态。</p>}
    {status==='broken'&&<p role="alert">{install?'登记路径失效或文件不完整。修复会改用内置版，保留原有启停设置。':'无法读取插件或文件不完整。请在 Magpie 中核对登记路径，恢复插件文件后刷新状态。'}</p>}
    {status==='conflict'&&<p role="alert">无法确认唯一有效的登记。请在 Magpie 中核对插件名称、路径和配置后刷新状态。</p>}
  </article>
}

export default function MagpieSettings({pretty}){
  const [state,set]=useState(null),[busy,wait]=useState('status'),[error,fail]=useState('')
  async function setup(action){
    wait(action);fail('')
    try{set(await window.forge.call('magpieSetup',{action}))}
    catch(e){
      if(action==='status')set(null)
      fail(pretty(e))
    }finally{wait('')}
  }
  useEffect(()=>{setup('status')},[])
  const {found,exe,config,agentDir,agent,compat}=state||{}
  const status=busy==='status'?'正在检测…':!state?'检测失败':!found?'未检测到 Magpie':exe?'已检测到 Magpie':'已检测到 Magpie 配置'
  return <section className="pf-magpie" aria-label="Magpie 外部应用">
    <article aria-label="提示词与视频兼容">
      <header><strong>提示词与视频兼容</strong><span>Forge 内置 · 无需安装插件</span></header>
      <p>使用第三方 Responses 接口时，Forge 按模型名为 GPT-6.2 及后续版本匹配提示词。</p>
      <p>使用 GPT-6.3 Astra 读取视频片段时，画面和声音都需要上游支持。</p>
      <p>如果动态路由组需要按实际选中的模型转换请求，可在转发请求的网关上选用外部插件 <code>magpie-model-compat</code>。</p>
    </article>
    <header>
      <strong>本机 Magpie</strong>
      <span role="status">{status}</span>
      <button type="button" className="minor" disabled={!!busy} onClick={()=>setup('status')}>{busy==='status'?<BusyDots size={14}/>:<RefreshCw size={14}/>}刷新状态</button>
    </header>
    {error&&<p role="alert">{error} 处理后请刷新状态。</p>}
    {state&&<>
      {exe&&<p>应用路径　<code>{exe}</code></p>}
      <p>插件配置　<code>{config}</code></p>
      {!found&&<p>如需安装 Forge Agent，请在当前 Windows 用户下安装并启动一次 Magpie，完成初始化后刷新状态。</p>}
      {found&&<>
        <Plugin name="Forge Agent" plugin={agent} busy={busy} install={()=>setup('installAgent')}>
          <p>可选。通过 <code>forge-adapter</code> 可在 Magpie 的 Agents 中为本机 Forge 选择模型。</p>
          <p>本机模型目录　<code>{agentDir}</code></p>
          {agent.status==='current'&&<>
            <h3>选择模型</h3>
            <p>启动网关，在 Magpie → Agents → <code>revar_forge</code> 核对模型目录并选择模型，再回到 Forge 模型选择器点击「刷新」。</p>
            <p>若未看到此项，请在 Magpie 重新加载插件或重启 Magpie，运行 <code>magpie plugin list</code> 查看报错。</p>
          </>}
        </Plugin>
        {compat.status!=='missing'&&<Plugin name="模型兼容插件" plugin={compat}>
          <p>可选的外部网关插件。连接远程网关时无需在本机重复安装。</p>
        </Plugin>}
      </>}
    </>}
  </section>
}
