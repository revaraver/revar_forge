import { effortLabels } from './agentStatus.mjs'

// Descriptions localize the installed OMP registry. They never grant permission
// to send a slash command. Only the worker's current catalog can do that.
const descriptions = {
  vibe: '切换 Vibe 模式，指挥多个常驻工作会话', plan: '切换计划模式，先制定方案再执行',
  precise: '切换精确模式，发现遗漏时自动继续', loop: '切换循环模式，反复执行任务',
  'guided-goal': '通过问答明确需求并设定目标', 'plan-review': '重新打开最近的计划评审',
  goal: '查看、设置或暂停会话目标', queue: '排到本轮任务结束后发送', btw: '单独提问或查看侧问记录，不打断当前任务',
  compact: '压缩上下文，可选择策略或指定保留重点', shake: '精简工具结果、图片或思考内容', handoff: '生成交接摘要或导出续接说明',
  context: '查看上下文占用和组成', model: '为当前会话切换模型', switch: '仅在此会话中切换模型',
  modelpreset: '保存和切换模型预设', effort: '查看或调整推理强度', sampling: '查看或设置采样参数',
  fast: '切换快速模式，使用优先服务', ultrafast: '切换极速模式', slow: '切换慢速模式，使用低优先级服务',
  'extended-context': '开关扩展上下文窗口', skillful: '开关系统提示中的技能列表', computer: '切换电脑操作工具',
  advisor: '让第二个模型审阅每轮结果并给出建议', prewalk: '设置、重启或取消模型交接', ratchet: '构建评估并自动迭代优化',
  settings: '打开 OMP 设置', sz: '打开 OMP 中文设置，可附加搜索词', new: '在当前项目中新建会话', clear: '开始空白会话，保留原有记录', resume: '打开会话历史',
  branch: '回退到先前的消息，保留旧分支', fork: '选择一条消息创建会话分支', tree: '查看会话分支树', git: '查看工作区变更',
  rename: '重命名当前会话', session: '查看或管理当前会话', fresh: '重置服务商流状态，保留消息记录',
  pin: '置顶 OMP 会话', unpin: '取消置顶 OMP 会话', move: '将会话迁移到指定目录', wt: '创建 Git 工作树并迁移会话',
  'add-dir': '添加工作区目录', 'remove-dir': '移除工作区目录', dirs: '列出工作区目录',
  retry: '重试上次失败的任务', todo: '查看或修改待办事项', jobs: '查看或停止后台任务', tools: '列出模型可用工具',
  mcp: '管理 MCP 服务器', ssh: '管理 SSH 主机', memory: '查看或维护记忆', plugins: '管理已安装的插件',
  marketplace: '管理插件来源与安装', 'reload-plugins': '重载插件、命令、技能和 MCP', force: '指定下一轮使用的工具',
  usage: '查询服务商用量与额度', stats: '启动本地统计面板', perf: '查看 CPU 采样报告', changelog: '查看 OMP 更新记录',
  export: '导出 HTML 会话记录', trace: '在统计面板中查看会话追踪', dump: '输出完整记录和模型请求文件路径',
  share: '生成加密的会话分享链接', browser: '切换浏览器可见或无头模式', commit: '提交本会话及子代理的代码变更',
  security: '管理 OMP 安全检查', 'forget-approvals': '清除已记住的文件与文件夹授权', init: '为当前项目生成代理指南',
  setup: '配置服务商', secrets: '管理保存的机密信息', schedule: '定时发送消息', hotkeys: '查看快捷键', extensions: '打开扩展控制中心',
  agents: '管理代理模型、交接与顾问', local: '在编辑器打开会话文件', hub: '查看运行中和已完成的代理',
  login: '登录服务商', logout: '退出服务商', delete: '删除会话并新建', tan: '启动独立的后台任务', omfg: '从反馈生成行为规则',
  cleanse: '检查并修复项目诊断', debug: '选择调试工具', exit: '退出 OMP', restart: '重启 OMP 并恢复会话', skills: '管理技能',
  live: '开启实时语音模式', record: '切换屏幕录制', pause: '暂停所有代理', quit: '退出 OMP',
  collab: '实时共享会话', join: '加入共享会话', leave: '离开共享会话', copy: '选择并复制消息或代码', open: '在浏览器打开会话链接'
}
const keywords = { vibe: '蜂群 群集 协作 多代理 多智能体 模式', plan: '规划 方案 模式', precise: '严谨 精准 模式', goal: '目标模式 自主', compact: '总结 摘要 compact 压缩', effort: '思考 深度' }
const compactLabels = {
  remote: '优先使用服务端压缩，必要时本地总结', snapcompact: '将历史归档为图片，无需调用模型',
  handoff: '后台生成交接摘要并就地压缩', spotlight: '按后续问题的相关性逐步精简', shake: '就地精简大型内容，无需调用模型',
  smolscan: '用小模型提取与后续问题相关的关键原文', soft: '用当前模型生成本地摘要'
}
const subLabels = {
  list: '列出项目', show: '查看详情', status: '查看状态', info: '查看信息', help: '查看帮助', add: '添加', remove: '移除',
  enable: '启用', disable: '停用', on: '开启', off: '关闭', pause: '暂停', resume: '继续', cancel: '取消',
  reset: '重置', delete: '删除', save: '保存', switch: '切换', test: '检查连接', start: '启动', stop: '停止', restart: '重新启动',
  get: '读取', set: '设置', export: '导出', import: '导入', full: '查看完整内容', kill: '停止指定任务', all: '全部',
  ...effortLabels
}
const sourceLabels = { builtin: '内置', extension: '扩展', skill: '技能', file: '模板', mcp_prompt: 'MCP', custom: '自定义', forge: 'revar_forge', rpc: 'OMP', mode: '原生模式' }
const modes = ['vibe', 'plan', 'precise', 'loop', 'guided-goal', 'plan-review']
const local = [
  ...modes.map(name => ({ name, source: 'mode' })),
  { name: 'goal', source: 'rpc', input: { hint: '[目标]' }, subcommands: [
    { name: 'show', description: '查看当前目标' }, { name: 'set', usage: '<目标>', description: '创建目标' },
    { name: 'pause', description: '暂停当前目标' }, { name: 'resume', description: '继续已暂停的目标' }, { name: 'drop', description: '放弃当前目标' }
  ] },
  { name: 'queue', source: 'rpc', input: { hint: '<消息>' } }, { name: 'btw', source: 'rpc', input: { hint: '[问题]' } },
  { name: 'compact', source: 'rpc', input: { hint: '[保留重点]' } },
  ...['fast', 'slow'].map(name => ({ name, source: 'rpc', subcommands: [{ name: 'on' }, { name: 'off' }, { name: 'status' }] })),
  { name: 'branch', aliases: ['rewind'], source: 'forge' }, ...['fork', 'tree', 'git', 'new', 'clear', 'resume', 'settings'].map(name => ({ name, source: 'forge' }))
]
const terminalOnly = new Set('setup providers secrets schedule hotkeys extensions status agents local hub subagents login logout delete tan omfg cleanse debug exit restart skills live record pause quit q collab join leave copy open'.split(' '))

