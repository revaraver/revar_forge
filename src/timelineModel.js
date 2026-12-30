import { blocks, isNarration, isSwallowedText, messageText, thinkingText, thinkingStatus } from './ompMessage.js'
import { headings } from '../backend/outline-headings.mjs'
import { previousReplyIndex } from '../backend/forge-recovery.mjs'
import { imagePathText, mentionFiles } from './attachmentPaths.mjs'
import { chatSessionId, displayToolName } from './toolSummary.js'

function resumeMarker(m) {
  if (m?.role !== 'custom' && !(m?.role === 'user' && m.attribution === 'agent')) return false
  const text = Array.isArray(m.content) ? m.content.find(b => b.type === 'text')?.text : messageText(m)
  return /^\[forge-resume:v1:[a-f0-9-]{36}\]/.test(text)
}
const shown = m => !!m && m.display !== false && !m.hidden && !['developer', 'system', 'compactionSummary'].includes(m.role)
export const visible = m => shown(m) && !resumeMarker(m)
export const human = m => m.role === 'user' && m.attribution !== 'agent'
export const stamp = m => m?.timestamp ? new Date(m.timestamp).getTime() : NaN
const processBlock = b => b.type === 'thinking' || b.type === 'toolCall'
const duration = m => m.durationMs ?? m.duration
const hasText = text => !!text && /\S/.test(text)
const concealed = b => b.hidden || b.redacted || b.display === false
const answerBlock = b => !processBlock(b) && !concealed(b)
const bodyBlock = b => !concealed(b) && (b.type === 'image' || b.type === 'text' && hasText(b.text))
const noticeBody = m => messageText(m).trim().replace(/^<system-notice(?:\s[^>]*)?>\s*|\s*<\/system-notice>$/gi, '').trim()

// Narration becomes answer text in blocks(). Invalidate the projection on its
// first visible token, and when a status gains or loses a public summary.
function thinkingLayout(block, message, blockIndex) {
  if (blockIndex != null && isSwallowedText(message, blockIndex)) return 'text'
  if (thinkingStatus(block)) return hasText(thinkingText(message, block)) ? 'readable' : 'status'
  if (isNarration(block) && hasText(block.thinking)) return 'text'
}
export function sameBlockLayout(a, b, previous, message, blockIndex) {
  if (!a || a.type !== b.type || a.id !== b.id) return false
  if (a.type === 'thinking') return thinkingLayout(a, previous, blockIndex) === thinkingLayout(b, message, blockIndex)
  return bodyBlock(a) === bodyBlock(b)
}

export function processKey(block, index, i, message) {
  if (block.type === 'toolCall') return block.id
  if (thinkingStatus(block) && !(message && isSwallowedText(message, i, true))) return `p:${index}:${i}`
}

export function elapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)} 毫秒`
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${(ms / 1000).toFixed(1)} 秒`
  return `${seconds >= 3600 ? `${Math.floor(seconds / 3600)} 小时 ` : ''}${Math.floor(seconds / 60) % 60} 分 ${seconds % 60} 秒`
}

// Keep the live tail as the row's source. Bookmarks on earlier fragments still
// resolve to it, and process rows retain their own original indices.
function joinAnswer(previous, part, turn, messages, byIndex) {
  const prefix = previous.split?.prefix ?? []
  // An interrupted Responses answer can have earlier commentary and steps.
  // Only its last body segment belongs to the continuation.
  prefix.push({ index: previous.index, from: previous.split?.from })
  part.split = { prefix, messages }
  previous.joined = true
  for (const { index } of prefix) byIndex.set(index, part)
  if (turn.final === previous) turn.final = part
}

// Keep previewable attachments with the prompt, preserving the original indices.
function groupPictures(owner, part, files, byIndex) {
  const pictures = [], rest = []
  for (const file of files) {
    if (file?.path && (file.video || file.image?.data) && !file.audio && !file.skippedReason) pictures.push(file)
    else rest.push(file)
  }
  if (!pictures.length) return false
  owner.split ??= { pictures: [] }
  owner.split.pictures.push(...pictures)
  if (rest.length) {
    part.split = { files: rest }
    return false
  }
  byIndex.set(part.index, owner)
  return true
}

