import { clearAudio } from './forge-audio.mjs'

const rejection = /\baudio_too_large\b|\bcombined audio input is too large\b/i
const inline = part => part?.type === 'input_audio' && (part.audio_url || part.input_audio?.data)
const audioMessage = item => Array.isArray(item.content) && item.content.some(inline)
const videoAudio = item => item.type === 'video_read_call_output' && item.output?.audio?.audio_url

// FOMP serializes Responses params directly for transport and under `body`
// for its rejected-request dump. Keep the wire payload intact and redact only
// the latter, before Bun.write. Use `this` so later payload edits survive.
function serialize(key) {
  if (key !== 'body') return this
  const input = this.input.map(item => {
    if (videoAudio(item)) return {...item,output:{...item.output,audio:{...item.output.audio,audio_url:'[redacted]'}}}
    if (!audioMessage(item)) return item
    return {...item,content:item.content.map(part => inline(part) ? {type:'input_audio',audio_url:'[redacted]'} : part)}
  })
  return {...this,input}
}

export function registerAudioRecovery(pi, guardCalls) {
  let sent, attempted = false
  pi.on('message_start', ({message},ctx) => {
    if (ctx.agent.kind === 'main' && (message.role === 'user' && message.attribution !== 'agent' ||
        message.role === 'custom' && message.customType === 'forge-contact')) {
      sent = undefined
      attempted = false
    }
  })
  pi.on('before_provider_request', ({payload},ctx) => {
    const audio = Array.isArray(payload?.input) && payload.input.some(item => audioMessage(item) || videoAudio(item))
    if (ctx.agent.kind === 'main') sent = audio ? ctx.sessionManager.getSessionId() : undefined
    if (audio) return {...payload,toJSON:serialize}
  })
  // The native stop hook runs after provider retries and queued work, and
  // FOMP cancels its hidden continuation when the prompt generation changes.
  pi.on('session_stop', (event,ctx) => {
    const message = event.last_assistant_message
    if (!sent || sent !== event.session_id || sent !== ctx.sessionManager.getSessionId() || attempted ||
        event.stop_hook_active || event.signal.aborted || ctx.hasPendingMessages() ||
        message?.role !== 'assistant' || message.stopReason !== 'error' || message.content.length ||
        message.model !== ctx.model?.id || message.provider !== ctx.model?.provider ||
        !rejection.test(message.errorMessage)) return
    sent = undefined
    attempted = true
    clearAudio(ctx)
    guardCalls()
    return {continue:true,additionalContext:'服务端拒绝了本次请求，原因是音频合计过大。本次续接已移除原声。请沿用已有结果，不重复执行已完成的操作。需要实听时按需分段读取，勿假定已听到被拒绝的音频。'}
  })
}
