import { createHash } from 'node:crypto'
import { extname } from 'node:path'

const session = process.env.COMFY_SESSION_ID || process.env.FORGE_SESSION_ID
if (!session) throw Error('缺少 ComfyUI 会话标识')
export const scope = createHash('sha256').update(session).digest('hex')
export const mine = prompt => prompt?.[3]?.forge_session === scope

const formats = {
  image: ['.png', '.jpg', '.jpeg', '.webp', '.gif'],
  video: ['.mp4', '.webm', '.mov', '.mkv'],
  audio: ['.flac', '.wav', '.mp3', '.ogg', '.m4a']
}

export function outputs(job) {
  const files = []
  for (const node of Object.values(job.outputs || {})) {
    for (const key of ['images', 'videos', 'gifs', 'audio']) {
      if (!Array.isArray(node?.[key])) continue
      for (const { filename, subfolder = '', type } of node[key]) {
        if (type !== 'output' || typeof filename !== 'string' || typeof subfolder !== 'string' ||
            /[/\\:\x00-\x1f]/.test(filename) || /[\\:\x00-\x1f]/.test(subfolder) ||
            subfolder.startsWith('/') || subfolder.split('/').includes('..')) continue
        const ext = extname(filename).toLowerCase()
        const kind = Object.keys(formats).find(k => formats[k].includes(ext))
        if (kind) files.push({ kind, ext, filename, subfolder, type })
      }
    }
  }
  return files
}

export function view({ filename, subfolder, type }) {
  return '/view?' + new URLSearchParams({ filename, subfolder, type })
}