// Scope the receipt index to this projection so paged history, rewinds and
// concurrent chats cannot resolve a ticket from another transcript.
function indexChatReceipt(results, result, call) {
  const { ticket, source, sessionId } = result.details
  if (source === 'agy' || result.isError || result.redacted || displayToolName(result.toolName || call?.name || '').replace(/^functions\./, '') !== 'forge_chat') return
  const id = chatSessionId(sessionId)
  if (!id) return
  const targets = results.chatTargets ??= new Map()
  const title = typeof call?.arguments?.title === 'string' ? call.arguments.title.trim() : ''
  if (!targets.has(ticket) || title) targets.set(ticket, { sessionId: id, title })
}

// Projections hold indices, never snapshots of a streaming message. Token deltas
// can update one mounted message without recomputing the whole conversation.
export function project(store, cards, live, overrides) {
  const { messages, finished } = store
  const now = Date.now()
  const calls = new Map(), boundaries = new Map(), resultSlots = new Map()
  const results = { get: id => messages[resultSlots.get(id)] }
  const rows = [], users = [], byIndex = new Map(), turns = []
  const before = store.history?.before || 0
  let turn, pictureOwner, thinkingLive = false
  cards.forEach((record, card) => {
    const at = Math.max(0, Math.min(record.at, messages.length))
    if (!boundaries.has(at)) boundaries.set(at, [])
    boundaries.get(at).push({ key: `c:${record.id}`, card, index: at })
  })
  for (let i = 0; i <= messages.length; i++) {
    const m = messages[i]
    const marker = resumeMarker(m)
    const show = !marker && shown(m)
    const user = show && human(m)
    if (pictureOwner && (boundaries.has(i) || m?.deferred || m?.role === 'assistant' || m?.role === 'toolResult' || m?.role === 'user')) pictureOwner = null
    // Keep the true turn and section identity across a page cut inside a long
    // tool loop. Earlier boundaries participate in identity, never in layout.
    if (!turn || user || (m?.deferred && m.turn)) {
      turn = { parts: [], start: i, end: i, final: null }
      turns.push(turn)
    }
    if (boundaries.has(i)) {
      if (i < before && (store.history.gaps?.some(gap => gap.from <= i && i < gap.to) ?? true)) turn.priorCard = boundaries.get(i).at(-1)
      else turn.parts.push(...boundaries.get(i))
    }
    if (turn.failure) {
      if (show && m.role === 'custom' && m.customType === 'forge-kept-answer' && !m.deferred) {
        const { part } = turn.failure
        const source = messages[part.index]
        // History exposes the message timestamp, not the journal entry ID.
        if (part.index === previousReplyIndex(messages, i) && part === turn.final && source.stopReason === 'error' &&
            Number.isFinite(source.timestamp) && source.timestamp === m.details?.sourceTimestamp) {
          part.split = { ...(typeof part.split === 'object' && part.split), kept: true }
          byIndex.set(i, part)
          turn.failure = null
          continue
        }
      }
      if (marker) turn.failure.resume = true
      if (boundaries.has(i) || (show && m.role !== 'assistant')) turn.failure.separate = true
    }
    if (!show) {
      if (m?.deferred && m.turn) users.push({ key:`m:${i}`, index:i, deferred:true })
      continue
    }
    turn.end = i
    if (m.role === 'toolResult') {
      const step = calls.get(m.toolCallId)
      if (m.details?.ticket) indexChatReceipt(results, m, step && messages[step.index].content[step.split.block])
      if (step) {
        resultSlots.set(m.toolCallId, i)
        continue
      }
    }
    let part = { key: `m:${i}`, index: i }
    const files = mentionFiles(m)
    if (Array.isArray(files)) {
      if (pictureOwner && groupPictures(pictureOwner, part, files, byIndex)) continue
    } else if (m.role === 'custom' || m.role === 'hookMessage' || (m.role === 'user' && !user)) {
      if (m.customType === 'irc:incoming' && hasText(m.details?.message || messageText(m))) {
        part.split = 'reply'
        part.progress = true
      } else if (m.customType === 'async-result' || /^\s*<system-notice[\s>]/i.test(messageText(m))) {
        if (!noticeBody(m)) continue
        part.split = 'notice'
        part.progress = true
      } else if (!blocks(m).some(bodyBlock) && !m.errorMessage) continue
    }
    if (user) {
      users.push(part)
      pictureOwner = part
    }
    if (m.role === 'toolResult') part.step = m.toolCallId ?? part.key
    if (m.role === 'assistant') {
      // Keep stable message indices across live updates and folded history.
      let body = false, firstStep, bodyStart, boundary
      const content = blocks(m)
      const failed = !!m.errorMessage || m.stopReason === 'aborted' || m.stopReason === 'error'
      const progress = m.stopReason === 'toolUse' || content.some(b => b.type === 'toolCall')
      for (let j = 0; j < content.length; j++) {
        const b = content[j]
        // A single Responses message may alternate commentary, reasoning and
        // final text. Keep each run of body blocks at its original position.
        if (bodyBlock(b) && (!body || boundary != null)) {
          if (body) {
            part.split = { from: bodyStart, to: boundary }
            part = { key: `m:${i}:${j}`, index: i, split: { from: j } }
          }
          bodyStart = j
          boundary = undefined
          body = true
          part.progress = progress
          if (!part.progress) turn.final = part
          turn.parts.push(part)
        }
        if (answerBlock(b)) continue
        part.split ??= 'answer'
        const key = processKey(b, i, j)
        if (key == null) continue
        const readable = hasText(thinkingText(m, b))
        // A status with no text has nothing to expand or archive. In particular
        // do not create a work group for an empty, zero-duration placeholder.
        if (b.type === 'thinking' && !readable && store.steps.get(key) !== Infinity && !(b.duration > 0)) continue
        if (body) boundary ??= j
        const step = { key: `p:${i}:${j}`, index: i, step: key, split: { block: j } }
        if (readable) {
          step.publicSummary = true
          turn.latestSummary = step
        }
        if (b.type === 'toolCall') {
          step.calls = [b.id]
          calls.set(b.id, step)
        }
        firstStep ??= step
        turn.parts.push(step)
      }
      if (body || failed || progress) {
        if (turn.failure?.resume) {
          const { part: previous, separate } = turn.failure
          if (!separate && !progress && part.split?.from == null) joinAnswer(previous, part, turn, messages, byIndex)
          else if (!failed) previous.split = { ...(typeof previous.split === 'object' && previous.split), recovered: true }
        }
        turn.failure = failed ? { part, separate: progress } : null
      }
      if (!body && !failed) {
        if (firstStep) byIndex.set(i, firstStep)
        continue
      }
      if (!body) turn.parts.push(part)
    } else turn.parts.push(part)
    byIndex.set(i, part)
  }
  for (const t of turns) {
    t.live = live && t === turns.at(-1)
    const first = messages[t.start], last = messages[t.end]
    t.started = stamp(first)
    const end = finished.get(t.end) ?? stamp(last) + (duration(last || {}) || 0)
    if (end > t.started) t.elapsed = end - t.started
    else if (last) t.elapsed = duration(last)
    let group, total, section = t.priorCard, planOwner, answerBoundary
    const todoCalls = []
    function work(part) {
      if (!total) {
        const key = section ? `work:${section.index}:${section.key}` : 'work:'+t.start
        const resumed = section && section.card == null
        const started = resumed ? stamp(messages[part.index]) : t.started
        total = {key, header:true, total:true, index:part.index, members:[], calls:[],
          live:t.live, active:t.live, started, elapsed:resumed ? end - started : t.elapsed}
        planOwner = total
        t.hasWork = true
        rows.push(total)
      }
      part.parent = total
      total.members.push(part)
      if (part.publicSummary) total.summaryCount = (total.summaryCount || 0) + 1
      if (part.split === 'reply') total.replies = (total.replies || 0) + 1
      if (part.calls) total.calls.push(...part.calls)
    }
    for (const part of t.parts) {
      if (part.joined) continue
      // A background result may resume the assistant without another user
      // prompt. Never put that work back in a tray above an intervening reply.
      if (answerBoundary && (part.progress || part.step != null)) {
        if (total) {
          total.live = total.active = false
          total.elapsed = (finished.get(answerBoundary.index) ?? stamp(messages[answerBoundary.index])) - total.started
        }
        total = group = null
        section = answerBoundary
        answerBoundary = null
      }
      if (part.step == null) {
        group = null
        // A compaction ends the current execution panel, not the user turn.
        // Keep call/result matching, reply timing and navigation across the cut.
        if (part.card != null) {
          if (total) {
            total.beforeCompaction = true
            total.live = total.active = false
          }
          total = null
          section = part
          answerBoundary = null
        } else if (part.progress) work(part)
        else if (!human(messages[part.index])) answerBoundary = part
        if (part === t.final) part.timing = t
        rows.push(part)
        continue
      }
      const key = 'g:' + part.key.slice(2)
      const until = store.steps.get(part.step)
      const call = part.split && messages[part.index].content[part.split.block]
      part.live = until === Infinity
      part.active = until > now || !!store.pendingThoughtPaint?.has(part.step)
      // A live thought already has its own spinner and timer. Do not wrap it
      // in two more progress headers while waiting for a public summary.
      const insideAnswer = section?.card == null && section?.index === part.index
      if (thinkingStatus(call) && (insideAnswer || part.active || part === t.parts.at(-1) && !part.publicSummary)) {
        if (part.live && t.live) thinkingLive = true
        group = null
        rows.push(part)
        continue
      }
      // Keep the latest trigger accessible after folding. A newer summary or
      // turn completion must not cut short an earlier block's reading interval.
      if (part.publicSummary && (part === t.latestSummary || overrides.get(part.key)?.open)) {
        group = null
        rows.push(part)
        continue
      }
      // tool_execution_end may precede the journal's matching toolResult.
      if (call?.name?.endsWith('_chat') && !resultSlots.has(part.step)) {
        const result = store.tools.get(part.step)?.result
        if (result?.details?.ticket) indexChatReceipt(results, result, call)
      }
      part.agent = call?.type === 'toolCall' && ['task','subagent'].includes(call.name)
      work(part)
      // The agent card has its own expander inside the work section.
      if (part.agent || thinkingStatus(call)) {
        group = null
        rows.push(part)
        continue
      }
      if (!group || overrides.has(key) || group.members.at(-1).key === group.until) {
        group = { key, header:true, live:false, active:false, parent:total,
          members:[], calls:[], index:part.index, until:overrides.get(key)?.until,
          started:store.tools.get(part.step)?.started ?? stamp(messages[part.index]) }
        rows.push(group)
      }
      if (['todo','todo_write'].includes(call?.name)) todoCalls.push(part.step)
      part.group = group
      group.live ||= part.live
      group.active ||= part.active || (t.live && part === t.parts.at(-1))
      total.active ||= part.active
      group.members.push(part)
      if (part.calls) group.calls.push(...part.calls)
      rows.push(part)
    }
    // A compaction can close the last panel before another tool arrives.
    // Keep the checklist live until the user turn itself settles.
    if (todoCalls.length && planOwner) {
      planOwner.todoCalls = todoCalls
      planOwner.planLive = t.live
    }
  }
  for (const [id, index] of resultSlots) byIndex.set(index, calls.get(id))
  return { rows, users, results, byIndex, thinkingLive }
}

