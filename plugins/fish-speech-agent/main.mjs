import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { localApi, mediaDir } from './local.mjs'
import { serve, tool } from './stdio.mjs'

const api = localApi(process.env.FORGE_FISH_PORT || '8080', 'Fish Speech')
const line = { type: 'object', required: ['text'], additionalProperties: false, properties: {
  text: { type: 'string', minLength: 1, maxLength: 2000 }, reference_id: { type: 'string', description: '服务已有的音色 ID' }
} }

// Read chunk sizes instead of assuming PCM data starts at byte 44.
function duration(wav) {
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw Error('服务没有返回 WAV 音频')
  let rate, bytes
  for (let pos = 12; pos + 8 <= wav.length;) {
    const name = wav.toString('ascii', pos, pos + 4), size = wav.readUInt32LE(pos + 4)
    if (pos + 8 + size > wav.length) throw Error('WAV 数据已截断')
    if (name === 'fmt ' && size >= 16) rate = wav.readUInt32LE(pos + 16)
    if (name === 'data') bytes = size
    pos += 8 + size + (size % 2)
  }
  if (!rate || !bytes) throw Error('WAV 格式或时长无效')
  return Math.round(bytes * 1000 / rate)
}

async function synthesize(lines) {
  if (!Array.isArray(lines) || !lines.length || lines.length > 50) throw Error('每批需要 1 到 50 句台词')
  for (const item of lines) {
    if (typeof item?.text !== 'string' || !item.text.trim() || item.text.length > 2000) throw Error('需要 1 到 2000 字的台词')
    if (item.reference_id !== undefined && (typeof item.reference_id !== 'string' || !/^[\p{L}\p{N}_-]{1,255}$/u.test(item.reference_id))) throw Error('音色 ID 无效')
  }
  const dir = await mkdtemp(join(await mediaDir('audio'), 'fish-'))
  const clips = []
  let start_ms = 0
  try {
    for (const [i, { text, reference_id }] of lines.entries()) {
      const response = await api('/v1/tts', { text, reference_id, format: 'wav', streaming: false })
      const wav = Buffer.from(await response.arrayBuffer())
      const duration_ms = duration(wav)
      const file = join(dir, String(i + 1).padStart(3, '0') + '.wav')
      await writeFile(file, wav, { flag: 'wx' })
      clips.push({ file, reference_id, start_ms, duration_ms })
      start_ms += duration_ms
    }
    const timeline = join(dir, 'timeline.json')
    await writeFile(timeline, JSON.stringify(clips, null, 2), { flag: 'wx' })
    return { timeline, clips, duration_ms: start_ms }
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

await serve('fish', [
  tool('fish_voices', '列出本机已登记的参考音色。', {}, [], async () => {
    const { reference_ids } = await (await api('/v1/references/list')).json()
    if (!Array.isArray(reference_ids)) throw Error('无法读取音色列表')
    return { reference_ids }
  }),
  tool('fish_tts', '合成单句 WAV，返回路径和时长。', line.properties, line.required, args => synthesize([args])),
  tool('fish_batch_dialogue', '依次合成配音并生成毫秒时间线。',
    { lines: { type: 'array', items: line, minItems: 1, maxItems: 50 } }, ['lines'], args => synthesize(args.lines))
])
