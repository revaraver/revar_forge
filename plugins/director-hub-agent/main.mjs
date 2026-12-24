import { serve, tool } from './stdio.mjs'
import { categories, modes, stages, start, stage, lookup, learn } from './hub.mjs'

const text = { type: 'string', minLength: 1 }
const category = { type: 'string', enum: categories }
await serve('director', [
  tool('kb_start', '建立独立制作计划并返回会话 ID。', { mode: { type: 'string', enum: Object.keys(modes) }, goal: text }, ['mode','goal'], start),
  tool('kb_stage', '根据制作计划和阶段编号读取任务。', { session_id: text, stage_id: { type: 'string', enum: Object.keys(stages) } }, ['session_id','stage_id'], stage),
  tool('kb_lookup', '按关键词或分类检索工作目录内最近的 20 条经验。', { query: text, category }, [], lookup),
  tool('kb_learn', '在当前工作目录新增一条经验。', { title: text, content: text, category }, ['title','content','category'], learn)
])
