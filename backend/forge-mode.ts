import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

// Interactive OMP owns mode persistence. Never submit the user's text on startup.
export default function forgeMode(pi: ExtensionAPI) {
  const command = process.env.FORGE_EDITOR_MODE
  const args = process.env.FORGE_EDITOR_ARGS
  delete process.env.FORGE_EDITOR_MODE
  delete process.env.FORGE_EDITOR_ARGS
  if (!command) return
  let pending = true
  pi.on('session_start', (_event,ctx) => {
    if (!pending || !ctx.hasUI || ctx.agent.kind !== 'main') return
    pending = false
    const modes = ctx.sessionModes
    const mode = command.slice(1)
    function prefill() {
      if (!ctx.ui.getEditorText()) ctx.ui.setEditorText(args ? `${command} ${args}` : command)
      else ctx.ui.notify(`已保留编辑器中的文字，请手动执行 ${command}`, 'warning')
    }
    if (!modes || args || (mode !== 'vibe' && mode !== 'plan' && mode !== 'loop')) {
      ctx.setTimeout(prefill,350)
      return
    }
    const start = Date.now()
    async function enter() {
      let result = await modes.set({mode,action:'enter'})
      if (!result.ok && result.code === 'busy' && Date.now()-start < 5000) {
        ctx.setTimeout(enter,150)
        return
      }
      if (!result.ok && result.code === 'conflict') {
        const other = (['vibe','plan','loop'] as const).find(name => name !== mode && new RegExp(`\\b${name}\\b`,'i').test(result.message))
        if (other) {
          const risk = other === 'vibe' ? '，可能停止其工作会话' : ''
          const change = `退出 ${other} 并进入 ${mode}`
          const choice = await ctx.ui.select(`当前处于 ${other} 模式。切换需要先退出${risk}。`,['保留当前模式',change])
          if (choice !== change) return
          const exited = await modes.set({mode:other,action:'exit'})
          if (!exited.ok) return ctx.ui.notify(exited.message,'warning')
          result = await modes.set({mode,action:'enter'})
        }
      }
      if (result.ok) ctx.ui.notify(`已进入 ${mode} 模式`, 'info')
      else {
        ctx.ui.notify(result.message, 'warning')
        prefill()
      }
    }
    // OMP restores saved modes and the previous transcript after session_start.
    ctx.setTimeout(enter,450)
  })
}
