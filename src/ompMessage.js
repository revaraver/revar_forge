// One interpretation of OMP message blocks for live frames and saved history.
const canDisplay = value => !value?.redacted && !value?.hidden && value?.display !== false

// Keep OMP's agent-facing XML in the journal. Search, copy and display use
// the public notes from the same batch, including named WATCHDOG reviewers.
function advisorText(message) {
  const notes = message.details?.notes
  if (!Array.isArray(notes) || !notes.length || !notes.every(n => typeof n?.note === 'string' && n.note.trim())) return
  return notes.map(n => {
    const name = typeof n.advisor === 'string' && n.advisor ? ` ${n.advisor}` : ''
    const level = n.severity === 'blocker' ? '阻断问题' : n.severity === 'concern' ? '重要问题' : '建议'
    return `顾问${name} · ${level}\n${n.note}`
  }).join('\n\n')
}

function joinTextBlocks(list) {
  let out = '', prevRecovered = false
  for (const block of list) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    if (out) out += (prevRecovered || block.recovered) ? '' : '\n'
    out += block.text
    prevRecovered = !!block.recovered
  }
  return out
}

function hasFinalAnswerPhase(sig) {
  return typeof sig === 'string' && /"phase"\s*:\s*"final_answer"/.test(sig)
}

// OMP's in-band markup healers (e.g. DeepSeekInbandScanner) can mistake a literal
// `<think>` inside visible Markdown prose for a reasoning delimiter, emitting an
// unsigned, non-summary thinking block mid-answer. Recover those blocks into text
// while leaving real private or summary thinking blocks untouched.
export function isSwallowedText(message, index, allowEmpty = false) {
  if (message?.role !== 'assistant' || !canDisplay(message) || !Array.isArray(message.content)) return false
  const block = message.content[index]
  if (!thinkingStatus(block) || block.summary !== undefined || block.thinkingSignature != null) return false
  if (typeof block.thinking !== 'string' || (!allowEmpty && !block.thinking.length)) return false

  let prevText = null
  for (let i = index - 1; i >= 0; i--) {
    const item = message.content[i]
    if (item?.type === 'toolCall') break
    if (item?.type === 'text' && canDisplay(item) && item.text && /\S/.test(item.text)) {
      prevText = item
      break
    }
  }
  if (!prevText) return false

  if (hasFinalAnswerPhase(prevText.textSignature)) return true

  if (typeof prevText.textSignature === 'string' && prevText.textSignature) {
    for (let i = index + 1; i < message.content.length; i++) {
      const item = message.content[i]
      if (item?.type === 'toolCall') break
      if (item?.type === 'text' && canDisplay(item) && item.textSignature === prevText.textSignature) return true
    }
  }

  for (let i = 0; i < index; i++) {
    const item = message.content[i]
    if (item?.type === 'thinking' && (item.summary !== undefined || item.thinkingSignature != null)) return true
  }

  return false
}

export function messageText(message) {
  if (typeof message === 'string') return message
  if (message?.role === 'custom' && message.customType === 'advisor' && canDisplay(message)) {
    const text = advisorText(message)
    if (text) return text
  }
  if (typeof message?.content === 'string') return message.content
  if (Array.isArray(message?.content)) return joinTextBlocks(blocks(message))
  return message?.text || message?.summary || message?.output || ''
}
export function isNarration(b) {
  return b.type === 'thinking' && b.narration === true && canDisplay(b) && typeof b.thinking === 'string'
}
export function blocks(message) {
  if (!Array.isArray(message.content) || (message.role === 'custom' && message.customType === 'advisor')) {
    return [{ type: 'text', text: messageText(message) }]
  }
  if (!canDisplay(message)) return message.content
  const needsMap = message.content.some((b, i) => isNarration(b) || isSwallowedText(message, i))
  return needsMap
    ? message.content.map((b, i) => isNarration(b)
        ? { type: 'text', text: b.thinking }
        : isSwallowedText(message, i)
          ? { type: 'text', text: b.thinking, recovered: true }
          : b)
    : message.content
}
export function thinkingStatus(block) {
  return block?.type === 'thinking' && canDisplay(block) && !block.narration
}
export function publicThinking(block) {
  return thinkingStatus(block) && block.summary === true && typeof block.thinking === 'string' ? block.thinking : ''
}
export function thinkingText(message, block) {
  if (!canDisplay(message) || !thinkingStatus(block)) return ''
  if (block.summary === true) return publicThinking(block)
  if (message?.role !== 'assistant' || typeof block.thinking !== 'string') return ''
  return block.thinking
}
export function toolText(execution, result) {
  return (execution?.running && !result && execution.stream) || messageText(result) || messageText(execution?.result) || execution?.stream || messageText(execution?.partialResult)
}
