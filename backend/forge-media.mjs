import { createHash } from 'node:crypto'
import { pathOnlyHeader } from '../src/attachmentPaths.mjs'

const key = path => path.replaceAll('\\', '/').toLowerCase()
const fingerprint = data => createHash('sha256').update(data).digest('hex')

// 19.6 expands mentions for an idle prompt before agent_start. Queued prompts
// are prepared inside the current run. Snapshot only explicit input at delivery,
// so withdrawn items and historical text can never trigger a filesystem read.
function registerQueuedFiles(pi) {
  let running = false
  const inputs = new Set()
  pi.on('agent_start', () => { running = true })
  const clear = () => { running = false; inputs.clear() }
  pi.on('agent_end', clear)
  pi.on('session_shutdown', clear)
  pi.on('input', ({text}, ctx) => {
    if (ctx.agent.kind === 'main' && !ctx.isIdle() && text?.includes('@')) inputs.add(text)
  })
  pi.on('before_agent_start', async ({prompt}, ctx) => {
    if (!running || ctx.agent.kind !== 'main' || !prompt?.includes('@') || !inputs.size) return
    const {extractFileMentions, generateFileMentionMessages} = await import('@oh-my-pi/pi-coding-agent/utils/file-mentions')
    const requested = new Set()
    for (const text of inputs) {
      if (prompt === text || (`\n\n${prompt}\n\n`).includes(`\n\n${text}\n\n`)) {
        for (const path of extractFileMentions(text)) requested.add(path)
      }
    }
    if (!requested.size) return
    const {persistSessionMediaFile} = await import('@oh-my-pi/pi-coding-agent/utils/media-file')
    const [mention] = await generateFileMentionMessages([...requested], ctx.cwd, {
      keepMediaFile: (path, kind) => persistSessionMediaFile(path, kind, ctx.sessionManager),
      signal: ctx.signal
    })
    if (!mention) return
    // Hook messages are journalled as custom entries. Restore the native role
    // only for context conversion, keeping a single snapshot across retries.
    return {message: {customType:'forge-file-mention', display:true, attribution:'user',
      content:mention.files.map(f => f.path).join('\n'), details:{files:mention.files}}}
  })
}

// OMP's @file route stores previews under fileMention, whereas the CLI also
// uses custom messages. Only remove a matching grid if another extension has
// actually supplied a native video for that file in this very request.
export function registerMedia(pi) {
  registerQueuedFiles(pi)
  const previews = new Map()
  pi.on('context', ({ messages }) => {
    previews.clear()
    let next
    for (const [index, original] of messages.entries()) {
      let message = original
      if (original.role === 'custom' && original.customType === 'forge-file-mention' && Array.isArray(original.details?.files)) {
        next ??= messages.slice()
        message = next[index] = {role:'fileMention', timestamp:original.timestamp, files:original.details.files}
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
