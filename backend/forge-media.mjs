import { createHash } from 'node:crypto'
import { mediaKind, pathOnlyHeader, videoPaths } from '../src/attachmentPaths.mjs'
import { bindVideoTools, registerVideo, videoContext } from './forge-video.mjs'
import { BUILTIN_TOOLS, HIDDEN_TOOLS } from '@oh-my-pi/pi-coding-agent/tools/registry'

bindVideoTools({BUILTIN_TOOLS, HIDDEN_TOOLS})

const key = path => path.replaceAll('\\', '/').toLowerCase()
const fingerprint = data => createHash('sha256').update(data).digest('hex')

// 19.6 expands mentions for an idle prompt before agent_start. Queued prompts
// are prepared inside the current run. Snapshot only explicit input at delivery,
// so withdrawn items and historical text can never trigger a filesystem read.
function registerInputFiles(pi) {
  const inputs = new Map()
  let prepared
  const clear = () => { inputs.clear(); prepared = undefined }
  pi.on('agent_end', clear)
  pi.on('session_shutdown', clear)
  pi.on('input', async ({text}, ctx) => {
    if (ctx.agent.kind !== 'main' || !text) return
    prepared = undefined
    const videos = videoPaths(text)
    let prompt = text
    if (text.includes('@')) {
      // Intercept typed @video mentions before the built-in idle prompt handler
      // persists them. Leave ordinary @files and non-mention text untouched.
      const {extractFileMentions} = await import('@oh-my-pi/pi-coding-agent/utils/file-mentions')
      const mentioned = new Set(extractFileMentions(text).filter(path => mediaKind(path) === 'video'))
      if (mentioned.size) prompt = text.replace(/(^|[\s([{<"'`])@("[^"]+"|'[^']+'|[^\s@]+)/g, (match, prefix, token) => {
        const path = extractFileMentions('@' + token)[0]
        if (!mentioned.has(path)) return match
        videos.push(path)
        return prefix + token
      })
    }
    const queuedMentions = !ctx.isIdle() && prompt.includes('@')
    if (videos.length || queuedMentions) inputs.set(prompt, { videos, queuedMentions })
    if (prompt !== text) return { text: prompt }
  })
  pi.on('before_agent_start', async ({prompt}, ctx) => {
    if (ctx.agent.kind !== 'main' || !prompt) return
    // Changing active tools can restart preparation for the same submission.
    if (prepared?.prompt === prompt) return prepared.result
    if (!inputs.size) return
    const {extractFileMentions, generateFileMentionMessages} = await import('@oh-my-pi/pi-coding-agent/utils/file-mentions')
    const requested = new Set()
    for (const [text, { videos, queuedMentions }] of inputs) {
      if (prompt !== text && !(`\n\n${prompt}\n\n`).includes(`\n\n${text}\n\n`)) continue
      inputs.delete(text)
      for (const path of videos) requested.add(path)
      if (queuedMentions) for (const path of extractFileMentions(text)) requested.add(path)
    }
    if (!requested.size) return
    const {persistSessionMediaFile} = await import('@oh-my-pi/pi-coding-agent/utils/media-file')
    const [mention] = await generateFileMentionMessages([...requested], ctx.cwd, {
      keepMediaFile: (path, kind) => mediaKind(path) === 'video' ? undefined : persistSessionMediaFile(path, kind, ctx.sessionManager),
      signal: ctx.signal
    })
    if (!mention) return
    // Hook messages are journalled as custom entries. Restore the native role
    // only for context conversion, keeping a single snapshot across retries.
    const result = {message: {customType:'forge-file-mention', display:true, attribution:'user',
      content:mention.files.map(f => f.path).join('\n'), details:{files:mention.files}}}
    prepared = {prompt,result}
    return result
  })
}

// OMP's @file route stores previews under fileMention, whereas the CLI also
// uses custom messages. Only remove a matching grid if another extension has
// actually supplied a native video for that file in this very request.
export function registerMedia(pi,discover) {
  registerInputFiles(pi)
  registerVideo(pi,discover)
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
}
