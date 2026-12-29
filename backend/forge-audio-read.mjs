import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { mediaKind } from '../src/attachmentPaths.mjs'

export const audioTool = 'forge_audio_read'
const run = promisify(execFile)
const rate = 24000
const maxSeconds = 120
const text = text => ({type:'text', text})
// Decode local media only. In particular, don't let a renamed playlist cause
// ffmpeg to open a network stream or traverse a list of other files.
const local = ['-v','error','-protocol_whitelist','file','-format_whitelist',
  'wav,mp3,mov,mp4,m4a,3gp,3g2,mj2,ogg,flac,aac,aiff,asf,matroska,webm,avi']

async function decode(binary, args, signal) {
  signal?.throwIfAborted()
  try {
    const {stdout} = await run(binary, args, {signal, windowsHide:true, timeout:30000,
      encoding:'buffer', maxBuffer:rate * 2 * maxSeconds + 65536})
    return stdout
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code === 'ENOENT') throw Error('读取音频需要安装 FFmpeg 和 ffprobe。')
    if (error.killed) throw Error('音频解码超时，请缩短片段后重试。')
    throw Error('无法解码这段音频，请检查本地文件和时间范围。')
  }
}

// Unseekable WAV outputs carry unknown sizes. Frame raw PCM after decoding so
// the header matches the actual sample count, even for a clipped final slice.
function wav(pcm) {
  const bytes = Buffer.alloc(44 + pcm.length)
  bytes.write('RIFF',0)
  bytes.writeUInt32LE(36 + pcm.length,4)
  bytes.write('WAVEfmt ',8)
  bytes.writeUInt32LE(16,16)
  bytes.writeUInt16LE(1,20)
  bytes.writeUInt16LE(1,22)
  bytes.writeUInt32LE(rate,24)
  bytes.writeUInt32LE(rate * 2,28)
  bytes.writeUInt16LE(2,32)
  bytes.writeUInt16LE(16,34)
  bytes.write('data',36)
  bytes.writeUInt32LE(pcm.length,40)
  pcm.copy(bytes,44)
  return bytes.toString('base64')
}

function localFile(cwd,path) {
  if (!cwd || typeof path !== 'string' || !['audio','video'].includes(mediaKind(path)) ||
      /^(?:[a-z][\w+.-]*:\/\/|[\\/]{2})/i.test(path) || path.includes('\0'))
    throw Error('请提供本地音频或视频文件路径。')
  return resolve(cwd,path)
}

export async function readAudio(args, cwd, signal, binary = name => name) {
  const {action,path,start_seconds:start=0,end_seconds:end} = args
  const file = localFile(cwd,path)
  if (!(await stat(file).catch(()=>null))?.isFile()) throw Error('找不到可读取的原文件，请核对路径。')
  if (action === 'read' && (!Number.isFinite(start) || start < 0 || (end != null && (!Number.isFinite(end) || end <= start))))
    throw Error('开始时间需为非负秒数，结束时间需晚于开始时间。')
  const probe = await decode(binary('ffprobe'),[...local,'-select_streams','a:0','-show_entries',
    'stream=codec_name,sample_rate,channels,duration:format=duration','-of','json',file],signal)
  const {streams,format} = JSON.parse(probe.toString())
  const track = streams?.[0]
  const duration = Number(track?.duration) || Number(format?.duration) || undefined
  const details = {action,sourcePath:file,has_audio:!!track,duration_seconds:duration,
    codec:track?.codec_name, sample_rate:Number(track?.sample_rate)||undefined,channels:track?.channels}
  if (action === 'metadata') return {content:[text(JSON.stringify(details))],details}
  if (!track) throw Error('原文件没有音轨。')
  const stop = Math.min(end ?? Infinity,duration ?? Infinity)
  if (stop <= start) throw Error('开始时间已超出音轨长度。')
  if (stop - start > maxSeconds) throw Error('请指定 start_seconds 和 end_seconds，每段最多 120 秒。')
  // Leave preroll for AAC priming, then seek precisely inside the decoder.
  const seek = Math.max(0,start - 0.5)
  const pcm = await decode(binary('ffmpeg'),['-nostdin',...local,...(seek ? ['-ss',String(seek)] : []),
    '-i',file,'-ss',(start-seek).toFixed(6),'-t',(stop-start).toFixed(6),'-map','0:a:0','-vn','-ac','1',
    '-ar',String(rate),'-c:a','pcm_s16le','-f','s16le','pipe:1'],signal)
  if (!pcm.length) throw Error('该区间没有音频样本，请检查起止秒数。')
  const seconds = pcm.length / (2 * rate)
  const actualEnd = Number((start + seconds).toFixed(6))
  return {details:{...details,start_seconds:start,end_seconds:actualEnd},content:[
    text(`${path} · ${start}–${actualEnd} 秒`),
    {type:'audio',mimeType:'audio/wav',sourcePath:file,durationSeconds:seconds,data:wav(pcm)}
  ]}
}

export function registerAudioRead(pi) {
  const z = pi.zod
  let manager
  const bind = (_,ctx) => { manager = ctx.sessionManager }
  pi.on('session_start',bind)
  pi.on('session_switch',bind)
  pi.registerTool({
    name:audioTool, label:'读取音频片段', approval:'read', defaultInactive:true, loadMode:'essential', strict:false,
    // FOMP inherits restrictive read policies and caches grants by real file.
    legacyName:'read',
    approvalCacheTargets(args) {
      const file = localFile(manager?.getCwd(),args?.path)
      let target
      try { target = realpathSync.native(file) } catch { target = file }
      return [process.platform === 'win32' ? target.toLowerCase() : target]
    },
    description:'直接听本地音频或视频原声，传原文件 path，无需先 read、转码或制作黑屏视频。metadata 只查音轨和时长。read 会把选段作为原生音频发给模型，仅本地处理时勿用。指定 start_seconds 和 end_seconds，短音效可省略，长音频每段最多 120 秒。原声只附在紧随工具结果的当次请求，立即记下听感。历史占位不代表之前读取失败。',
    parameters:z.object({action:z.enum(['metadata','read']),path:z.string().min(1),start_seconds:z.number().optional(),end_seconds:z.number().optional()}),
    async execute(_call,args,signal,_update,ctx) {
      if (!pi.getActiveTools().includes('read')) throw Error('当前会话未启用文件读取。')
      if (args.action === 'read' && !ctx.model?.input?.includes('audio')) throw Error('当前通道未声明音频输入能力，未附加原声。')
      const {requireMediaBinary} = await import('@oh-my-pi/pi-coding-agent/utils/video')
      return readAudio(args,ctx.cwd,signal,requireMediaBinary)
    }
  })
}