// Replayed text is common after a disconnect. Preserve the entire left side,
// including whitespace and incomplete Markdown, and only skip an exact overlap.
function stitch(left, right) {
  if (right.startsWith(left)) return right
  const min = 4
  if (right.length < min) return left + right
  const start = right.slice(0, min)
  let at = left.indexOf(start, Math.max(0, left.length - right.length))
  while (at !== -1) {
    if (right.startsWith(left.slice(at))) return left + right.slice(left.length - at)
    at = left.indexOf(start, at + 1)
  }
  return left + right
}

function resumedContent(m, split) {
  const content = []
  function append(message, from = 0) {
    let first = true
    const list = blocks(message)
    for (let i = from; i < list.length; i++) {
      const b = list[i]
      if (concealed(b) || (b.type !== 'image' && !(b.type === 'text' && b.text))) continue
      const last = content.at(-1)
      if (first && last?.type === 'text' && b.type === 'text') {
        content[content.length - 1] = { ...last, text: stitch(last.text, b.text) }
      } else content.push(b)
      first = false
    }
  }
  if (split.prefix) for (const { index, from } of split.prefix) append(split.messages[index], from)
  append(m)
  return content
}

export function displayed(m, split) {
  if (!split) return m
  if (split.pictures) {
    // Copy, search, navigation and the bubble share this view. Keep the raw
    // journal entry intact for rewind, forking and native attachment replay.
    const pictures = split.pictures
    let content = m.content
    if (typeof content === 'string') content = imagePathText(content, pictures)
    else if (Array.isArray(content)) {
      const index = content.findLastIndex(b => b.type === 'text' && b.text)
      if (index >= 0) {
        const block = content[index], text = imagePathText(block.text, pictures)
        if (text !== block.text) {
          content = content.slice()
          content[index] = { ...block, text }
        }
      }
    }
    return { ...m, content, mentionImages: pictures }
  }
  if (split.files) return { ...m, role: 'fileMention', files: split.files }
  if (split === 'reply') return { ...m, content: typeof m.details?.message === 'string' && m.details.message.trim() ? m.details.message : messageText(m) }
  if (split === 'notice') return { ...m, role: 'custom', customType: 'async-result', content: noticeBody(m) }
  if (split === 'answer') return { ...m, content: blocks(m).filter(answerBlock) }
  if (split.from != null) {
    const segment = { ...m, content: blocks(m).slice(split.from, split.to).filter(answerBlock) }
    if (split.to != null) {
      delete segment.stopReason
      delete segment.errorMessage
    }
    if (!split.recovered && !split.kept) return segment
    m = segment
  }
  if (split.prefix || split.recovered || split.kept) {
    const answer = { ...m, content: resumedContent(m, split) }
    if (split.kept) answer.keptError = m.errorMessage || '本次请求出错'
    else answer.recoveryCount = (split.prefix?.length ?? 0) + (split.recovered ? 1 : 0)
    if (split.recovered || split.kept) {
      delete answer.errorMessage
      delete answer.stopReason
    } else if (m.errorMessage || m.stopReason === 'error' || m.stopReason === 'aborted') {
      const errors = split.prefix.map(({ index }) => split.messages[index].errorMessage)
      errors.push(m.errorMessage)
      answer.errorMessage = [...new Set(errors.filter(Boolean))].join('\n')
    }
    return answer
  }
  const {role, model, api, hidden, display, redacted} = m
  return { role, model, api, hidden, display, redacted, content: [m.content[split.block]] }
}

