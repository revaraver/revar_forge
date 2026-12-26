import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

// Reuse the optional Magpie profile. Aliases select capabilities, never routes.
let aliases
function modelName(model) {
  if (model.provider === 'magpie' && process.env.FORGE_DATA) {
    if (!aliases) {
      aliases = {}
      try {
        const file = resolve(process.env.FORGE_DATA,'../magpie-model-compat.json')
        aliases = JSON.parse(readFileSync(file,'utf8')).aliases || {}
      } catch (error) {
        if (error.code !== 'ENOENT') console.warn('无法读取 magpie-model-compat.json 中的模型别名',error.message)
      }
    }
    if (Object.hasOwn(aliases,model.id) && typeof aliases[model.id] === 'string') return aliases[model.id]
  }
  return model.id
}

export function astraVideo(model) {
  return model?.api === 'openai-responses' && !model.compat?.supportsVideoRead &&
    /(?:^|\/)(?:(?:openai[.:])?(?:chat)?gpt|worker)-6[.-]3-astra(?=$|[-.:_@])/i.test(modelName(model))
}

export function relayInstructions(model) {
  if (model?.api !== 'openai-responses') return false
  // Only Magpie knows which upstream will serve a routing group on each retry.
  if (/^(?:group|codex|chatgpt-api|openai)\//i.test(model.id) ||
      /^(?:openai-codex|codex|chatgpt-api)$/i.test(model.provider) ||
      /^https?:\/\/(?:api\.openai\.com|chatgpt\.com|chat\.openai\.com)(?::\d+)?(?:\/|$)/i.test(model.baseUrl)) return false
  const version = /(?:^|\/)(?:openai[.:])?(?:chat)?gpt-([6-9])(?:[.-](\d+))?(?=$|[-.:_@])/i.exec(modelName(model))
  if (!version) return false
  const minor = Number(version[2] || 0)
  return version[1] !== '6' || (minor >= 2 && minor <= 255)
}

const message = (role,text) => ({type:'message',role,content:[{type:'input_text',text}]})

export function adaptResponses(payload, model) {
  const {instructions, input} = payload
  if (typeof instructions !== 'string' || !instructions.trim() || !relayInstructions(model)) return payload
  if (typeof input !== 'string' && !Array.isArray(input)) return payload
  const request = {...payload}
  delete request.instructions
  const present = Array.isArray(input) && input.some(item => {
    if (item?.role !== 'developer' || (item.type && item.type !== 'message')) return false
    const content = item.content
    return content === instructions || (Array.isArray(content) && content.length === 1 &&
      content[0]?.type === 'input_text' && content[0].text === instructions)
  })
  if (!present) {
    const first = message('developer',instructions)
    request.input = typeof input === 'string' ? [first,message('user',input)] : [first,...input]
  }
  return request
}
