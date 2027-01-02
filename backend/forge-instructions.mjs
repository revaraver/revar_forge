import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { skillRuntimeGuide } from './skill-inventory.cjs'
import { environmentGuide } from './agent-environment.cjs'

// FOMP replaces APPEND_SYSTEM.md when Forge supplies scope instructions. Keep
// private rules off the command line and ahead of the narrower scope.
function instructions() {
  const flag = process.argv.lastIndexOf('--append-system-prompt')
  const scope = flag >= 0 && process.argv[flag + 1]?.startsWith('revar_forge 指令\n') ? process.argv[flag + 1] : ''
  const dir = process.env.PI_CODING_AGENT_DIR
  const file = dir && join(dir, 'APPEND_SYSTEM.md')
  const personal = file && existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
  const guide = [skillRuntimeGuide(),
    '派单和验收时保留用户指定的依据、限制和验收标准。任务依赖指定资料或样本时，先确认对象正确并实际查阅或试听。可自行换方法查找。仍无法核实时，在制作或提交前说明缺什么，只暂停依赖它的部分，其他工作继续。未经允许不拿相似对象或猜测替代。用户已允许替代或自由发挥时直接按授权推进，说明实际采用的依据，无需重复确认。',
    environmentGuide(process.env)].filter(Boolean).join('\n')
  return (base, policy) => {
    const blocks = base.slice()
    // The native task template can omit both append sources. Use only the
    // worker's own scope, never copy its parent's tools or delegation policy.
    const index = scope ? blocks.findIndex(text => text.includes(scope)) : -1
    if (personal && !blocks.some(text => text.includes(personal))) {
      if (index >= 0) blocks[index] = blocks[index].replace(scope, () => `${personal}\n\n${scope}`)
      else blocks.push(personal)
    }
    if (scope && index < 0) blocks.push(scope)
    if (policy) blocks.push(policy)
    blocks.push(guide)
    return blocks
  }
}

// before_agent_start only prepares user-authored input. The model-call hook
// also runs on agent wakes and continues. FOMP samples the agent's live prompt
// and tools AFTER this hook, overwriting any edits to the loop context itself.
export function registerInstructions(pi, prepare) {
  const compose = instructions()
  let detach
  function stop() {
    detach?.()
    detach = undefined
  }
  function bind(_, ctx) {
    stop()
    const session = pi.pi?.AgentRegistry.global().get(ctx.agent.id)?.session
    if (!session || session.sessionManager !== ctx.sessionManager) return
    const agent = session.agent
    let run, model, policy, base, applied
    const remove = agent.addBeforeModelCallHook(async (signal, context) => {
      // A loop shares one context across tool steps. Do not ask the daemon
      // for the same policy on every token-producing step.
      if (run?.deref() !== context || model !== ctx.model) {
        policy = await prepare(ctx)
        signal?.throwIfAborted()
        run = new WeakRef(context)
        model = ctx.model
      } else if (agent.state.systemPrompt === applied) return
      if (agent.state.systemPrompt !== applied) base = agent.state.systemPrompt
      applied = compose(base, policy)
      agent.setSystemPrompt(applied)
    })
    detach = () => {
      remove()
      if (applied && agent.state.systemPrompt === applied) agent.setSystemPrompt(base)
    }
  }
  pi.on('session_start', bind)
  pi.on('session_switch', bind)
  pi.on('session_shutdown', stop)
}
