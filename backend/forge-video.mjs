import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { mediaKind } from '../src/attachmentPaths.mjs'

const tool = 'forge_video_read'
const codexAstra = model => model?.api === 'openai-responses' && model.id === 'codex/gpt-6.3-astra' && !model.compat?.supportsVideoRead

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
    session.keepMediaFile = (path, kind) => kind === 'video' || mediaKind(path) === 'video' ? undefined : keep?.(path, kind)
    return read(session)
  }
  HIDDEN_TOOLS.video_read = session => {
    const resolve = session.resolveVideoAttachment
    session.resolveVideoAttachment = id => resolve?.(id) ?? sources.get(session.sessionManager)?.get(id)
    return video(session)
  }
}

function mediaBlock(type, url) {
  const separator = url.indexOf(';base64,')
  return {type, mimeType:url.slice(5,separator), data:url.slice(separator+8)}
}

export function registerVideo(pi) {
  const z = pi.zod
  const dimensions = {width:z.number().int().positive(),height:z.number().int().positive()}
  const text = text => ({type:'text',text})
  pi.registerTool({
    name:tool, label:'读取视频片段', approval:'read', defaultInactive:true, loadMode:'essential', strict:false,
    description:'按当前会话的 video_id 读取原视频。metadata 查时长、尺寸、帧率和音轨。read 指定起止秒数和 modalities，可同时取时间戳画面 frames 和原声 audio。画面要指定 frames.fps，可按原图像素 crop 后缩放到 size。长视频分段看，需要时回看。',
    parameters:z.object({action:z.enum(['metadata','read']),video_id:z.string(),start_seconds:z.number().optional(),end_seconds:z.number().optional(),
      modalities:z.array(z.enum(['frames','audio'])).optional(),frames:z.object({fps:z.number().positive(),
        crop:z.object({x:z.number().int().nonnegative(),y:z.number().int().nonnegative(),...dimensions}).optional(),size:z.object(dimensions).optional()}).optional()}),
    async execute(_call, args, signal, _update, ctx) {
      const path = codexAstra(ctx.model) && sources.get(ctx.sessionManager)?.get(args.video_id)
      if (!path) throw Error('未知 video_id。只能读取当前会话中已附加或用 read 打开的视频。')
      if (!existsSync(path)) throw Error('原视频已移动或删除，请重新拖入视频以更新路径。')
      const {probeVideoReadMetadata,executeVideoRead} = await import('@oh-my-pi/pi-coding-agent/utils/video-read')
      const details = {videoId:args.video_id,action:args.action}
      if (args.action === 'metadata') {
        const meta = await probeVideoReadMetadata(path,signal)
        if (typeof meta === 'string') throw Error(meta)
        return {content:[text(JSON.stringify(meta))],details}
      }
      const {start_seconds:startSeconds,end_seconds:endSeconds,modalities=[],frames} = args
      const interval = endSeconds-startSeconds
      if (interval > 120 || interval * (frames?.fps || 0) > 64) throw Error('请分段读取，每次最多 120 秒、64 帧。')
      if (frames?.size && frames.size.width*frames.size.height > 4096*2160) throw Error('请缩小输出尺寸，最大为 4K。')
      const result = await executeVideoRead(path,{startSeconds,endSeconds,modalities,frames},{signal,remainingInlineBytes:32*1024*1024})
      if (typeof result === 'string') throw Error(result)
      const content = [text(`video_id=${args.video_id} ${startSeconds}–${endSeconds}s`)]
      for (const frame of result.frames || []) content.push(text(`${frame.timestamp_seconds}s`),mediaBlock('image',frame.image_url))
      if (result.audio) content.push(text(`Audio from ${result.audio.start_seconds}s`),mediaBlock('audio',result.audio.audio_url))
      else if (modalities.includes('audio')) content.push(text('此视频没有音轨。'))
      return {content,details:{...details,frameCount:result.frames?.length || 0,hasAudio:!!result.audio}}
    }
  })
  pi.on('before_agent_start', async (_event,ctx) => {
    if (ctx.agent.kind !== 'main') return
    const enabled = codexAstra(ctx.model)
    const active = pi.getActiveTools()
    if (enabled && !ctx.model.input.includes('audio')) ctx.model.input = [...ctx.model.input,'audio']
    if (enabled !== active.includes(tool)) await pi.setActiveTools(enabled ? [...active,tool] : active.filter(name=>name!==tool))
  })
}

export function videoContext(ctx) {
  const videos = new Map()
  sources.set(ctx.sessionManager,videos)
  const fallback = codexAstra(ctx.model)
  function offer(id,path) {
    if (!id || !path || !isAbsolute(path) || mediaKind(path) !== 'video') return
    videos.set(id,path)
    if (fallback) return `video_id=${id}. Use ${tool} to inspect timed frames and original audio together. The preview alone contains no sound.`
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
