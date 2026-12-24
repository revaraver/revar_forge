import { writeFileSync, renameSync, rmSync } from 'node:fs'

// OMP also discovers servers from unrelated tools and installed extensions. A
// whole-session --only-mcp list would accidentally hide those servers. Change
// only tools whose MCP server provenance OMP identifies explicitly.
export default function forgePlugins(pi) {
  const { blocked, watched, status } = JSON.parse(process.env.FORGE_PLUGIN_RUNTIME)
  const excluded = new Set(blocked)
  const reported = new Set(watched)
  const hidden = new Set()
  let last
  async function refresh(_event, ctx) {
    const counts = new Map(watched.map(name => [name, 0]))
    hidden.clear()
    for (const tool of pi.getAllTools()) {
      const server = tool.mcpServerName
      if (excluded.has(server)) hidden.add(tool.name)
      else if (reported.has(server)) counts.set(server, counts.get(server) + 1)
    }
    const active = pi.getActiveTools()
    const next = active.filter(name => !hidden.has(name))
    if (next.length !== active.length) await pi.setActiveTools(next)
    if (!status || ctx.agent.kind !== 'main') return
    const summary = JSON.stringify({ servers: Object.fromEntries(counts), hidden: hidden.size })
    if (summary === last) return
    const tmp = `${status}.${process.pid}.tmp`
    try {
      writeFileSync(tmp, summary, { mode: 0o600 })
      renameSync(tmp, status)
      last = summary
    } catch (error) {
      rmSync(tmp, { force: true })
      console.warn(`revar_forge 插件状态不可写 (${error.code})`)
    }
  }
  pi.on('session_start', refresh)
  pi.on('before_agent_start', refresh)
  if (excluded.size) {
    pi.on('tool_call', event => {
      // Include tools registered by a late MCP connection after session_start.
      if (hidden.has(event.toolName) || (event.toolName.startsWith('mcp__') && pi.getAllTools().some(tool =>
        tool.name === event.toolName && excluded.has(tool.mcpServerName)))) {
        return { block: true, reason: '当前范围已停用该 MCP 服务的工具' }
      }
    })
  }
}