export function catalogFor(commands) {
  const list = [], byName = new Map()
  // The terminal extension uses ctx.ui.custom, unavailable in the desktop RPC UI.
  // Reserve both spellings locally, even before a conversation starts a worker.
  const chineseSettings = { name: 'sz', aliases: ['settings-zh'], source: 'forge', input: { hint: '[搜索词]' } }
  for (const raw of [chineseSettings, ...commands, ...local]) {
    const { name, aliases = [], source = 'custom' } = raw
    if (byName.has(name)) continue
    const native = ['builtin', 'rpc', 'mode', 'forge'].includes(source)
    const label = sourceLabels[source] || source
    const description = (native || (source === 'file' && name === 'init')) && descriptions[name] || raw.description || `${label}命令`
    const subcommands = raw.subcommands?.map(item => ({ ...item,
      description: native && (name === 'compact' ? compactLabels[item.name] : subLabels[item.name]) || item.description || ''
    }))
    const command = { ...raw, name, source, label, aliases: aliases.filter(alias => !byName.has(alias)), description, subcommands,
      search: [native && keywords[name], description, raw.description, label].filter(Boolean).join(' ').toLowerCase() }
    list.push(command)
    byName.set(name, command)
    for (const alias of command.aliases) byName.set(alias, command)
  }
  const priority = new Set(['vibe', 'plan', 'precise', 'loop', 'goal', 'compact', 'model', 'effort'])
  list.sort((a, b) => Number(priority.has(b.name)) - Number(priority.has(a.name)))
  return { list, byName }
}

