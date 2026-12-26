// Copyright (c) 2026 revaraver. LicenseRef-MITNC-1.0 (see LICENSE).
// Magpie loads this file independently of Forge. Setup binds the private agent directory.
const dir = '__FORGE_AGENT_DIR__'
const file = dir + '/config.yml'
const choice = (key, path, label, initial, options, advanced = false) => ({
  key, file, path, label, type: 'choice', default: initial, advanced,
  options: options.map(([value, label]) => ({value, label}))
})
export const agent = {
  id: 'revar_forge', name: 'revar_forge', bin: 'fomp', dir,
  config: dir + '/models.yml', prefix: 'magpie/',
  icon: 'data:image/svg+xml;base64,' + btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
<defs><linearGradient id="cloud" x1="0" y1="0" x2="0.24" y2="0.96"><stop offset="0.000" stop-color="#8F97BC"/><stop offset="0.500" stop-color="#708BB2"/><stop offset="1.000" stop-color="#4E71A0"/></linearGradient><linearGradient id="ink" x1="0" y1="0" x2="0" y2="1"><stop offset="0.000" stop-color="#7188AF"/><stop offset="1.000" stop-color="#466491"/></linearGradient></defs>
<path fill="url(#cloud)" d="M13 180C49 162 51 39 131 39C208 39 207 161 243 180C254 186 249 201 237 201C187 201 186 105 131 105C77 105 74 201 19 201C6 201 2 186 13 180Z"/>
<path fill="url(#ink)" d="M76 204C99 178 102 128 131 128C158 128 164 179 183 204C188 211 181 220 172 216C150 206 145 188 130 188C114 188 105 209 86 216C77 220 70 211 76 204Z"/>
</svg>`),
  startup: { config: file, model: 'modelRoles.default' },
  // Use the native setting so the CLI and the UI share the same default, including auto.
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
  // FOMP validates models.yml before loading the gateway's extra wire selectors.
  const levels = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : m.efforts || []
  const efforts = ['minimal','low','medium','high','xhigh','max'].filter(x => levels.includes(x))
  const modalities = Array.isArray(m.modalities?.input) ? m.modalities.input : []
  const input = ['text']
  if (m.images || modalities.includes('image')) input.push('image')
  if (m.audio || m.audios || modalities.includes('audio')) input.push('audio')
  const row = {
    id: m.id, name: m.magpie_label || m.name || m.display_name || m.id, input,
    reasoning: efforts.length > 0 || !!m.reasoning || levels.includes('ultra') || levels.includes('persistent')
  }
  const context = m.context || m.context_window || m.context_length
  const output = m.output || m.max_output_tokens
  if (context > 0) row.contextWindow = context
  if (output > 0) row.maxTokens = Math.min(output, row.contextWindow || output)
  let mode = 'effort'
  // Magpie can omit native_endpoints for a routing group even when all its
  // members speak Responses. Respect an explicit protocol when supplied.
  if (endpoints.includes('/v1/responses') || (!endpoints.length && /^group\/(?:worker|gpt)-6[.-]3-astra(?=$|[-.:_@])/i.test(m.id))) row.api = 'openai-responses'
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
  if (model?.id && !rows.some(m => m.id === model.id)) rows.push(entry(model, gateway))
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
