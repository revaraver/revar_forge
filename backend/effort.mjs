// FOMP 19.6 validates its registry and CLI selectors before loading extensions.
// Keep the gateway's additional wire values out of both native parsers.
export const nativeDepths = ['minimal','low','medium','high','xhigh','max']
export const managedDepths = ['ultra','persistent']
export const fixedLevels = ['off',...nativeDepths,...managedDepths]
export const selectors = ['auto',...fixedLevels]
export const routeOf = model => model && `${model.provider}/${model.id}`

export function gatewayDepths(row, api) {
  const raw = Array.isArray(row.reasoning_levels) ? row.reasoning_levels : row.efforts
  if (!Array.isArray(raw)) return undefined
  const responses = row.native_endpoints?.length ? row.native_endpoints.includes('/v1/responses') : api === 'openai-responses'
  const depths = responses ? [...nativeDepths,...managedDepths] : nativeDepths
  return depths.filter(level => raw.includes(level))
}

export async function gatewayModels({baseUrl,apiKey}) {
  const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
    headers:apiKey ? {Authorization:`Bearer ${apiKey}`} : undefined, signal:AbortSignal.timeout(2500)
  })
  if (!response.ok) throw Error(`Magpie 模型目录请求失败 (${response.status})`)
  const body = await response.json()
  const rows = (Array.isArray(body) ? body : body?.data)?.filter(row => row?.id)
  if (!rows?.length) throw Error('Magpie 未返回可用模型')
  // The daemon relays discovery to other workers. Keep vendor-specific data
  // outside the pipe and let each process resolve its own credentials.
  return rows.map(m=>({
    id:m.id, name:m.magpie_label || m.name || m.display_name || m.id,
    native_endpoints:m.native_endpoints, reasoning:m.reasoning, reasoning_levels:m.reasoning_levels ?? m.efforts,
    context:m.context>0 ? m.context : m.context_window>0 ? m.context_window : m.context_length,
    output:m.output>0 ? m.output : m.max_output_tokens, images:m.images,
    modalities:m.modalities && {input:m.modalities.input},
    pricing:m.pricing && {prompt:m.pricing.prompt,completion:m.pricing.completion,
      input_cache_read:m.pricing.input_cache_read,input_cache_write:m.pricing.input_cache_write}
  }))
}

export function withDepths(model, row) {
  if (!row) return model
  const efforts = gatewayDepths(row,model.api)
  if (!efforts) return model
  const thinking = Array.isArray(model.thinking) ? efforts : {...model.thinking,efforts}
  return {...model, reasoning:efforts.length > 0 || !!row.reasoning, thinking}
}

// Resolve an omitted Fuse choice locally, after the actual target is known.
const fallbackOrder = ['medium','low','high','minimal','xhigh','max',...managedDepths]
export function delegatedLevel(model) {
  const efforts = Array.isArray(model?.thinking) ? model.thinking : model?.thinking?.efforts
  return model?.reasoning && efforts?.length ? fallbackOrder.find(level=>efforts.includes(level)) ?? 'off' : 'off'
}

export function checkLevel(model, level) {
  if (level === 'off' && model?.reasoning && model.thinking?.requiresEffort && !model.thinking.suppressWhenOff) {
    throw Error(`${routeOf(model)} 不支持关闭思考，请重新选择档位`)
  }
  if (level === 'auto' || level === 'off') return
  const efforts = Array.isArray(model?.thinking) ? model.thinking : model?.thinking?.efforts
  if (!selectors.includes(level) || !model?.reasoning || !efforts?.includes(level) ||
      (managedDepths.includes(level) && model.provider === 'magpie' && model.api !== 'openai-responses')) {
    throw Error(`${routeOf(model) || '当前模型'} 不支持思考强度 ${level}，请重新选择档位或刷新模型目录`)
  }
}

// The Responses provider runs an automatic effort fallback *after* onPayload.
// Reject a remap or removal of an explicit selection instead of retrying lower.
export function applyEffort(payload, model, level) {
  if (model.provider !== 'magpie' || !level || level === 'auto' || level === 'off') return
  if (model.api === 'openai-responses') {
    const input = payload.input
    const update = Array.isArray(input) && input.findLast(item => item.type === 'configuration_update' && item.reasoning?.effort)
    if (update) update.reasoning = {...update.reasoning,effort:level}
    const effort = update ? payload.reasoning?.effort ?? level : level
    payload.reasoning = {...payload.reasoning,effort}
    protect(payload.reasoning,'effort',effort,level)
  } else if (model.api === 'openai-completions' && typeof payload.reasoning_effort === 'string') {
    protect(payload,'reasoning_effort',level,level)
  }
  return payload
}

// A summary or title has its own request, without the chat's historical
// configuration updates. Respect native disable encodings and protect the
// selected effort across both in-place (Responses) and rebuilt (Chat) retries.
export function applyAuxiliaryEffort(payload, model, level) {
  if (!level || level === 'auto') return payload
  const off = level === 'off'
  const wire = off ? 'none' : level
  if (model.api === 'openai-responses' || model.api === 'azure-openai-responses') {
    payload.reasoning = {...payload.reasoning,effort:wire}
    protect(payload.reasoning,'effort',wire,level)
  } else if (model.api === 'openai-completions') {
    // FOMP can floor a child's :off to the model's lowest depth before the hook.
    // Prefer an explicit native boolean/toggle over adding a second dialect.
    if (off) {
      const template = payload.chat_template_kwargs
      if (payload.thinking?.type === 'enabled') payload.thinking = {type:'disabled'}
      if (payload.reasoning?.enabled === true) payload.reasoning = {enabled:false}
      if (payload.enable_thinking === true) payload.enable_thinking = false
      if (template?.enable_thinking === true) template.enable_thinking = false
      if (template?.thinking === true) template.thinking = false
      if (payload.thinking?.type === 'disabled' || payload.reasoning?.enabled === false ||
          payload.enable_thinking === false || template?.enable_thinking === false || template?.thinking === false) {
        delete payload.reasoning_effort
        if (template) delete template.reasoning_effort
        return payload
      }
    }
    let found = false
    for (const [target,key] of [[payload,'reasoning_effort'],[payload.reasoning,'effort'],
      [payload.thinking,'effort'],[payload.chat_template_kwargs,'reasoning_effort']]) {
      if (typeof target?.[key] !== 'string') continue
      if (!off && target[key] !== wire && model.provider !== 'magpie') {
        throw Error(`${routeOf(model)} 将思考强度 ${level} 改为 ${target[key]}，已阻止发送`)
      }
      protect(target,key,wire,level)
      found = true
    }
    if (!found && !off) {
      if (model.provider !== 'magpie') throw Error(`${routeOf(model)} 未能设置思考强度 ${level}，已阻止发送`)
      protect(payload,'reasoning_effort',wire,level)
    }
  }
  return payload
}

function protect(target,key,value,level) {
  Object.defineProperty(target,key,{enumerable:true,configurable:false,get:()=>value,set:next=>{
    if (next !== value) throw Error(`网关拒绝思考强度 ${level}，已阻止自动改为 ${next}，请重新选择`)
  }})
}
