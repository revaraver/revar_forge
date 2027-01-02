import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { mediaKind } from '../src/attachmentPaths.mjs'
import { astraVideo } from './responses-compat.mjs'
import { transientVideoResult } from './forge-audio.mjs'
import { audioTool, registerAudioRead } from './forge-audio-read.mjs'

const tool = 'forge_video_read'
const noAudio = '当前模型通道未声明支持音频输入，无法读取原声。请使用 frames 查看画面。'

// Only grant access to videos in the current model context. Rebuild on every
// request, including after branch changes, compaction and worker restarts.
const sources = new WeakMap()

// OMP 19.6 passes the same ToolSession to its built-ins. Keep the official
// video_read executor and its byte accounting, adding Forge's custom entries
// to the ID resolver and disabling the original-file copy in bare read.
export function bindVideoTools({BUILTIN_TOOLS, HIDDEN_TOOLS}) {
  const read = BUILTIN_TOOLS.read, video = HIDDEN_TOOLS.video_read
  BUILTIN_TOOLS.read = session => {
    const keep = session.keepMediaFile
    session.keepMediaFile = (path, kind) => kind === 'audio' || kind === 'video' || mediaKind(path) === 'video' ? undefined : keep?.(path, kind)
    return read(session)
  }
  HIDDEN_TOOLS.video_read = session => {
    const resolve = session.resolveVideoAttachment
    session.resolveVideoAttachment = id => resolve?.(id) ?? sources.get(session.sessionManager)?.get(id)
    const instance = video(session)
    const execute = instance.execute.bind(instance)
    instance.execute = async (...args) => transientVideoResult(session,await execute(...args))
    return instance
  }
}

function mediaBlock(type, url) {
  const separator = url.indexOf(';base64,')
  return {type, mimeType:url.slice(5,separator), data:url.slice(separator+8)}
}

