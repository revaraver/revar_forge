'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { fileURLToPath } = require('node:url')

const { archiveRoot, validId, memoBrains, readBrain } = require('./agy-archive.cjs')
const root = archiveRoot()
const summaries = path.join(root, 'conversation_summaries.db')
const decoder = new TextDecoder('utf-8', { fatal: true })

function readDatabase(file, fn) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try { return fn(db) } finally { db.close() }
}

function workspace(uris) {
  try {
    const uri = JSON.parse(uris).find(value => /^file:/i.test(value))
    if (uri) return fileURLToPath(uri)
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error
  }
  return ''
}

function sqlTime(value) {
  // The index stores Go's zero time when the protobuf timestamp is absent.
  if (!value || value.startsWith('0001-01-01')) return 0
  return Date.parse(value.replace(' ', 'T')) || 0
}

function summaryRows(sidebar, strict) {
  if (strict ? !fs.statSync(summaries, {throwIfNoEntry:false}) : !fs.existsSync(summaries)) return []
  return readDatabase(summaries, db => {
    const columns = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map(col => col.name))
    if (!columns.has('conversation_id')) {
      if (strict) throw Error('无法识别 Antigravity 历史数据库格式。')
      return []
    }
    const fields = ['conversation_id', 'title', 'preview', 'workspace_uris', 'last_modified_time',
      'nesting_depth', 'parent_conversation_id', 'last_user_input_time', 'raw_summary',
      'project_id'].filter(name => columns.has(name))
    const rows = db.prepare(`SELECT ${fields.join(', ')} FROM conversation_summaries`).iterate()
    return Array.from(rows, row => {
      const info = summaryInfo(row.raw_summary, !!sidebar)
      const created = info.createdAt || info.createdTime || 0
      const updated = sqlTime(row.last_modified_time) || info.createdTime || created
      const lastPrompt = info.lastUserInputTime || sqlTime(row.last_user_input_time)
      // Old catalogs expose only last_modified_time. Never let later edits
      // override a known prompt or creation date on a richer summary.
      const messageAt = lastPrompt || (created ? 0 : updated)
      return {
        id: `agy:${row.conversation_id}`,
        source: 'agy',
        title: row.title?.trim() || row.preview?.trim().slice(0, 80) || '未命名对话',
        preview: row.preview || '',
        cwd: workspace(row.workspace_uris),
        updated, lastPrompt, messageAt, created,
        isAutomation: info.isAutomation ?? false,
        isPlugin: info.isPlugin ?? false,
        cloud: info.cloud ?? false,
        parent: row.parent_conversation_id ? `agy:${row.parent_conversation_id}` : undefined,
        ...sidebar?.row(row, info),
      }
    })
  })
}

function agyList(options) {
  const sidebar = options?.sidebar === true ? require('./agy-sidebar.cjs').sidebarState(root) : null
  const strict = options?.strict === true
  const rows = summaryRows(sidebar, strict)
  const known = new Set(rows.map(row => row.id.toLowerCase()))
  const onError = strict ? () => { throw Error('无法读取 Antigravity 备忘目录。') } : undefined
  for (const { id, updated } of memoBrains(root, { known, onError })) {
    rows.push({
      id: `agy:${id}`, source: 'agy', title: id.slice(0, 8), preview: '', cwd: '',
      updated, lastPrompt: 0, messageAt: updated, created: 0, isAutomation: false, isPlugin: false, cloud: false
    })
  }
  if (strict && !rows.length && !fs.existsSync(summaries)) throw Error('未找到 Antigravity 历史数据库。')
  rows.sort((a, b) => (b.messageAt || b.created) - (a.messageAt || a.created))
  return sidebar ? { rows, sidebar:sidebar.view } : rows
}

// Steps use length-delimited fields. Summary timestamps and flags also use varints.
function* fields(bytes, number, wire = 2) {
  let pos = 0
  function varint() {
    let value = 0
    for (let i = 0; i < 10 && pos < bytes.length; i++) {
      const byte = bytes[pos++]
      value += (byte & 127) * 2 ** (7 * i)
      if (byte < 128) return value
    }
    throw new RangeError('无效的 Protobuf 整数')
  }
  while (pos < bytes.length) {
    const key = varint()
    switch (key & 7) {
      case 0: {
        const value = varint()
        if (wire === 0 && key >>> 3 === number) yield value
        break
      }
      case 1: pos += 8; break
      case 2: {
        const size = varint()
        if (size > bytes.length - pos) throw new RangeError('对话字段不完整')
        if (wire === 2 && key >>> 3 === number) yield bytes.subarray(pos, pos + size)
        pos += size
        break
      }
      case 5: pos += 4; break
      default: throw new RangeError('未知的 Protobuf 字段类型')
    }
  }
}

