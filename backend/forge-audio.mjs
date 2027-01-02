import { randomUUID } from 'node:crypto'

// FOMP checks individual recordings. Enforce the same limits across the whole
// batch, including parallel tools, file mentions and native video outputs.
const maxBytes = 50 * 1024 * 1024
const maxSeconds = 20 * 60
const batches = new Map()
const expired = '历史音频未随本次请求重复发送。这是历史占位，不表示当时读取失败。沿用已记录的听感，需要复听时再读取原文件。'
const excess = '本批音频已超出合计限制，此段未发送。请在下一次调用中单独或分段读取。'
const text = value => ({type:'text',text:value})

export function transientAudio(ctx, audio) {
  const sid = ctx.sessionManager.getSessionId()
  const { data, type, ...info } = audio
  const bytes = data.length + `data:${audio.mimeType};base64,`.length
  // If probing failed, only admit this recording on its own.
  const seconds = audio.durationSeconds > 0 ? audio.durationSeconds : maxSeconds
  let batch = batches.get(sid)
  if (bytes + (batch?.bytes || 0) > maxBytes || seconds + (batch?.seconds || 0) > maxSeconds)
    return {...info,forgeAudio:'',omitted:excess}
  if (!batch) {
    batch = {bytes:0,seconds:0,items:new Map()}
    batches.set(sid,batch)
  }
  const forgeAudio = randomUUID()
  batch.items.set(forgeAudio,audio)
  batch.bytes += bytes
  batch.seconds += seconds
  return {...info,forgeAudio}
}

export function restoreAudio(ctx, reference) {
  return batches.get(ctx.sessionManager.getSessionId())?.items.get(reference.forgeAudio)
}

export function clearAudio(ctx) {
  batches.delete(ctx.sessionManager.getSessionId())
}

// Native video_read puts its audio outside content. Strip it at the tool
// boundary, before the runner can publish the result or journal a data URL.
export function transientVideoResult(session, result) {
  const output = result.providerMetadata?.output
  if (!output?.audio) return result
  const {audio_url:url,start_seconds} = output.audio
  const split = url.indexOf(';base64,')
  const ref = transientAudio(session,{type:'audio',mimeType:url.slice(5,split),data:url.slice(split+8),
    durationSeconds:result.details.endSeconds - start_seconds})
  const {audio,...rest} = output
  return {...result, details:{...result.details,forgeVideoAudio:{...ref,start_seconds}},
    providerMetadata:{...result.providerMetadata,output:rest.frames ? rest : ref.omitted || expired}}
}

function storeResult({content,details,input},ctx) {
  if (!Array.isArray(content) || !content.some(part=>part.type==='audio')) return
  const refs = []
  const blocks = content.map((block,index)=>{
    if (block.type !== 'audio') return block
    const seconds = input?.end_seconds - input?.start_seconds
    const ref = transientAudio(ctx,seconds > 0 && !block.durationSeconds ? {...block,durationSeconds:seconds} : block)
    refs.push({...ref,index})
    return text(ref.omitted || '已提取音频，仅供紧随本次读取的请求使用。会话未保存原声。')
  })
  return {content:blocks,details:{...details,forgeAudioRefs:refs}}
}

function projectResult(message,ctx) {
  const refs = message.details?.forgeAudioRefs
  const native = message.details?.forgeVideoAudio
  const metadata = message.providerMetadata
  let next = message
  if (metadata?.type === 'video_read' && (native || metadata.output?.audio)) {
    const frames = metadata.output?.frames
    const audio = native && restoreAudio(ctx,native)
    let output = frames ? {frames} : native?.omitted || expired
    if (audio) {
      // FOMP's native tool ID pairs the wire call_id with the response item ID.
      const batch = batches.get(ctx.sessionManager.getSessionId())
      if (message.toolCallId) (batch.videoCalls ??= new Set()).add(message.toolCallId.split('|',1)[0])
      output = { ...frames && {frames},audio:{start_seconds:native.start_seconds,
        audio_url:`data:${audio.mimeType};base64,${audio.data}`} }
    }
    next = {...message,providerMetadata:{...metadata,output}}
  }
  if (!Array.isArray(message.content)) return next
  let content
  // Unmarked audio is from an older journal. Never reopen paths or resolve
  // stale blob references to reconstruct a prior tool's output.
  for (const [index,part] of message.content.entries()) {
    if (part.type !== 'audio') continue
    content ??= message.content.slice()
    content[index] = text(expired)
  }
  if (Array.isArray(refs)) for (const ref of refs) {
    // FOMP may project an already projected batch again before dispatch.
    if (!['text','audio'].includes(message.content[ref.index]?.type)) continue
    content ??= message.content.slice()
    content[ref.index] = restoreAudio(ctx,ref) || text(ref.omitted || expired)
  }
  return content ? {...next,content} : next
}

export function registerAudio(pi) {
  pi.on('tool_result',storeResult)
  pi.on('context',({messages},ctx)=>{
    let next
    for (const [index,message] of messages.entries()) {
      if (message.role !== 'toolResult' && message.role !== 'user' && message.role !== 'custom') continue
      const projected = projectResult(message,ctx)
      if (projected === message) continue
      next ??= messages.slice()
      next[index] = projected
    }
    if (next) return {messages:next}
  })
  // Responses can reuse a serialized native output even after projectResult
  // expired its audio. Keep cached frames, but only send audio for live calls.
  pi.on('before_provider_request', ({payload},ctx)=>{
    if (!ctx.model?.compat?.supportsVideoRead || !Array.isArray(payload?.input)) return
    const live = batches.get(ctx.sessionManager.getSessionId())?.videoCalls
    let input
    for (const [index,item] of payload.input.entries()) {
      if (item.type !== 'video_read_call_output' || !item.output?.audio || live?.has(item.call_id)) continue
      input ??= payload.input.slice()
      input[index] = {...item,output:item.output.frames ? {frames:item.output.frames} : expired}
    }
    if (input) return {...payload,input}
  })
  // Context can be projected more than once while preparing a single request.
  // The assistant response, not the first projection, consumes its input.
  pi.on('message_end',({message},ctx)=>{if (message.role==='assistant') clearAudio(ctx)})
  pi.on('agent_end',(_,ctx)=>clearAudio(ctx))
  pi.on('session_shutdown',(_,ctx)=>clearAudio(ctx))
}
