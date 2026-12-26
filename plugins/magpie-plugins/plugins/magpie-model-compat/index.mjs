import profile from './profile.mjs'

function own(object, key) {
  if (object && Object.hasOwn(object, key)) return object[key]
}

// Aliases select a rule only. Keep the full upstream model name in the key.
function ruleModel({ id, model }, options) {
  const overrides = own(options, 'aliases')
  const installed = own(profile, 'aliases')
  if ((!overrides && !installed) || typeof id !== 'string' || !id) return model
  const key = `${id}/${model}`
  const override = own(overrides, key)
  if (typeof override === 'string') return override
  const alias = own(installed, key)
  return typeof alias === 'string' ? alias : model
}

// FOMP 19.6, catalog/compat/rules/classes/openai.kdl: >=6.2 <10.
// Compare numeric components so 6.10 qualifies and gpt-52-codex does not.
function needsLeadingInstructions(model) {
  const name = model.slice(model.lastIndexOf('/') + 1)
  const version = /^(?:openai[.:])?(?:chat)?gpt-([6-9])(?:[.-](\d+))?(?=$|[-.:_@])/i.exec(name)
  if (!version) return false
  const minor = Number(version[2] || 0)
  return version[1] !== '6' || (minor >= 2 && minor <= 255)
}

// A relay can be named "codex". Magpie identifies its own subscription by
// account kind and exposes an origin only when the upstream host is known.
function nativeOpenAI(provider, account) {
  const kind = provider.account || account?.kind
  return kind === 'codex' || kind === 'chatgpt-api' ||
    /^https?:\/\/(?:api\.openai\.com|chatgpt\.com|chat\.openai\.com)(?::\d+)?$/i.test(provider.origin)
}

function message(role, text) {
  return { type: 'message', role, content: [{ type: 'input_text', text }] }
}

function hasInstructions(item, text) {
  if (item?.role !== 'developer' || (item.type && item.type !== 'message')) return false
  const content = item.content
  return content === text || (Array.isArray(content) && content.length === 1 &&
    content[0]?.type === 'input_text' && content[0].text === text)
}

function moveInstructions(body) {
  const { instructions: text, input } = body
  if (typeof text !== 'string' || !text.trim()) return
  if (!Array.isArray(input) && typeof input !== 'string') return

  const request = { ...body }
  delete request.instructions
  if (typeof input === 'string') {
    request.input = [message('developer', text), message('user', input)]
  } else if (!input.some(item => hasInstructions(item, text))) {
    request.input = [message('developer', text), ...input]
  }
  return request
}

// Each retry has its own selected model. body.model and ctx.model can both
// still be the routing group. Undefined keeps the original request bytes.
export function onProvider(body, ctx) {
  const { provider, protocol, path } = ctx
  if (typeof provider?.model !== 'string' || !provider.model || nativeOpenAI(provider, ctx.account)) return
  if (protocol === 'responses' && (path === '/v1/responses' || path === '/responses' || path === '/backend-api/codex/responses')) {
    if (needsLeadingInstructions(ruleModel(provider, ctx.options))) return moveInstructions(body)
  }
}
