// The renderer observes messages directly. A journal can also hide the envelope.
export function visible(value) {
  return !value.hidden && !value.redacted && !value.private && !value.isPrivate && !value.synthetic &&
    value.display !== false && (value.visibility === undefined || value.visibility === 'public') &&
    (value.attribution === undefined || value.attribution === 'user')
}

function promptText(text) {
  return typeof text === 'string' && /\S/.test(text.replace(/<(system-reminder|system-notice)\b[^>]*>[\s\S]*?<\/\1>/g, ''))
}

export function isPrompt(message) {
  if (message?.role !== 'user' || !visible(message)) return false
  const { content } = message
  if (!Array.isArray(content)) return promptText(content)
  return content.some(block => block && visible(block) && (block.type === 'image' ||
    (block.type === 'text' && promptText(block.text))))
}

const progress = phase => phase === 'commentary' || phase === 'analysis'

export function isReply(message) {
  if (message?.role !== 'assistant' || !visible(message) || message.model === '<synthetic>' ||
      message.errorMessage || progress(message.phase) ||
      (message.stopReason !== undefined && message.stopReason !== 'stop' && message.stopReason !== 'end_turn')) return false
  const { content } = message
  if (typeof content === 'string') return /\S/.test(content)
  if (!Array.isArray(content)) return false
  let answer = false
  for (const block of content) {
    if (block?.type === 'toolCall') return false
    if (block?.type !== 'text' || !visible(block) || typeof block.text !== 'string' || !/\S/.test(block.text)) continue
    answer = !progress(block.phase) && !/"phase"\s*:\s*"(?:commentary|analysis)"/.test(block.textSignature)
  }
  return answer
}

function milliseconds(value) {
  if (typeof value === 'string' && value.trim()) value = Number.isFinite(+value) ? +value : Date.parse(value)
  return Number.isFinite(value) && value > 0 ? value : 0
}

// Visit the selected branch newest first. Keep the two edges separate even
// when a steering prompt and the answer to an earlier request overlap.
export function readMessageTime(clock, entry) {
  if (entry.type !== 'message' || !visible(entry)) return
  const m = entry.message
  if (!clock.lastPrompt && isPrompt(m)) clock.lastPrompt = milliseconds(m.timestamp) || milliseconds(entry.timestamp)
  else if (!clock.lastReply && !progress(entry.phase) && isReply(m)) {
    clock.lastReply = milliseconds(m.timestamp) || milliseconds(entry.timestamp)
  }
}

export function messageTimes({ lastPrompt, lastReply }) {
  return { lastPrompt, messageAt: Math.max(lastPrompt, lastReply) }
}