export function registerVideo(pi,discover) {
  registerAudioRead(pi)
  const z = pi.zod
  const dimensions = {width:z.number().int().positive(),height:z.number().int().positive()}
  const text = text => ({type:'text',text})
  pi.registerTool({
    name:tool, label:'读取视频片段', approval:'read', defaultInactive:true, loadMode:'essential', strict:false,
    description:'让模型直接看视频、听对话。使用当前会话的 video_id，只有路径时先用文件工具 read 打开视频取得 ID。所选片段会发给模型，仅本地处理时勿用。metadata 查时长、尺寸、帧率和音轨。动作 read 指定起止秒数和 modalities，听原声选 audio，看画面选 frames，可同时选。预览图无声。画面要指定 frames.fps，可按原图像素 crop 后缩放到 size。每段最多 120 秒、64 帧。音频只随当次请求发送，逐批记下听取结论，未发送的片段分批重读。',
    parameters:z.object({action:z.enum(['metadata','read']),video_id:z.string(),start_seconds:z.number().optional(),end_seconds:z.number().optional(),
      modalities:z.array(z.enum(['frames','audio'])).optional(),frames:z.object({fps:z.number().positive(),
        crop:z.object({x:z.number().int().nonnegative(),y:z.number().int().nonnegative(),...dimensions}).optional(),size:z.object(dimensions).optional()}).optional()}),
    async execute(_call, args, signal, _update, ctx) {
      if (ctx.agent.kind !== 'main' && !pi.getActiveTools().includes('read')) throw Error('当前会话未启用文件读取。')
      const path = astraVideo(ctx.model) && sources.get(ctx.sessionManager)?.get(args.video_id)
      if (!path) throw Error('未知 video_id。请使用当前会话中视频附件的 ID，只有路径时先用文件工具 read 打开视频取得 ID。')
      if (!existsSync(path)) throw Error('原视频已移动或删除，请重新拖入视频以更新路径。')
      const {probeVideoReadMetadata,executeVideoRead} = await import('@oh-my-pi/pi-coding-agent/utils/video-read')
      const details = {videoId:args.video_id,action:args.action}
      if (args.action === 'metadata') {
        const meta = await probeVideoReadMetadata(path,signal)
        if (typeof meta === 'string') throw Error(meta)
        return {content:[text(JSON.stringify(meta))],details}
      }
      const {start_seconds:startSeconds,end_seconds:endSeconds,modalities:requested=[]} = args
      // Some routes fill optional frame settings even for audio-only calls.
      const frames = requested.includes('frames') ? args.frames : undefined
      const skipAudio = requested.includes('audio') && !ctx.model.input.includes('audio')
      const modalities = skipAudio ? requested.filter(m=>m!=='audio') : requested
      if (skipAudio && !modalities.length) return {content:[text(noAudio)],details:{...details,frameCount:0,hasAudio:false}}
      const interval = endSeconds-startSeconds
      if (interval > 120 || interval * (frames?.fps || 0) > 64) throw Error('请分段读取，每次最多 120 秒、64 帧。')
      if (frames?.size && frames.size.width*frames.size.height > 4096*2160) throw Error('请缩小输出尺寸，最大为 4K。')
      const result = await executeVideoRead(path,{startSeconds,endSeconds,modalities,frames},{signal,remainingInlineBytes:32*1024*1024})
      if (typeof result === 'string') throw Error(result)
      const content = [text(`video_id=${args.video_id} ${startSeconds}–${endSeconds}s`)]
      for (const frame of result.frames || []) content.push(text(`${frame.timestamp_seconds}s`),mediaBlock('image',frame.image_url))
      if (result.audio) content.push(text(`Audio from ${result.audio.start_seconds}s`),mediaBlock('audio',result.audio.audio_url))
      else if (skipAudio) content.push(text(noAudio))
      else if (modalities.includes('audio')) content.push(text('此视频没有音轨。'))
      return {content,details:{...details,frameCount:result.frames?.length || 0,hasAudio:!!result.audio}}
    }
  })
  // Magpie writes only text/image to models.yml. Reuse the worker's cached
  // catalog and remember the original input for manual catalog refreshes.
  const inputs = new WeakMap()
  async function prepareMedia(ctx) {
    if (!['main','sub'].includes(ctx.agent.kind)) return
    const model = ctx.model
    const responses = ['openai-responses','openai-codex-responses','azure-openai-responses'].includes(model?.api)
    const enabled = astraVideo(model)
    if (responses && (model.provider === 'magpie' || enabled)) {
      if (!inputs.has(model)) inputs.set(model,model.input)
      const declared = model.provider === 'magpie' && (await discover(ctx)).get(model.id)?.modalities?.input
      const audio = Array.isArray(declared) ? declared.includes('audio') :
        inputs.get(model).includes('audio') || model.id === 'codex/gpt-6.3-astra'
      if (audio !== model.input.includes('audio')) {
        model.input = audio ? [...model.input,'audio'] : model.input.filter(m=>m!=='audio')
      }
    }
    const active = pi.getActiveTools()
    const read = active.includes('read')
    const audio = responses && model.input.includes('audio') && read
    const video = enabled && (ctx.agent.kind === 'main' || read)
    let next = active
    // FOMP creates the native reader but a child's explicit tool list (e.g.
    // scout) can omit it. Only restore the built-in for a read-capable child.
    if (ctx.agent.kind === 'sub' && read && model.compat?.supportsVideoRead && !active.includes('video_read') &&
        pi.getAllTools().some(t => t.name === 'video_read' && t.sourceInfo.source === 'builtin')) {
      next = [...active,'video_read']
    }
    for (const [name,on] of [[tool,video],[audioTool,audio]]) {
      if (on !== active.includes(name)) next = on ? [...next,name] : next.filter(item=>item!==name)
    }
    if (next !== active) await pi.setActiveTools(next)
  }
  return prepareMedia
}

export function videoContext(ctx) {
  const videos = new Map()
  sources.set(ctx.sessionManager,videos)
  const fallback = astraVideo(ctx.model)
  function offer(id,path) {
    if (!id || !path || !isAbsolute(path) || mediaKind(path) !== 'video') return
    videos.set(id,path)
    if (fallback) return `video_id=${id}. Use ${tool} to inspect timed frames. ` +
      (ctx.model.input.includes('audio') ? 'Request audio for the original sound. The preview alone contains no sound.' : noAudio)
  }
  return message => {
    if (message.role === 'toolResult' && message.toolName === 'read' && !message.isError && message.details?.contentType?.startsWith('video/')) {
      const path = message.details.resolvedPath
      const hint = offer('vid_r_'+Bun.hash(path).toString(36),path)
      if (hint) return {...message,content:[...message.content,{type:'text',text:hint}]}
    }
    if (message.role !== 'fileMention') return message
    let files
    for (const [i,file] of message.files.entries()) {
      if (!file.video) continue
      const {videoId,sourcePath} = file.video
      const hint = offer(videoId,sourcePath?.startsWith('local://') ? file.path : sourcePath)
      if (!hint) continue
      files ??= message.files.slice()
      files[i] = {...file,content:`${file.content}\n${hint}`}
    }
    return files ? {...message,files} : message
  }
}
