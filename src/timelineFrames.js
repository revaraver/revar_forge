import { messageText } from './ompMessage.js'
import { processKey, visible, sameBlockLayout } from './timelineModel.js'
import { trackStep, trackThinking } from './stepTiming.js'

const jobTools = new Set(['bash', 'shell', 'exec', 'eval', 'task', 'powershell', 'terminal'])

function updateSteps(store, frame, index, old) {
  const { message } = frame
  const ended = frame.type === 'message_end'
  if (message.role === 'toolResult') {
    const key = message.toolCallId ?? `m:${index}`
    if (store.tools.get(key)?.running !== false) trackStep(store, key, !ended)
    return
  }
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return
  message.content.forEach((block, i) => {
    const key = processKey(block, index, i, message)
    if (key == null) return
    const previous = old?.content?.[i]
    if (block.type === 'toolCall') {
      if (previous?.id !== block.id && !store.tools.has(key)) trackStep(store, key, true)
      if (ended && ['aborted', 'error'].includes(message.stopReason)) trackStep(store, key, false)
      return
    }
    trackThinking(store, key, frame, i, old)
  })
}

// The caller resolves the storage slot (main RPC or subagent journal). All
// frame timing, layout invalidation and rendering data use the same path.
export function applyMessageFrame(store, frame, index) {
  const { message } = frame
  const old = store.messages[index]
  const blockChange = message.role === 'assistant' && (Array.isArray(message.content)
    ? !Array.isArray(old?.content) || old.content.length !== message.content.length || message.content.some((b, i) => !sameBlockLayout(old.content[i], b, old, message, i))
    : Array.isArray(old?.content) || !!messageText(message) !== !!messageText(old))
  if (visible(message)) updateSteps(store, frame, index, old)
  if (frame.type !== 'message_update' || blockChange || visible(old) !== visible(message)) store.structure++
  store.messages[index] = message
}

export function updateTool(store, f) {
  const id = f.toolCallId
  if (!id) return
  const tool = store.tools.get(id) || {}
  const next = { ...tool, toolName: f.toolName || tool.toolName, running: f.type !== 'tool_execution_end' }
  if (tool.running === false && f.type !== 'tool_execution_start' && f.type !== 'tool_execution_end') return
  if (f.type === 'tool_execution_start' || (!tool.started && next.running)) next.started = Date.now()
  if (typeof f.intent === 'string' && f.intent.trim()) next.intent = f.intent.trim()
  if (f.args) {
    const keepIntent = next.intent || tool.args?.i || tool.args?.toolSummary
    next.args = keepIntent && f.args.i === undefined && f.args.toolSummary === undefined
      ? { ...f.args, i: keepIntent }
      : f.args
  }
  if (jobTools.has(next.toolName)) next.jobId = id
  if (f.partialResult) next.partialResult = f.partialResult
  if (f.type === 'tool_stream_update') {
    const chunk = f.delta ?? f.chunk ?? f.text
    const text = typeof chunk === 'string' ? chunk : chunk?.text || chunk?.delta || ''
    next.stream = ((next.stream || '') + text).slice(-256 * 1024)
  }
  if (!next.running) {
    next.elapsed = f.durationMs ?? (next.started && Date.now() - next.started)
    next.result = f.result
    next.isError = f.isError
    if (messageText(next.result)) {
      delete next.partialResult
      delete next.stream
    }
  }
  trackStep(store, id, next.running)
  store.tools.set(id, next)
}