// A single backslash opens completion. As soon as more text follows, leave
// rooted Windows paths and UNC shares alone. A slash only starts at column 0.
export function parseCommand(value, catalog) {
  if (value === '\\') return { query: '', args: '' }
  if (!value.startsWith('/') || /^\/[\s/\\]/.test(value)) return null
  const end = value.search(/\s/)
  const token = value.slice(1, end < 0 ? undefined : end)
  let query = token.toLowerCase(), args = end < 0 ? '' : value.slice(end + 1).trimStart()
  let command = catalog.byName.get(token) || catalog.byName.get(query)
  let argumentsStarted = end >= 0
  const colon = token.indexOf(':')
  if (colon > 0) {
    const prefix = query.slice(0, colon)
    const builtin = catalog.byName.get(prefix)
    if (builtin?.source === 'builtin') {
      command = builtin
      query = prefix
      args = value.slice(colon + 2).trimStart()
      argumentsStarted = true
    }
  }
  if (!command && (/[\\/]/.test(token) || /^\.{1,2}$|\.[a-z0-9]{1,12}$/i.test(token) || /^(bin|dev|etc|home|mnt|opt|root|tmp|usr|var)$/i.test(token))) return null
  if (argumentsStarted && command?.name === 'effort' && catalog.thinkingLevels && ['builtin','rpc'].includes(command.source)) {
    const subcommands = catalog.thinkingLevels.map(name => ({ name, description: effortLabels[name] || '' }))
    command = { ...command, subcommands }
  }
  return { query, command, args, argumentsStarted, terminalOnly: !command && terminalOnly.has(query) }
}

// A live worker supplies the current busy state and panel connection. Only
// commands whose interpretation depends on its registry need to await both.
export function commandWait(call, offline, ready) {
  if (ready || !call?.query || call.terminalOnly) return null
  const { command, args } = call
  if (command?.source === 'forge') return offline && command.name === 'tree' ? 'worker' : null
  if (!args && command?.source === 'rpc') {
    if (command.name === 'model' || command.name === 'effort') return null
    // /compact with arguments may be a native strategy, not custom instructions.
    if (command.name === 'compact' || command.name === 'context') return offline ? 'worker' : null
  }
  return 'catalog'
}

// Lower scores sort first. Prefix and contiguous matches beat a subsequence.
export function fuzzy(value, query) {
  const text = value.toLowerCase()
  if (text === query) return 0
  const offset = text.indexOf(query)
  if (offset >= 0) return offset ? 2 + offset : 1
  let previous = -1, cost = 40
  for (const letter of query) {
    const next = text.indexOf(letter, previous + 1)
    if (next < 0) return Infinity
    cost += next - previous - 1
    previous = next
  }
  return cost
}

export function rankCommands(list, query, pinned, recent) {
  const group = name => pinned.includes(name) ? pinned.indexOf(name) : recent.includes(name) ? pinned.length + recent.indexOf(name) : pinned.length + recent.length
  const score = item => {
    if (!query) return 0
    let result = fuzzy(item.name, query)
    for (const alias of item.aliases) result = Math.min(result, fuzzy(alias, query))
    if (result > 1) result = Math.min(result, 10 + fuzzy(item.search, query))
    return result
  }
  return list.map(item => ({ item, score: score(item), group: group(item.name) })).filter(match => Number.isFinite(match.score))
    .sort((a, b) => a.score - b.score || a.group - b.group).map(match => match.item)
}

