import net from 'node:net'
import { createHash } from 'node:crypto'
import { registerSkillChecks, skillRuntimeGuide, skillStatus } from './skill-inventory.cjs'

function sourceGuide() {
  const root = process.env.FORGE_SOURCE_ROOT
  if (!root) return ''
  return `仅开发 revar_forge 自身时适用。源码根目录为 ${root}，与对话工作目录无关。仅在此源码树改动并运行 npm run build 同步独立版。默认排除 .worktrees、备份、.forge-runtime-* 和 dist-v2，勿直接修改发布副本或重启正式进程。`
}

// This factory also runs in nested OMP agents. The daemon owns all policy and
// snapshot state, including the mapping from a child to its current parent.
export default function (pi) {
  const guides = [sourceGuide(), skillRuntimeGuide()].filter(Boolean)
  const guide = guides.join('\n\n')
  const hasGuide = blocks => (Array.isArray(blocks) ? blocks : [blocks]).some(text => text?.includes(guide))
  pi.on('before_agent_start', ({systemPrompt}) => {
    if (!hasGuide(systemPrompt)) return { systemPrompt:[...[systemPrompt].flat(),guide] }
  })
  // Agent-attributed contact wakes skip before_agent_start. Annotate only the
  // provider's copy, leaving the displayed message, attribution and journal intact.
  pi.on('context', ({messages}, ctx) => {
    if (hasGuide(ctx.getSystemPrompt())) return
    const index = messages.findLastIndex(m => m.customType === 'forge-contact' && m.attribution === 'agent')
    if (index < 0 || typeof messages[index].content !== 'string') return
    const next = messages.slice()
    next[index] = { ...next[index], content:`<system-reminder>${guide}</system-reminder>\n${next[index].content}` }
    return { messages:next }
  })
  registerSkillChecks(pi)
  const z = pi.zod
  pi.registerTool({
    name: 'forge_skill_status',
    label: 'Forge 技能状态',
    description: '核实当前会话实时技能。省略 name 列出公开技能，按准确名称查询是否加载、是否在系统提示词清单中以及来源。文件搜索未命中时先核实，不能据此断言未安装。',
    parameters: z.object({ name: z.string().optional() }),
    async execute(_toolCallId, input, _signal, _onUpdate, ctx) {
      const result = skillStatus(ctx, input?.name)
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], details: result }
    }
  })
  const pipe = process.env.FORGE_CHANGES_PIPE
  if (!pipe) return
  const worker = process.env.FORGE_CHANGE_WORKER
  const modeArg = process.argv.lastIndexOf('--approval-mode')
  const mode = process.env.FORGE_APPROVAL_MODE || (modeArg >= 0 ? process.argv[modeArg + 1] : undefined)
  function request(ctx, payload) {
    const message = JSON.stringify({ ...payload, worker, sid: ctx.sessionManager.getSessionId(), cwd: ctx.cwd, child: ctx.agent.kind !== 'main' })
    const { promise, resolve, reject } = Promise.withResolvers<{ confirm?: string }>()
    const channel = net.connect(pipe)
    let response = ''
    channel.setTimeout(12000, () => channel.destroy(Error('等待 revar_forge 文件保护超时')))
    channel.setEncoding('utf8')
    channel.once('connect', () => channel.write(message + '\n'))
    channel.on('data', part => { response += part })
    channel.once('error', reject)
    channel.once('end', () => {
      try {
        const reply = JSON.parse(response)
        if (reply.error) reject(Error(reply.error))
        else resolve(reply)
      } catch (error) { reject(error) }
    })
    return promise
  }
  pi.on('session_start', async (_event, ctx) => {
    if (ctx.agent.kind === 'main') await request(ctx, { phase: 'ready' })
  })
  const mutations = ['write', 'edit', 'apply_patch', 'fuse_deliver']
  pi.on('tool_call', async (event, ctx) => {
    const { toolName: tool, toolCallId: key, input } = event
    if (tool === 'forge_chat' && ['status','wait'].includes(input?.action)) return
    if (tool === 'forge_skill_status') return
    if (['read', 'grep', 'glob', 'find', 'web_search', 'ask', 'wait', 'todo', 'task', 'search', 'fetch', 'forge_workspace', 'fuse_dispatch', 'fuse_control', 'fuse_workers', 'fuse_cancel_worker'].includes(tool)) return
    if (process.env.FORGE_FUSE_CAPTAIN === '1' && ctx.agent.kind === 'main' && tool === 'write' && /^agent:\/\/[A-Z][A-Za-z0-9]*(?:-\d+)?$/.test(input?.path)) return
    const call: Record<string, unknown> = { phase: 'before', key, tool }
    if (mutations.includes(tool)) {
      // Only patch variants need the raw input to find every destination.
      call.args = { path: input?.path, input: typeof input === 'string' ? input : input?.input,
        edits: input?.edits?.map(({ op, rename }) => ({ op, rename })) }
      if ((tool === 'write' || tool === 'fuse_deliver') && typeof input?.content === 'string') call.expected = createHash('sha256').update(input.content).digest('hex')
    }
    try {
      const decision = await request(ctx, call)
      if (decision.confirm && mode !== 'yolo') {
        if (!ctx.hasUI || !await ctx.ui.confirm('revar_forge 文件保护', decision.confirm)) {
          await request(ctx, { phase: 'cancel', key })
          return { block: true, reason: '文件操作未获确认' }
        }
        await request(ctx, { phase: 'recheck', key })
      }
    } catch (error) {
      return { block: true, reason: `无法核对 revar_forge 文件保护规则，已暂停本次工具调用。${error.message}` }
    }
  })
  pi.on('tool_result', async (event, ctx) => {
    if (!mutations.includes(event.toolName)) return
    await request(ctx, { phase: 'after', key: event.toolCallId, failed: !!event.isError })
  })
}
