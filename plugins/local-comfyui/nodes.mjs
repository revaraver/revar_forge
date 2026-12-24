// Only query named nodes. Normalize both classic enums and Comfy V3 widgets.
export function options([type, meta] = []) {
  const choices = Array.isArray(type) ? type : meta?.options
  return Array.isArray(choices) ? choices.map(x => x?.key ?? x) : undefined
}
const groups = {
  diffusion_models: ['UNETLoader', 'unet_name'], checkpoints: ['CheckpointLoaderSimple', 'ckpt_name'],
  text_encoders: ['CLIPLoader', 'clip_name'], vae: ['VAELoader', 'vae_name'],
  loras: ['LoraLoaderModelOnly', 'lora_name'], upscale_models: ['UpscaleModelLoader', 'model_name']
}
export const modelGroups = Object.keys(groups)
const architectures = [
  ['moss', /moss|qwen3\.5_9b/], ['krea2', /krea2|qwen3vl_4b/], ['illustrious', /illustrious/],
  ['minimax3', /minimax_music/], ['minimax_h3', /minimax.?h3|fasth3/], ['acestep15', /ace.?step/],
  ['yue2', /yue2/], ['stable_audio3', /stable_audio|t5gemma/], ['flux', /flux/], ['sdxl', /sdxl/], ['wan', /wan/]
]
function architecture(file) {
  return architectures.find(([,pattern]) => pattern.test(file.toLowerCase()))?.[0] || 'unknown'
}
function describe(input, offset, limit) {
  return Object.fromEntries(Object.entries(input || {}).map(([key, spec]) => {
    const [type, meta] = spec, choices = options(spec)
    const { min, max, step, default: fallback, template } = meta || {}
    return [key, { type:Array.isArray(type) ? 'COMBO' : type, min, max, step, default:fallback,
      prefix:template?.prefix, count:choices?.length, options:choices?.slice(offset, offset + limit) }]
  }))
}
const alternatives = [
  ['moss_image_sft_bf16','moss_image_sft_int8_convrot','moss_image_sft_nvfp4'],
  ['qwen3.5_9b_w4a8_gptq','qwen3.5_9b_int8_convrot'], ['flux2-vae','flux2-vae_small'],
  ['minimax_h3_image_pruned_w4a8','minimax_h3_image_pruned_int8_convrot'],
  ['qwen3vl_32b_minimax_h3_nvfp4_awq','qwen3vl_32b_minimax_h3_int8_convrot'],
  ['minimax_h3_video_vae_int8_convrot','minimax_h3_video_vae_fp16'],
  ['redcraftHybridH3Krea2dual_30Krea2_fp8','redcraftHybridH3Krea2dual_30Krea2_int4','redcraftHybridH3Krea2dual_30Krea2_nvfp4'],
  ['qwen3vl_4b_bf16','qwen3vl_4b_fp8_scaled'], ['minimax_music3_dit_int8_convrot','minimax_music3_dit_fp16']
].map(names => names.map(n => n.toLowerCase() + '.safetensors'))
const normalize = s => s.replaceAll('\\','/').toLowerCase()
const base = s => normalize(s).split('/').at(-1)
export function resolveWeight(value, choices, strict = false) {
  if (!choices || choices.includes(value)) return value
  const name = base(value)
  const exact = choices.find(s => normalize(s) === normalize(value))
  if (exact) return exact
  for (const candidate of [name, ...(strict ? [] : alternatives.find(a => a.includes(name)) || [])]) {
    const found = choices.filter(s => base(s) === candidate)
    if (found.length > 1) throw Error(`权重重名，请指定子目录：${candidate}`)
    if (found.length) return found[0]
  }
  throw Error(`加载器没有权重 ${value}，用 comfy_list_models 查看实际文件`)
}
export function nodeCatalog(get) {
  const cache = new Map()
  async function info(name, refresh = false) {
    if (typeof name !== 'string' || !name.trim() || name.length > 180 || /[\/\\?#\x00-\x1f]/.test(name)) throw Error('节点名无效')
    if (['LoadImage','LoadImageMask','LoadAudio'].includes(name)) refresh=true
    const saved = cache.get(name)
    if (!refresh && saved?.until > Date.now()) return saved.data
    const result = await get('/object_info/' + encodeURIComponent(name), { timeout:15000 })
    if (!Object.hasOwn(result, name) || !result[name]?.input) throw Error('服务没有节点 ' + name)
    if (cache.size >= 100) cache.delete(cache.keys().next().value)
    cache.set(name, { data:result[name], until:Date.now() + 60000 })
    return result[name]
  }
  async function detail({ node, offset = 0, limit = 60, refresh }) {
    const n = await info(node, refresh)
    const required=describe(n.input.required,offset,limit)
    // Input directories are shared. Do not enumerate the files of other sessions.
    if (['LoadImage','LoadImageMask','LoadAudio'].includes(node)) delete required[node==='LoadAudio'?'audio':'image'].options
    return { node, required, optional:describe(n.input.optional,offset,limit), outputs:n.output, output_node:n.output_node }
  }
  async function models({ group, filter = '', offset = 0, limit = 60, refresh }) {
    const items = [], missing = []
    for (const kind of group ? [group] : modelGroups) {
      const [node, key] = groups[kind]
      try {
        const loader = await info(node,refresh)
        const names = options(loader.input.required[key])
        if (!names) throw Error('加载器未返回选项')
        for (const file of names) {
          const family = architecture(file)
          if ((family + ' ' + file).toLowerCase().includes(filter.toLowerCase())) items.push({ group:kind, family, file })
        }
      } catch (error) { missing.push({ group:kind, error:error.message }) }
    }
    return { total:items.length, models:items.slice(offset,offset+limit), missing, classification:'文件名推断，以加载器实际选项为准' }
  }
  return { info, detail, models }
}

export function graphShape(workflow) {
  if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow) || !Object.keys(workflow).length ||
      Object.values(workflow).some(n => typeof n?.class_type !== 'string' || !n.class_type.trim() ||
        !n.inputs || typeof n.inputs !== 'object' || Array.isArray(n.inputs))) {
    throw Error('需要 API 格式的工作流，每个节点应包含 class_type 和 inputs')
  }
}
const modelKeys = new Set(['ckpt_name','clip_name','unet_name','vae_name','lora_name','gate_file','model_name'])
export async function validate(workflow, catalog, { template = false, strict = new Set() } = {}) {
  graphShape(workflow)
  const types = new Map(), issues = [], weights = [], visiting = new Set(), done = new Set()
  for (const { class_type:name } of Object.values(workflow)) {
    if (types.has(name)) continue
    try { types.set(name, await catalog.info(name)) }
    catch (e) { types.set(name,null); issues.push(`${name}: ${e.message}`); if (!e.status && /请求失败|超时/.test(e.message)) break }
  }
  function visit(id) {
    if (done.has(id)) return
    if (visiting.has(id)) { issues.push(`节点 ${id} 存在循环连接`); return }
    visiting.add(id)
    const { inputs, class_type:name } = workflow[id], node = types.get(name)
    const issue = (key,msg) => issues.push(`${id} ${name}.${key}: ${msg}`)
    function check(key, spec, required) {
      const [type, meta] = spec, value = inputs[key]
      if (type === 'COMFY_AUTOGROW_V3') {
        const t = meta.template, prefix = key + '.' + t.prefix
        const keys = Object.keys(inputs).filter(k => k.startsWith(prefix))
        if ((required && keys.length < t.min) || keys.length > t.max) issue(key,'引用数量不符合节点要求')
        const nested = Object.values(t.input.required)[0]
        for (const nestedKey of keys) check(nestedKey,nested,true)
        return
      }
      if (value === undefined) { if (required) issue(key,'缺少必填输入'); return }
      if (Array.isArray(value)) {
        const [src, index] = value
        if (value.length !== 2 || !Object.hasOwn(workflow,src) || !Number.isInteger(index) || index < 0) return issue(key,'无效连线')
        visit(String(src))
        const outputs = types.get(workflow[src].class_type)?.output
        const actual = outputs?.[index]
        if (outputs && !actual) issue(key,'源端口不存在')
        else if (actual && typeof type === 'string' && ![type,actual].includes('*') && !type.includes('COMBO') &&
          !type.split(',').includes(actual) && !actual.split(',').includes(type)) issue(key,`需要 ${type}，收到 ${actual}`)
        return
      }
      const choices = options(spec)
      if (modelKeys.has(key) && typeof value === 'string') {
        try {
          const chosen = template ? resolveWeight(value,choices,strict.has(id+'.'+key)) : value
          if (choices && !choices.includes(chosen)) throw Error(`加载器未安装 ${chosen}`)
          inputs[key] = chosen
          weights.push({ node:id, field:key, file:chosen, ...(chosen === value ? {} : { replaces:value }) })
        } catch (e) { issue(key,e.message) }
        return
      }
      if (choices && !choices.includes(value)) issue(key,`选项不可用 ${String(value).slice(0,120)}`)
      if (type === 'COMFY_DYNAMICCOMBO_V3') {
        const nested = meta.options.find(o => o.key === value)?.inputs
        for (const [k,s] of Object.entries(nested?.required || {})) check(key+'.'+k,s,true)
      }
      if (type === 'INT' || type === 'FLOAT') {
        if (!Number.isFinite(value) || (type === 'INT' && !Number.isInteger(value)) || value < meta?.min || value > meta?.max) issue(key,'数值类型或范围无效')
      } else if (type === 'STRING' && typeof value !== 'string' || type === 'BOOLEAN' && typeof value !== 'boolean') issue(key,'类型无效')
      else if (['MODEL','IMAGE','CLIP','VAE','LATENT','CONDITIONING','AUDIO','VIDEO','MASK'].includes(type)) issue(key,'应连接上游节点')
    }
    if (node) {
      if (!template && !node.accept_all_inputs) for (const key of Object.keys(inputs)) {
        const root = key.split('.')[0]
        if (!Object.hasOwn(node.input.required || {},root) && !Object.hasOwn(node.input.optional || {},root)) issue(key,'节点未声明该输入')
      }
      for (const [key,spec] of Object.entries(node.input.required || {})) check(key,spec,true)
      for (const [key,spec] of Object.entries(node.input.optional || {})) check(key,spec,false)
    }
    visiting.delete(id); done.add(id)
  }
  for (const id of Object.keys(workflow)) visit(id)
  if (![...types.values()].some(n => n?.output_node)) issues.push('工作流缺少可执行输出节点')
  return { valid:issues.length === 0, issues:issues.slice(0,24), nodes:done.size, weights }
}
