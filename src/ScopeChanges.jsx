import React from 'react'
import { ArrowRight } from 'lucide-react'
import { effortLabels } from './agentStatus.mjs'

export const labels = {
  theme: '主题', layout: '工作区布局', fontFamily: '正文字体', monoFont: '代码字体', fontSize: '字号',
  lineHeight: '行高', zoom: '界面缩放', autoFold: '自动折叠执行过程', model: '默认模型',
  thinkingLevel: '默认思考强度', instructions: '附加指令', agentName: '规则匹配身份', tools: '工具列表',
  approvalMode: '工具审批', subagentModel: '普通子代理模型', task: '子代理', maxConcurrency: '最大并发数', maxRecursionDepth: '最大层级',
  compactionModel: '压缩模型', compaction: '上下文压缩', enabled: '自动压缩', midTurnEnabled: '轮内检查', idleEnabled: '空闲压缩',
  subagentThinkingLevel: '普通子代理思考强度', compactionThinkingLevel: '压缩思考强度',
  originalTurns: '压缩后注入用户原话',
  thresholdPercent: '触发百分比', thresholdTokens: '触发 Token 数', keepRecentTokens: '保留最近 Token 数',
  pluginDirs: '插件目录', work: '工作目录', image: '图片', video: '视频', audio: '音频',
  modelDirs: '模型与权重目录',
  plugins: '插件', panel: '面板', ai: 'AI 能力', path: '目录', mcp: 'MCP', skills: '技能', rules: '规则', agents: '智能体',
}
export const names = { machine: '本机默认', ancestor: '上级项目', global: '全局', project: '项目', session: '会话' }
export const choices = {
  theme: { system: '跟随系统', light: '浅色', dark: '深色' },
  layout: { default: '默认', code: '编程', media: '媒体制作', focus: '专注' },
  thinkingLevel: Object.fromEntries(Object.entries(effortLabels).filter(([key]) => key !== 'inherit')),
  approvalMode: { 'always-ask': '只自动批准只读工具', 'always-ask-cached': '询问并记住选择', write: '自动批准工作区写入', yolo: '自动批准所有级别' },
}
export const fieldLabel = path => path.map((key, i) => i === 1 && ['plugins', 'mcp', 'skills', 'rules', 'agents'].includes(path[0]) ? key : labels[key] || key).join(' · ')
export const getValue = (object, path) => path.reduce((value, key) => value?.[key], object)
export const patchValue = (path, value) => path.reduceRight((item, key) => ({ [key]: item }), value)
export const sourceOf = (layers, path) => Object.keys(layers).reverse().find(name => getValue(layers[name], path) !== undefined)

export function display(path, value) {
  if (path[0] === 'subagentModel') return value == null ? '默认（沿用父模型）' : value === 'parent' ? '沿用父模型' : value
  if (path[0] === 'compactionModel') return value == null ? '默认（沿用当前对话模型）' : value === 'parent' ? '沿用当前对话模型' : value
  if (path[0] === 'originalTurns' && value == null) return '默认（关闭）'
  if (path[0] === 'modelDirs') {
    if (value == null) return '未设置'
    return value.map(({ name, path }, i) => `${i === 0 ? '默认下载' : '查找复用'} · ${name} · ${path}`).join('\n') || '不设目录'
  }
  if (value === undefined) return '默认'
  if (value === '') return '无'
  if (value === true || value === false) return value ? '开启' : '关闭'
  if (value === -1) return '由 OMP 决定'
  if (path[0] === 'model') return `${value.provider}/${value.id}`
  if (['thinkingLevel', 'subagentThinkingLevel', 'compactionThinkingLevel'].includes(path[0])) {
    return Object.hasOwn(choices.thinkingLevel, value) ? `${choices.thinkingLevel[value]} · ${value}` : String(value)
  }
  return choices[path[0]]?.[value] ?? String(value)
}

export function fields(before = {}, after = {}, path = []) {
  const rows = []
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[key], b = after[key]
    if (a === b) continue
    const keys = [...path, key]
    if (keys[0] === 'model') {
      if (a?.provider === b?.provider && a?.id === b?.id) continue
    } else if (keys[0] === 'modelDirs') {
      if (a && b && a.length === b.length && a.every(({ name, path }, i) => name === b[i].name && path === b[i].path)) continue
    } else if (typeof (a ?? b) === 'object') {
      rows.push(...fields(a, b, keys))
      continue
    }
    rows.push({ path: keys, before: a, after: b })
  }
  return rows
}

export default function ScopeChanges({ before, after, empty = '生效的设置没有变化' }) {
  const changes = fields(before, after)
  return <div className="os-changes" aria-live="polite">
    <strong>{changes.length ? `${changes.length} 项设置将发生变化` : empty}</strong>
    {changes.map(({ path, before, after }) => <div key={JSON.stringify(path)}>
      <b>{fieldLabel(path)}</b><span>{display(path, before)}</span><ArrowRight/><span>{display(path, after)}</span>
    </div>)}
  </div>
}