export function invocation(parsed, state) {
  const { command, query } = parsed
  if (!command) {
    if (terminalOnly.has(query)) throw new Error(`/${query} 仅在 OMP 交互终端可用。可从工作区打开「OMP 命令行」。`)
    throw new Error(query ? '当前会话没有这条命令。请在菜单中选择，原文未发送。' : '请选择一条命令。')
  }
  const { name, source } = command
  const args = parsed.args.trim()
  const message = `/${name}${args ? ` ${args}` : ''}`
  if (source === 'mode') return { mode: name, args }
  if (source === 'forge') {
    if (name === 'sz') return { event: 'settings', search: args }
    if (args) throw new Error(`/${name} 不接受参数`)
    if (name === 'tree') return { tab: { kind: 'tree', title: '会话树' } }
    if (name === 'git') return { tab: { kind: 'diff', title: '工作区变更' } }
    if (name === 'branch' || name === 'fork') return { event: 'rewind' }
    return { event: name }
  }
  if (source === 'rpc' || source === 'builtin') {
    if (name === 'compact' && (!args || source === 'rpc')) return { type: 'compact', params: args ? { customInstructions: args } : {} }
    if (!args && name === 'context') return { tab: { kind: 'context', title: '上下文' } }
    if (!args && ['model', 'effort'].includes(name)) return { menu: name }
    if (name === 'effort') return { type: 'set_thinking_level', params: { level: args } }
  }
  if (source === 'rpc') {
    if (name === 'goal') {
      const [op] = args.split(/\s+/, 1)
      if (op === 'budget') throw new Error('调整现有目标的预算需要使用 OMP 交互终端')
      if (!op || ['show', 'pause', 'resume', 'drop'].includes(op)) {
        if (args !== op) throw new Error(`/goal ${op} 不接受额外参数`)
        return { type: 'goal', params: { op: !op || op === 'show' ? 'get' : op } }
      }
      const objective = op === 'set' ? args.slice(3).trim() : args
      if (!objective) throw new Error('请在 /goal set 后输入目标')
      return { type: 'goal', params: { op: 'create', objective } }
    }
    if (name === 'fast' || name === 'slow') {
      if (!['', 'on', 'off', 'status'].includes(args)) throw new Error(`用法 /${name} [on|off|status]`)
      const enabled = state[`${name}ModeEnabled`]
      if (args === 'status') return { notice: `${name === 'fast' ? '快速' : '慢速'}模式${enabled ? '已开启' : '已关闭'}` }
      return { type: `set_${name}_mode`, params: { enabled: args ? args === 'on' : !enabled } }
    }
    if (name === 'btw') return args ? { type: 'btw', params: { question: args } } : { type: 'get_btw_history' }
    if (name === 'queue') {
      if (!args || args.startsWith('/')) throw new Error('请在 /queue 后输入普通消息')
      return { type: 'prompt', params: { message: args, streamingBehavior: 'followUp' }, acceptsFiles: true }
    }
    throw new Error(`当前版本不支持 /${name}`)
  }
  return { type: 'prompt', params: { message }, acceptsFiles: source !== 'builtin' }
}

// Some OMP distributions expose native modes through explicit RPC methods.
// Only an unsupported command permits handing the session to the TUI. Errors
// such as mode conflicts and provider failures must reach the user unchanged.
const unsupported = err => /\b(?:unknown|unsupported) (?:rpc )?command\b/i.test(err.message)
export async function switchMode(rpc, mode, args) {
  if (['vibe', 'plan', 'loop', 'guided-goal'].includes(mode)) {
    try {
      if (mode === 'guided-goal') {
        await rpc('guided_goal', { initial: args })
        return { notice: '已启动目标引导' }
      }
      const current = await rpc(`get_${mode}_mode`)
      if (args && mode !== 'loop') throw new Error(`请先单独发送 /${mode} 切换模式，再输入任务。`)
      const enabled = args ? true : !current.enabled
      const result = await rpc(`set_${mode}_mode`, { enabled, ...(args && { args }) })
      const label = { vibe: 'Vibe', plan: '计划', loop: '循环' }[mode]
      return { notice: `${label} 模式${result.enabled ? '已开启' : '已关闭'}` }
    } catch (err) {
      if (!unsupported(err)) throw err
    }
  }
  return { event: 'tui', command: `/${mode}`, args }
}

export async function goalCommand(rpc, params) {
  try { return await rpc('goal', params) }
  catch (err) {
    if (!unsupported(err)) throw err
    try {
      if (params.op === 'get') return { goal: await rpc('get_goal') }
      const payload = params.op === 'create' ? { objective: params.objective } : { action: params.op }
      return { goal: await rpc('set_goal', payload) }
    } catch (error) {
      if (!unsupported(error)) throw error
      return { event:'tui', command:'/goal', args:params.objective || (params.op === 'get' ? '' : params.op) }
    }
  }
}