export function preview(m) {
  return messageText(m).trim().replace(/\s+/g, ' ').slice(0, 140) || m.errorMessage || m.toolName || blocks(m).find(b => b.type === 'toolCall')?.name || (m.mentionImages?.length || blocks(m).some(b => b.type === 'image') ? '图片' : '思考摘要')
}

export function outline(rows, messages) {
  const entries = []
  let number = 0
  function addHeadings(key, m) {
    for (const h of headings(messageText(m))) entries.push({ key, ...h })
  }
  // Deferred messages have stable indices but no body rows. Consume all rows
  // at each index together so split answers keep their own heading numbers.
  let next = 0
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m?.deferred && m.turn && human(m)) {
      entries.push({ key: `m:${i}`, text: messageText(m).trim() || '提问', number: ++number })
    } else if (m?.deferred && m.role === 'assistant') {
      // Block 0 denotes the first body, even if only later bodies have headings.
      for (const { text, heading, block } of m.headings ?? []) {
        entries.push({ key: block ? `m:${i}:${block}` : `m:${i}`, heading, text })
      }
    }
    while (rows[next]?.index === i) {
      const row = rows[next++]
      if (!m || m.deferred || row.header || row.card != null || row.step != null || row.progress) continue
      const message = displayed(m, row.split)
      if (human(message)) entries.push({ key: row.key, text: preview(message), number: ++number })
      if (message.role === 'assistant') addHeadings(row.key, message)
    }
  }
  return entries
}

export function stageTimes(m, calls, store, results) {
  const text = []
  if (Number.isFinite(m.ttft)) text.push(`首字 ${elapsed(m.ttft)}`)
  if (Number.isFinite(duration(m))) text.push(`用时 ${elapsed(duration(m))}`)
  if (calls) for (const id of calls) {
    const tool = store.tools.get(id), result = results.get(id)
    const ms = tool?.elapsed ?? result?.durationMs ?? result?.details?.durationMs
    if (Number.isFinite(ms)) text.push(`${tool?.toolName || result?.toolName || '工具'} ${elapsed(ms)}`)
  }
  return text.join(' · ')
}
