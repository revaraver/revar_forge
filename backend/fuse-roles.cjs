'use strict'

const grades = {
  captain: ['execute', 'manage', 'lead'],
  worker: ['strict', 'implement', 'own']
}
const fallback = {captain:'execute', worker:'implement'}
const workerInstructions = {
  strict:'严格执行既定方案，遇到需要改变方案的情况交回上级。',
  implement:'在分配的范围内自行选择实现方法，按约定验证。',
  own:'独立调查、设计、实现并验证本职责内的交付，跨范围取舍交回上级。'
}
function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > max) throw Error(`请填写有效内容，最多 ${max} 字符`)
  return value.trim()
}
function presets(roles = []) {
  if (!Array.isArray(roles) || roles.length > 32) throw Error('角色预设最多 32 项')
  const used = new Set()
  return roles.map(item => {
    const name = text(item?.name,40)
    if (used.has(name)) throw Error('角色名称重复')
    used.add(name)
    return {name,prompt:text(item.prompt,4000)}
  })
}
function ceiling(config, kind) {
  const value = config[kind].autonomy ?? fallback[kind]
  if (!grades[kind].includes(value)) throw Error('无效的自主程度')
  return value
}
function allowed(config, kind) {
  const values = grades[kind]
  return values.slice(0,values.indexOf(ceiling(config,kind))+1)
}
function profile(config, kind, input) {
  const options = allowed(config,kind)
  // Raising the ceiling alone never upgrades a legacy ticket.
  const autonomy = input.autonomy ?? (options.includes(fallback[kind]) ? fallback[kind] : options[0])
  if (!options.includes(autonomy)) throw Error(`${kind === 'captain' ? '二级' : '三级'}自主程度超出本层授权，autonomy 只允许 ${options.join('/')}。如沿用默认权限，请省略 autonomy 和 extraWorkers`)
  if (input.preset !== undefined && typeof input.preset !== 'string') throw Error('角色预设名称无效，请按本单编写角色指令')
  const presetName = input.preset?.trim() || null
  const preset = presetName ? config.roles?.find(r => r.name === presetName) : null
  if (presetName && !preset) throw Error('角色预设不存在，请按本单编写角色指令')
  const role = input.role === undefined ? preset?.name : text(input.role,40)
  const prompt = [preset?.prompt, input.rolePrompt === undefined ? '' : text(input.rolePrompt,4000)].filter(Boolean).join('\n')
  return {role,prompt,autonomy}
}
function assignment(config, input) {
  const result = profile(config,'captain',input)
  const extra = input.extraWorkers ?? 0
  if (!Number.isInteger(extra) || extra < 0 || extra > config.maxPerCaptain || extra && result.autonomy === 'execute') throw Error('增派人数超出授权')
  return {...result,extra}
}
function workerProfile(config, item) {
  return profile(config,'worker',item)
}
function workerOrder(task, result) {
  if (!result || (!result.role && !result.prompt && result.autonomy === 'implement')) return task
  const instructions = [`本单职责${result.role ? ' · '+result.role : ''}`,result.prompt,workerInstructions[result.autonomy], '不得扩大工作范围、提升权限或继续派单。']
  // Keep model/effort directives at the beginning, as required by native task.
  return task+'\n\n'+instructions.filter(Boolean).join('\n')
}
function effective(config, assigned) {
  const options = allowed(config,'captain')
  return options.includes(assigned?.autonomy) ? assigned.autonomy : assigned ? options.at(-1) : 'execute'
}
function sameWorker(a,b) {
  return a?.role===b?.role && (a?.prompt??'')===(b?.prompt??'') &&
    (a?.autonomy??fallback.worker)===(b?.autonomy??fallback.worker)
}
module.exports = {text,presets,ceiling,allowed,assignment,workerProfile,workerOrder,effective,sameWorker}
