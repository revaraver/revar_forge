'use strict'
const { randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { buildContinuation, createForgeConversation } = require('./continue-history.cjs')
const { readMessageTime, messageTimes } = require('./message-clock.mjs')

// Keep the transcript out of renderer IPC. Only the desktop has access to the
// read-only legacy index. The daemon owns project membership, never the source.
module.exports = async function copyArchive({call, legacyHistory, hermesHistory, defaultWork, agy = require('./agy.cjs')},
  {id: sourceId, projectId, cwd:requestedDir, selection, includeMemo, expectedTitle, expectedSource}) {
  if (!projectId || requestedDir !== undefined) throw Error('请选择 Forge 项目树中的文件夹')
  const legacy = typeof sourceId === 'string' && sourceId.startsWith('legacy:')
  const native = typeof sourceId === 'string' && /^[a-f0-9-]{36}$/i.test(sourceId)
  const hermes = typeof sourceId === 'string' && sourceId.startsWith('hermes:')
  if (hermes && !hermesHistory) throw Error('未启用 Hermes 历史')
  if (!legacy && !native && !hermes && !(typeof sourceId === 'string' && sourceId.startsWith('agy:'))) throw Error('请选择只读历史对话')
  if (legacy && !legacyHistory) throw Error('未启用原版 OMP 历史')
  if (selection != null && (typeof selection !== 'string' || !selection.trim())) throw Error('选区为空，请重新选择')
  const recordSource = legacy ? 'omp-legacy' : native ? 'omp' : hermes ? 'hermes' : 'agy'
  async function readOriginal(title) {
    const row = hermes ? await hermesHistory.get({id:sourceId}) :
      (legacy ? await legacyHistory.list() : native ? await call('history') : agy.agyList()).find(s => s.id === sourceId)
    if (!row || row.id !== sourceId) throw Error('未找到原对话，请刷新历史后重试')
    if (legacy && row.originalId !== undefined && `legacy:${row.originalId}` !== sourceId)
      throw Error('原对话 ID 不符，请刷新历史后重试')
    if (row.source !== recordSource || (expectedSource !== undefined && row.source !== expectedSource))
      throw Error('原对话来源不符，请刷新历史后重试')
    if (title !== undefined && (typeof title !== 'string' || row.title !== title))
      throw Error('原对话标题不符，请刷新历史后重试')
    return row
  }
  const original = await readOriginal(expectedTitle)
  const sourceTitle = original.title
  const source = legacy ? 'omp' : recordSource
  const originalTitle = sourceTitle || '历史对话'
  const suffix = legacy ? ' · OMP' : hermes ? ' · Hermes' : ' · Antigravity'
  // history.cjs displays the first 120 UTF-16 units. Keep the suffix and avoid splitting a surrogate pair.
  const title = native ? `Forge · ${originalTitle}`
    : originalTitle.slice(0, 120 - suffix.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + suffix
  const id = randomUUID()
  const input = selection ? {selection} : legacy ? {messages:await legacyHistory.messages({id:sourceId})}
    : native ? {messages:await call('transcript',{file:original.file})}
    : hermes ? {archive:await hermesHistory.read({id:sourceId})}
    : {archive:agy.agyRead({id:sourceId}), includeMemo:includeMemo === true}
  const {nodes} = await call('projectTree')
  const node = nodes.find(n => n.id === projectId)
  if (!node) throw Error('目标文件夹已移除，请重新选择')
  const cwd = node.workDir || defaultWork
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !(await fs.stat(cwd)).isDirectory()) throw Error('项目工作目录不可用')
  // The source may have changed during transcript or project lookup. Check before any writes.
  await readOriginal(sourceTitle)
  const {entries, notice} = buildContinuation({source, id, cwd, title, ...input})
  entries[0].forgeOrigin = {id:sourceId, source:original.source, selection:!!selection, includeMemo:!!input.includeMemo}
  // Reserve only the fresh UUID. Never expose an unassigned journal to history
  // or let a failed assignment leave a second, untracked conversation behind.
  if(process.env.FORGE_SQL_PRIMARY==='1')await call('prepareConversation',{id})
  await call('projectEdit',{action:'assign',id,projectId})
  let created
  try {
    created = await createForgeConversation(entries)
  } catch (error) {
    await call('projectEdit',{action:'assign',id,projectId:null})
    throw error
  }
  if(process.env.FORGE_SQL_PRIMARY==='1') {
    const status=await call('refreshConversationStorage')
    if(status.mode!=='sqlite'||!status.primary)throw Error(status.error||'新对话保留在临时目录，主库不可用')
  }
  const clock = {lastPrompt:0,lastReply:0}
  for (let i = entries.length - 1; i > 0 && (!clock.lastPrompt || !clock.lastReply); i--) readMessageTime(clock, entries[i])
  return {source:'omp',id,cwd,title,file:created.file,created:Date.parse(entries[0].timestamp),updated:Date.now(),
    ...messageTimes(clock),projectId,notice}
}
