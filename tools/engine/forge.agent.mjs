// Node resolves this directory before registration. Magpie only needs a literal.
const dir = '__FORGE_AGENT_DIR__'
const file = dir + '/config.yml'
const choice = (key, path, label, initial, options, advanced = false) => ({
  key, file, path, label, type: 'choice', default: initial, advanced,
  options: options.map(([value, label]) => ({value, label}))
})
export const agent = {
  id: 'revar_forge', name: 'revar_forge', bin: 'fomp', dir,
  config: dir + '/models.yml', prefix: 'magpie/',
  icon: '__FORGE_ICON__',
  startup: { config: file, model: 'modelRoles.default' },
  // Magpie's generic effort field changes the gateway. Use the native setting
  // so the CLI and rpc-ui worker both read the same default, including auto.
  settings: [
    choice('thinking', 'defaultThinkingLevel', '新会话思考强度', 'high', [
      ['auto','自动'], ['minimal','最低'], ['low','低'], ['medium','中'],
      ['high','高'], ['xhigh','极高'], ['max','最高']
    ]),
    {key:'review', file, path:'advisor.enabled', type:'toggle', label:'顾问', default:false,
      hint:'由第二个模型审阅主对话，会产生额外模型调用。'},
    choice('review-mode', 'advisor.reviewMode', '顾问审查时机', 'turn', [
      ['turn','每轮'], ['agent-end','结束时']
    ]),
    {key:'review-model', file, path:'modelRoles.advisor', type:'text', label:'顾问模型', advanced:true,
      hint:'留空按引擎规则选择，或填写提供商和模型组成的完整模型 ID。'},
    choice('review-wait', 'advisor.syncBacklog', '等待顾问', 'off', [
      ['off','不等待'], ['1','最多 30 秒'], ['3','落后 3 轮时等待'],
      ['5','落后 5 轮时等待'], ['strict','等到完成']
    ], true),
    choice('review-wake', 'advisor.continueSeverity', '结束后唤回主对话', 'concern', [
      ['nit','任何建议'], ['concern','重要问题及以上'], ['blocker','仅阻断问题']
    ], true)
  ],
  notice: '默认模型和思考强度用于新对话。顾问设置在下次启动会话进程时生效。'
}

function entry(m, gateway) {
  const endpoints = m.native_endpoints || []
  // Only put native values into models.yml. Forge discovers extra wire
  // selectors directly from the gateway without changing the CLI schema.
  const levels = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : m.efforts || []
  const efforts = ['minimal','low','medium','high','xhigh','max'].filter(x => levels.includes(x))
  const row = {id:m.id, name:m.name || m.id, reasoning:efforts.length > 0 || !!m.reasoning || levels.includes('ultra') || levels.includes('persistent'),
    input:m.images ? ['text','image'] : ['text']}
  if (m.context > 0) row.contextWindow = m.context
  if (m.output > 0) row.maxTokens = Math.min(m.output, row.contextWindow || m.output)
  let mode = 'effort'
  if (endpoints.includes('/v1/responses')) row.api = 'openai-responses'
  else if (endpoints.includes('/v1/messages')) {
    row.api = 'anthropic-messages'
    row.baseUrl = gateway.url
    mode = /claude.*(?:4[.-][6-9]|[5-9][.-]\d)/i.test(m.id) ? 'anthropic-adaptive' : 'budget'
  }
  if (efforts.length) row.thinking = {mode, efforts}
  if (m.pricing) {
    const price = key => Number(m.pricing[key] || 0) * 1000000
    row.cost = {input:price('prompt'), output:price('completion'), cacheRead:price('input_cache_read'), cacheWrite:price('input_cache_write')}
  }
  return row
}

export function connect({gateway, models, model}) {
  const rows = (models || []).map(m => entry(m, gateway))
  if (model && model.id && !rows.some(m => m.id === model.id)) rows.push(entry(model, gateway))
  if (!rows.length) throw Error('Magpie 没有可用的对话模型，保留现有目录')
  return {
    'fallbackImageCountBudget':'off',
    'providers.magpie.baseUrl':gateway.v1,
    'providers.magpie.api':'openai-completions',
    'providers.magpie.auth':'apiKey',
    'providers.magpie.apiKey':gateway.key,
    'providers.magpie.compat.promptCacheSessionHeader':'x-session-affinity',
    'providers.magpie.models':rows
  }
}
