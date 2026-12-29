import React, { useEffect } from 'react'
import { ArrowLeft, ArrowRight, ListTodo, Network, Anvil, Search, PanelLeft, Command, Settings2 } from 'lucide-react'
import echo from '../artwork/brand/echo.svg'
import './window-bar.css'

function useCaptionTheme(theme) {
  useEffect(() => {
    const system = matchMedia('(prefers-color-scheme: dark)')
    const follow = theme !== 'dark' && theme !== 'light'
    const sync = () => {
      const dark = follow ? system.matches : theme === 'dark'
      window.forge.call('windowTheme', { dark }).catch(error => console.error('窗口主题同步失败', error))
    }
    sync()
    if (follow) {
      system.addEventListener('change', sync)
      return () => system.removeEventListener('change', sync)
    }
  }, [theme])
}

export function HistoryBar({back,forward,canBack,canForward,onSearch,onHome,onToggle}) {
  return <nav className="brand" aria-label="会话导航工具栏">
    <button className="icon" title="起始页" onClick={onHome}><Anvil/></button>
    <button className="icon" title="收起侧栏 Ctrl+B" onClick={onToggle}><PanelLeft/></button>
    <button className="icon" title="后退" disabled={!canBack} onClick={back}><ArrowLeft/></button>
    <button className="icon" title="前进" disabled={!canForward} onClick={forward}><ArrowRight/></button>
    <button className="icon" title="搜索对话 Ctrl+K" onClick={onSearch}><Search/></button>
  </nav>
}

export default function WindowBar({ session, theme, pop, openCommands, openTasks, openTopics, openSettings, activity = 0 }) {
  useCaptionTheme(theme)
  return <header className="window-bar" aria-label="revar Forge 窗口">
    <div className="window-safe">
      <div className="window-name"><img src={echo} width="22" height="22" alt="" draggable={false}/><span>revar Forge{pop && session?.title ? ' · '+session.title : ''}</span></div>
      <div className="window-actions">
        {!pop&&<button aria-label="打开命令面板 Ctrl+Shift+P" onClick={openCommands}><Command/></button>}
        {!pop && <button aria-label={activity > 0 ? `任务中心 · ${activity} 个运行中` : '任务中心'} onClick={openTasks}>
          <ListTodo/>{activity > 0 && <span className="window-count">{activity}</span>}
        </button>}
        {!pop && <button aria-label="话题组" onClick={openTopics}><Network/></button>}
        {openSettings && <button aria-label="工作台设置" onClick={openSettings}><Settings2/></button>}
      </div>
    </div>
  </header>
}
