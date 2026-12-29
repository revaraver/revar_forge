import { createHash } from 'node:crypto'
import { audioPaths, mediaKind, pathOnlyHeader, videoPaths } from '../src/attachmentPaths.mjs'
import { transientAudio, restoreAudio } from './forge-audio.mjs'
import { bindVideoTools, registerVideo, videoContext } from './forge-video.mjs'
import { bindChatTasks } from './chat-task.ts'
import { BUILTIN_TOOLS, HIDDEN_TOOLS } from '@oh-my-pi/pi-coding-agent/tools/registry'

bindVideoTools({BUILTIN_TOOLS, HIDDEN_TOOLS})
bindChatTasks(BUILTIN_TOOLS)

const key = path => path.replaceAll('\\', '/').toLowerCase()
const fingerprint = data => createHash('sha256').update(data).digest('hex')

// 19.6 expands mentions for an idle prompt before agent_start. Queued prompts
// are prepared inside the current run. Snapshot only explicit input at delivery,
// so withdrawn items and historical text can never trigger a filesystem read.
function registerInputFiles(pi) {
  const inputs = new Map()
  let prepared, detach
  const clear = () => { inputs.clear(); prepared = undefined }
  pi.on('agent_end', clear)
  pi.on('session_shutdown', () => { clear(); detach?.() })
  pi.on('message_end', ({message}) => { if (message.role === 'assistant') prepared = undefined })
  function capture(text, ctx, extractFileMentions) {
    prepared = undefined
    const media = audioPaths(text)
    media.push(...videoPaths(text))
    let prompt = text
    if (text.includes('@')) {
      // Match OMP's token boundaries without consuming a neighbouring quote.
      // Only intercept media whose original would otherwise be copied.
      prompt = text.replace(/@("[^"]+"|'[^']+'|[^\s@]+)/g, (match, token, offset) => {
        if (offset && !/[\s([{<"'`]/.test(text[offset - 1])) return match
        const path = extractFileMentions(match)[0]
        const kind = mediaKind(path)
        if (kind !== 'audio' && kind !== 'video') return match
        media.push(path)
        return token
      })
    }
    const queuedMentions = !ctx.isIdle() && prompt.includes('@')
    if (media.length || queuedMentions) inputs.set(prompt, { media, queuedMentions })
    return prompt
  }
  pi.on('input', async ({text}, ctx) => {
    if (ctx.agent.kind !== 'main' || !text) return
    const extract = text.includes('@') && (await import('@oh-my-pi/pi-coding-agent/utils/file-mentions')).extractFileMentions
    const prompt = capture(text, ctx, extract)
    if (prompt !== text) return { text: prompt }
  })
  // Task assignments and steps call AgentSession.prompt directly, bypassing
  // RPC input. Intercept this child's own session before native @ expansion.
  pi.on('session_start', async (_, ctx) => {
    if (ctx.agent.kind !== 'sub') return
    const child = pi.pi.AgentRegistry.global().get(ctx.agent.id)?.session
    if (child?.sessionManager !== ctx.sessionManager) return
    const {extractFileMentions} = await import('@oh-my-pi/pi-coding-agent/utils/file-mentions')
    const prompt = child.prompt
    const wrapped = (text, options) => prompt.call(child, capture(text, ctx, extractFileMentions), options)
    child.prompt = wrapped
    detach = () => { if (child.prompt === wrapped) child.prompt = prompt }
  })
  pi.on('before_agent_start', async ({prompt}, ctx) => {
    if (!prompt) return
    // Changing active tools can restart preparation for the same submission.
    if (prepared?.prompt === prompt) return prepared.result
    if (!inputs.size) return
    const {extractFileMentions, generateFileMentionMessages} = await import('@oh-my-pi/pi-coding-agent/utils/file-mentions')
    const requested = new Set()
    for (const [text, { media, queuedMentions }] of inputs) {
      if (prompt !== text && !(`\n\n${prompt}\n\n`).includes(`\n\n${text}\n\n`)) continue
      inputs.delete(text)
      for (const path of media) requested.add(path)
      if (queuedMentions) for (const path of extractFileMentions(text)) requested.add(path)
    }
    // Omit keepMediaFile for both audio and video. Process one at a time so
    // even large batches never retain rejected recordings until the end.
    const files = []
    for (const path of requested) {
      const [mention] = await generateFileMentionMessages([path], ctx.cwd, {signal:ctx.signal})
      if (ctx.signal?.aborted) return
      if (!mention) {
        if (mediaKind(path) === 'audio') files.push({path, skippedReason:'binary', content:'无法读取音频原文件，请检查路径后重新附加。'})
        continue
      }
      for (const file of mention.files) {
        if (file.audio) file.audio = transientAudio(ctx, file.audio)
        files.push(file)
      }
    }
    if (!files.length) return
    // Hook messages are journalled as custom entries. Restore the native role
    // only for context conversion, keeping a single snapshot across retries.
    const result = {message: {customType:'forge-file-mention', display:true, attribution:ctx.agent.kind === 'sub' ? 'agent' : 'user',
      content:files.map(f => f.path).join('\n'), details:{files}}}
    prepared = {prompt,result}
    return result
  })
}

// Only an active, in-memory reference can supply bytes. Old native and Forge
// entries can contain inline audio or blob references. Never replay either.
function projectAudio(message, ctx) {
  let files
  for (const [index, file] of message.files.entries()) {
    if (!file.audio) continue
    const {audio, ...entry} = file
    const restored = audio.forgeAudio && restoreAudio(ctx, audio)
    if (restored) entry.audio = {...restored,forgeAudio:audio.forgeAudio}
    else {
      const reason = audio.omitted || '历史附件仅保留引用，本次未附带原声。此提示不表示当时读取失败。'
      entry.content = file.content ? `${file.content}\n${reason}` : reason
    }
    files ??= message.files.slice()
    files[index] = entry
  }
  return files ? {...message, files} : message
}

// OMP's @file route stores previews under fileMention, whereas the CLI also
// uses custom messages. Only remove a matching grid if another extension has
// actually supplied a native video for that file in this very request.
export function registerMedia(pi,discover) {
  registerInputFiles(pi)
  const prepareMedia = registerVideo(pi,discover)
  const previews = new Map()
  pi.on('context', ({ messages }, ctx) => {
    previews.clear()
    const prepare = videoContext(ctx)
    let next
    for (const [index, original] of messages.entries()) {
      let message = original
      if (original.role === 'custom' && original.customType === 'forge-file-mention' && Array.isArray(original.details?.files)) {
        message = {role:'fileMention', timestamp:original.timestamp, files:original.details.files}
      }
      if (message.role === 'fileMention') message = projectAudio(message, ctx)
      message = prepare(message)
      if (message !== original) {
        next ??= messages.slice()
        next[index] = message
      }
      if (message.role !== 'fileMention') continue
      for (const f of message.files) {
        const data = f.video?.preview?.data
        if (data && f.path) previews.set(key(f.path), fingerprint(data))
      }
    }
    if (next) return {messages:next}
  })
  pi.on('before_provider_request', ({payload}) => {
    if (!Array.isArray(payload?.messages)) return
    // Strata scans even plain Windows paths. Respect the explicit path-only
    // option and keep any later, genuine reference to the same video intact.
    const native = new Set(), withheld = new Map()
    let changed = false
    const filtered = payload.messages.map(message => {
      if (message.role !== 'user' || !Array.isArray(message.content)) return message
      const videos = message.content.filter(p => typeof p?.video_url?.url === 'string')
      if (!videos.length && !withheld.size) return message
      const paths = new Set(), explicit = new Set()
      for (const part of message.content) {
        if (typeof part?.text !== 'string') continue
        for (const [, path] of part.text.matchAll(/@"([^"\r\n]+)"/g)) explicit.add(key(path))
        for (const path of videoPaths(part.text)) explicit.add(key(path))
        for (const [, path] of part.text.matchAll(/<file path="([^"]+)">/g)) explicit.add(key(path))
        const section = part.text.split(pathOnlyHeader + '\n')
        if (section.length > 1) for (const path of section.at(-1).split('\n')) paths.add(key(path.trim()))
      }
      const omit = new Set(), add = []
      for (const part of videos) {
        const path = key(part.video_url.url)
        if (paths.has(path) && !explicit.has(path)) {
          omit.add(part)
          withheld.set(path, part)
        } else native.add(path)
      }
      for (const path of explicit) {
        if (withheld.has(path) && !native.has(path)) {
          add.push(withheld.get(path))
          native.add(path)
          withheld.delete(path)
        }
      }
      if (!omit.size && !add.length) return message
      changed = true
      return {...message, content:[...add, ...message.content.filter(p => !omit.has(p))]}
    })
    if (!native.size || !previews.size) return changed ? {...payload, messages:filtered} : undefined
    const messages = filtered.map(message => {
      if (message.role !== 'user' || !Array.isArray(message.content)) return message
      const drop = new Set()
      for (const part of message.content) {
        if (typeof part?.text !== 'string' || !part.text.includes('Preview grid:')) continue
        for (const [, path] of part.text.matchAll(/<file path="([^"]+)">/g)) {
          if (native.has(key(path)) && previews.has(key(path))) drop.add(previews.get(key(path)))
        }
      }
      if (!drop.size) return message
      const content = message.content.filter(part => {
        const url = part?.image_url?.url
        if (typeof url !== 'string' || !url.startsWith('data:image/')) return true
        return !drop.delete(fingerprint(url.slice(url.indexOf(',') + 1)))
      })
      if (content.length === message.content.length) return message
      changed = true
      return { ...message, content }
    })
    if (changed) return { ...payload, messages }
  })
  return prepareMedia
}
