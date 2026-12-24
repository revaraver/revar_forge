import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'

const stages = {
  S0: '定义受众、片长、交付画幅及验收标准，标明待确认项。',
  S1: '拆解开场、转折、收束，给每段分配时长并核对总长。',
  S2: '为人物和场景确定连续性约束，记录获准使用的参考和音色。',
  S3: '按镜号写清景别、起止动作、运镜、台词和切点。',
  S4: '试做最难的一个镜头，逐项对照验收标准，记录参数和返工原因。',
  S5: '按确认的样片逐镜制作，记录素材路径、版本和缺失项。',
  S6: '按时间线核对口型、字幕、安全区、画面衔接和音量。',
  S7: '核对导出规格和素材授权，整理交付清单并记录复盘结论。'
}
const modes = {
  explore: '列出两种可行视觉方向并给出选择依据。',
  clone: '标注授权参考中的镜头节奏和可复用元素，记录需要重新设计的部分。',
  reuse: '查找已验证的经验，列出本项目需要重新验证的假设。'
}
const categories = ['source', 'pitfall', 'recipe', 'style']
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

export function dataRoot() {
  const work = process.env.FORGE_PLUGIN_WORK_DIR
  if (!work || !isAbsolute(work)) throw Error('请为 Director Hub 配置独立的 FORGE_PLUGIN_WORK_DIR 绝对路径')
  return join(work, 'director-hub')
}
async function folder(kind) {
  const dir = join(dataRoot(), kind)
  await mkdir(dir, { recursive: true })
  return dir
}
function field(value, max = 4000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error('文本不能为空或超过 ' + max + ' 字')
  return value.trim()
}
async function store(kind, data) {
  const id = randomUUID()
  const file = join(await folder(kind), id + '.json')
  // Other sessions can be searching the same directory while this write runs.
  const temp = file + '.tmp'
  try {
    await writeFile(temp, JSON.stringify({ ...data, id, created: new Date().toISOString() }), { flag: 'wx', mode: 0o600 })
    await rename(temp, file)
  } finally { await rm(temp, { force: true }) }
  return id
}
async function records(kind) {
  const dir = await folder(kind), list = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || !uuid.test(entry.name.slice(0, -5))) continue
    const record = JSON.parse(await readFile(join(dir, entry.name), 'utf8'))
    list.push(record)
  }
  return list.sort((a,b) => b.created.localeCompare(a.created))
}
async function lookup({ query = '', category }, offset = 0) {
  if (typeof query !== 'string' || (category !== undefined && !categories.includes(category))) throw Error('检索条件无效')
  const keyword = query.trim().toLowerCase()
  const matches = (await records('entries')).filter(record =>
    (!category || category === record.category) &&
    [record.title, record.content, record.id].some(v => v.toLowerCase().includes(keyword)))
  return { total: matches.length, entries: matches.slice(offset, offset + 20) }
}
export async function bootstrap() {
  return { root: dataRoot(), stages, modes, categories, sessions: await records('sessions') }
}
async function start({ mode, goal }) {
  if (typeof mode !== 'string' || !Object.hasOwn(modes, mode)) throw Error('创作模式无效')
  const plan = { mode, goal: field(goal) }
  const session_id = await store('sessions', plan)
  return { ...plan, session_id, stage_id: 'S0', direction: modes[mode], task: stages.S0, stages: Object.keys(stages) }
}
async function stage({ stage_id, session_id }) {
  if (typeof session_id !== 'string' || !uuid.test(session_id) || typeof stage_id !== 'string' || !Object.hasOwn(stages, stage_id)) throw Error('会话或阶段无效')
  const plan = JSON.parse(await readFile(join(await folder('sessions'), session_id + '.json'), 'utf8'))
  return { session_id, stage_id, goal: plan.goal, direction: modes[plan.mode], task: stages[stage_id] }
}
async function learn({ title, content, category }) {
  if (!categories.includes(category)) throw Error('经验分类无效')
  return { id: await store('entries', { category, title: field(title, 160), content: field(content) }) }
}

export { stages, modes, categories, start, stage, learn, lookup }
