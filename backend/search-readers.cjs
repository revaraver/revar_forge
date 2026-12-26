'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { createProjectIndex } = require('./history.cjs')
const { legacyBranch } = require('./history-pages.cjs')
const { publicText, messageTimestamp } = require('./conversation-journal.cjs')
const { openHermesBatch, checkHermes } = require('./hermes-history.cjs')
const { validId } = require('../plugins/conversation-memo/archive.cjs')

// Same terminal assistant turns as forge_chat. publicText also checks the
// journal envelope and the visibility of each individual text block.
function publicMessage(entry, m = entry.message) {
  if (m?.role === 'assistant' && (!['stop','end_turn',undefined].includes(m.stopReason) ||
      (Array.isArray(m.content) && m.content.some(block => block?.type === 'toolCall')))) return
  const text = publicText(entry,m)
  if (!text.trim()) return
  const result = {role:m.role,text}
  const time = messageTimestamp(entry)
  if (time != null) result.timestamp = time
  if (typeof entry.id === 'string') result.eid = entry.id
  return result
}

const revision = stat => stat && [stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs]
function fileRevision(file) {
  return revision(fs.statSync(file,{throwIfNoEntry:false}))
}

async function legacyList(agent) {
  if (typeof agent !== 'string' || !agent.trim()) throw Error('缺少原 OMP agent 目录')
  agent = path.resolve(agent)
  const index = createProjectIndex(path.join(agent,'sessions'),agent,undefined,{strict:true})
  const rows = [], files = new Map()
  for (const {row,stat} of await index.records()) {
    const id = 'legacy:' + row.id
    if (/[\\/\0]/.test(id)) continue
    rows.push({id,title:row.title,updated:Math.round(row.updated),stamp:JSON.stringify(revision(stat))})
    files.set(id,{row,stat})
  }
  async function read(id) {
    const record = files.get(id)
    if (!record) throw Error('未找到旧 OMP 会话')
    let branch
    try { branch = await legacyBranch(record.row,{agent,stat:record.stat},publicMessage) }
    catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return {messages:[],partial:true}
      throw error
    }
    const messages = []
    // All display records count, including summaries, hidden turns and tools.
    for (let index = 0; index < branch.length; index++) {
      const message = branch[index]
      if (message === true) continue
      message.index = index
      messages.push(message)
    }
    return {messages,partial:!messages.length}
  }
  return {rows,read}
}

function agyList() {
  const agy = require('./agy.cjs')
  const rows = [], ids = new Set()
  for (const {id,title,updated,lastPrompt,agyHidden} of agy.agyList({sidebar:true,strict:true}).rows) {
    if (agyHidden || !validId(id)) continue
    const file = agy.stepsFile(id.slice(4).toLowerCase())
    const stamp = JSON.stringify([updated,lastPrompt,fileRevision(file),fileRevision(file+'-wal')])
    rows.push({id,title,updated:Math.round(updated),stamp})
    ids.add(id)
  }
  function read(id) {
    if (!ids.has(id)) throw Error('未找到可读取的 Antigravity 对话。')
    const {messages,notices} = agy.agyTranscript(id)
    return {messages,partial:!!notices.size}
  }
  return {rows,read}
}

// A worker creates one reader per refresh. Resolve IDs exclusively against
// the current visible list, never accept a caller-supplied file or chain tip.
function createReaders({legacyAgent,hermesHome} = {}) {
  const batches = new Map()
  async function list(source) {
    batches.get(source)?.close?.()
    batches.delete(source)
    let batch
    if (source === 'omp-legacy') batch = await legacyList(legacyAgent)
    else if (source === 'agy') batch = agyList()
    else if (source === 'hermes') batch = openHermesBatch(hermesHome)
    else throw Error('不支持的历史来源')
    batches.set(source,batch)
    return batch.rows
  }
  async function read(source,id) {
    if (!batches.has(source)) await list(source)
    const result = await batches.get(source).read(id)
    if (source !== 'omp-legacy') {
      // AGY step numbers and Hermes message IDs are not sidebar positions.
      for (const [index,message] of result.messages.entries()) {
        const {role,content,timestamp} = message
        const row = {role,text:content,index}
        if (timestamp != null) row.timestamp = timestamp
        result.messages[index] = row
      }
    }
    return result
  }
  async function check(source,id) {
    const row = source === 'hermes' ? checkHermes(hermesHome,id) : (await list(source)).find(r => r.id === id)
    if (row) return {title:row.title,stamp:row.stamp}
  }
  function close() {
    for (const batch of batches.values()) batch.close?.()
    batches.clear()
  }
  return {list,read,check,close, get eligibleSegments(){ return batches.get('hermes')?.eligibleSegments }}
}

module.exports = {createReaders,publicMessage}