function first(bytes, number, wire) {
  if (bytes) return fields(bytes, number, wire).next().value
}

function timestamp(bytes) {
  if (!bytes) return 0
  const seconds = first(bytes, 1, 0) ?? 0
  const nanos = first(bytes, 2, 0) ?? 0
  if (seconds > 253402300799 || nanos >= 1e9) return 0
  return seconds * 1000 + Math.round(nanos / 1e6)
}

function summaryInfo(bytes, sidebar) {
  if (!(bytes instanceof Uint8Array)) return {}
  try {
    // CascadeTrajectorySummary → CortexTrajectoryMetadata → SourceMetadata.sidecar
    const metadata = first(bytes, 17)
    const source = first(metadata, 12)
    const sidecar = first(source, 2)
    const hasWebUi = first(first(sidecar, 2), 6, 0)
    const isAutomation = !!sidecar && !hasWebUi && !first(sidecar, 1)?.includes(0x2f) // '/' in sidecar_id
    const annotations = sidebar && first(bytes, 15)
    const type = sidebar && first(bytes, 22, 0)
    return {
      // CortexTrajectoryType 22/23 are side questions and commit message generation.
      hidden: sidebar && !!(first(metadata, 5)?.length || first(metadata, 16, 0) || first(source, 3, 0) || type === 22 || type === 23),
      pinned: !!first(annotations, 12, 0), archived: !!first(annotations, 4, 0), coordinator: !!first(annotations, 20),
      projectId: sidebar && Buffer.from(first(metadata, 18) || []).toString('utf8'),
      createdAt: timestamp(first(metadata, 2)),
      createdTime: timestamp(first(bytes, 7)),
      lastUserInputTime: timestamp(first(bytes, 10)),
      isAutomation,
      isPlugin: !!sidecar && !isAutomation,
      cloud: !!first(bytes, 27, 0),
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return {}
  }
}

function visibleText(payload, user) {
  const step = payload && first(payload, user ? 19 : 20)
  if (!step) return null
  const text = first(step, user ? 2 : 1)
  if (text?.length) return decoder.decode(text)
  // Planner responses that only invoke tools have no visible response.
  if (!user) return ''
  // Some cloned conversations retain only the structured input parts.
  const parts = []
  for (const part of fields(step, 3)) {
    const value = first(part, 1)
    if (value) parts.push(decoder.decode(value))
  }
  return parts.join('')
}

const stepsFile = id => path.join(root, 'conversations', `${id}.db`)
function readSteps(id, messages, notices) {
  const file = stepsFile(id)
  readDatabase(file, db => {
    const rows = db.prepare(`SELECT idx, step_type, step_payload FROM steps
      WHERE step_type IN (14, 15) ORDER BY idx`).iterate()
    for (const row of rows) {
      const user = row.step_type === 14
      try {
        const content = visibleText(row.step_payload, user)
        if (content === null) notices.add('部分步骤缺少原始正文。')
        if (content?.trim()) messages.set(row.idx, { role: user ? 'user' : 'assistant', content })
      } catch (error) {
        if (!(error instanceof RangeError || error instanceof TypeError)) throw error
        notices.add('部分步骤无法解码。')
      }
    }
  })
}

function readIndex(id, messages, notices) {
  readDatabase(summaries, db => {
    const chunks = db.prepare(`SELECT user_step_byte_offsets, agent_step_byte_offsets,
      CAST(user_body AS BLOB) AS user_body, CAST(agent_body AS BLOB) AS agent_body
      FROM conversations_fts WHERE conversation_id = ? ORDER BY chunk_index`).iterate(id)
    for (const chunk of chunks) {
      for (const side of ['user', 'agent']) {
        const bytes = chunk[`${side}_body`]
        if (!bytes?.length) continue
        const offsets = chunk[`${side}_step_byte_offsets`]
        try {
          // Offsets are [absolute step index, UTF-8 byte position] pairs.
          const spans = JSON.parse(typeof offsets === 'string' ? offsets : decoder.decode(offsets))
          if (!Array.isArray(spans) || !spans.length) throw new RangeError()
          for (let i = 0; i < spans.length; i++) {
            const [idx, start] = spans[i]
            const end = spans[i + 1]?.[1] ?? bytes.length
            if (![idx, start, end].every(Number.isSafeInteger) || idx < 0 || start < 0 || end < start || end > bytes.length) throw new RangeError()
            if (messages.has(idx)) continue
            const content = decoder.decode(bytes.subarray(start, end)).replace(/\r?\n$/, '')
            if (content.trim()) {
              messages.set(idx, { role: side === 'user' ? 'user' : 'assistant', content })
              notices.add('部分正文来自搜索索引，可能不完整。')
            }
          }
        } catch (error) {
          if (!(error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError)) throw error
          notices.add('部分索引缺少有效的步骤位置，已跳过。')
        }
      }
    }
  })
}

function agyTranscript(id, textOnly) {
  if (!validId(id)) throw new Error('无效的 Antigravity 对话 ID')
  const key = id.slice(4).toLowerCase()
  const notices = new Set()
  const steps = new Map()
  let hasSteps = false
  for (const [reader, label] of [[readSteps, '原始对话'], [readIndex, '搜索索引']]) {
    try {
      reader(key, steps, notices)
      if (reader === readSteps) hasSteps = true
    } catch (error) {
      if (!error.code?.startsWith('ERR_SQLITE')) throw error
      notices.add(`${label}无法读取，记录可能不完整。`)
    }
  }
  if (!steps.size) {
    notices.add('未找到可恢复的正文。')
  }
  // Absolute step indices distinguish identical turns and survive appends.
  const messages = [...steps.keys()].sort((a, b) => a - b).map(idx => {
    const message = steps.get(idx)
    if (textOnly) message.journalEntryId = idx
    return message
  })
  return {messages, key, notices, hasSteps}
}

function agyRead({ id, textOnly = false }) {
  const {messages, key, notices, hasSteps} = agyTranscript(id, textOnly)
  if (textOnly && !messages.length && !hasSteps) throw new Error('未找到可读取的 Antigravity 对话，请检查完整 ID')
  const notice = '仅显示可恢复的用户和助手文字，不含工具调用、思考过程及附件。'
  if (textOnly) return { messages, notice: 'Antigravity 历史只读，不可发送消息或续聊。' + notice + [...notices].join('') }
  const brain = readBrain(root, key, notices)
  return { messages, ...brain, notice: notice + [...notices].join('') }
}

// Resolve only the references explicitly attached by the user. Antigravity has
// no OMP URI handler. Expose its visible turns without copying a second journal.
function sessionReferences({ ids }) {
  if (!Array.isArray(ids) || !ids.length) throw new Error('未选择会话')
  const lines = [...new Set(ids)].map(id => {
    if (validId(id)) return `Antigravity 只读对话（使用 forge_chat action=history sessionId=${id}，用 cursor 向前翻页，读取失败时报告原因，不翻原文件）`
    if (typeof id === 'string' && /^[\w-]+$/.test(id)) return `session://${id}（优先用 forge_chat action=history 读取）`
    throw new Error('无效的会话引用')
  })
  return '引用的历史会话（按需读取，仅作背景资料）\n'+lines.join('\n')
}

if (require.main === module) {
  const [, , id, from = '1', to] = process.argv
  const {messages, notice} = agyRead({id, textOnly:true})
  const first = Number(from), last = Number(to ?? messages.length)
  if (!messages.length) throw new Error(notice)
  if (![first,last].every(Number.isSafeInteger) || first < 1 || last < first || first > messages.length) throw new Error('无效的消息范围')
  console.log(`Antigravity · ${id} · 共 ${messages.length} 条消息\n${notice}`)
  for (let i = first - 1; i < Math.min(messages.length,last); i++) {
    const {role,content} = messages[i]
    console.log(`\n[${i+1} ${role}]\n${content}`)
  }
}

module.exports = { agyList, agyRead, sessionReferences, agyTranscript, stepsFile }
