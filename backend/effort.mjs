// FOMP 19.6 validates its registry and CLI selectors before loading extensions.
// Keep the gateway's additional wire values out of both native parsers.
export const nativeDepths = ['minimal','low','medium','high','xhigh','max']
export const managedDepths = ['ultra','persistent']
export const selectors = ['auto','off',...nativeDepths,...managedDepths]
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
  return rows
}

export function withDepths(model, row) {
  if (!row) return model
  const efforts = gatewayDepths(row,model.api)
  if (!efforts) return model
  const thinking = Array.isArray(model.thinking) ? efforts : {...model.thinking,efforts}
  return {...model, reasoning:efforts.length > 0 || !!row.reasoning, thinking}
}

export function checkLevel(model, level) {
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

function protect(target,key,value,level) {
  Object.defineProperty(target,key,{enumerable:true,configurable:false,get:()=>value,set:next=>{
    if (next !== value) throw Error(`网关拒绝思考强度 ${level}，已阻止自动改为 ${next}，请重新选择`)
  }})
}
