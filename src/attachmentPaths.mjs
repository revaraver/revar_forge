const kinds = new Map()
for (const [kind, extensions] of Object.entries({
  image: 'png jpg jpeg gif webp',
  video: 'mp4 mov mkv webm avi m4v wmv',
  audio: 'mp3 wav m4a ogg opus flac aac aiff aif wma',
})) {
  for (const ext of extensions.split(' ')) kinds.set(ext, kind)
}

export function mediaKind(path) {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]
  return ext ? kinds.get(ext.toLowerCase()) ?? null : null
}

export function fileMention(path) {
  return `@"${path}"`
}

export function mentionFiles(message) {
  if (message.role === 'fileMention') return message.files
  if (message.role !== 'custom') return
  if (message.customType === 'forge-file-mention') return message.details?.files
  const kind = /^(image|video|audio)-attachment$/.exec(message.customType)?.[1]
  const path = message.details?.path || message.details?.sourcePath
  if (kind && typeof path === 'string') return [{ path, [kind]: message.details }]
}

export const audioHeader = '音频引用'
export const videoHeader = '视频引用'

// OMP keeps a session copy of @-mentioned audio and video. Only recognize the
// composer's trailing blocks, so a path in ordinary prose stays just text.
function referencePaths(section, header, kind) {
  if (!section?.startsWith(header + '\n')) return []
  const files = section.split('\n').slice(1)
  return files.every(path => /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(path) && mediaKind(path) === kind) ? files : []
}

export function videoPaths(text) {
  if (!text?.includes(videoHeader + '\n')) return []
  const parts = text.split('\n\n')
  return referencePaths(parts.at(parts.at(-1).startsWith(pathOnlyHeader + '\n') ? -2 : -1), videoHeader, 'video')
}

export function audioPaths(text) {
  if (!text?.includes(audioHeader + '\n')) return []
  const parts = text.split('\n\n')
  if (parts.at(-1).startsWith(pathOnlyHeader + '\n')) parts.pop()
  if (referencePaths(parts.at(-1), videoHeader, 'video').length) parts.pop()
  return referencePaths(parts.at(-1), audioHeader, 'audio')
}

// Older prompts and explicitly attached files use a final list of @ mentions.
// Omit only entries already represented by a thumbnail in this same turn.
export function imagePathText(text, images) {
  if (!images?.length) return text
  const parts = text.split('\n\n')
  let index = parts.length - (parts.at(-1).startsWith(pathOnlyHeader + '\n') ? 2 : 1)
  const paths = new Set(images.map(file => file.path))
  const videos = referencePaths(parts[index], videoHeader, 'video')
  if (videos.length) {
    const rest = videos.filter(path => !paths.has(path))
    if (rest.length) parts[index] = [videoHeader, ...rest].join('\n')
    else parts.splice(index, 1)
    index--
  }
  if (referencePaths(parts[index], audioHeader, 'audio').length) index--
  if (index >= 0) {
    const lines = parts[index].split('\n')
    if (lines.every(line => /^@"(?:[a-z]:[\\/]|\/)[^"\r\n]+"$/i.test(line))) {
      const remaining = lines.filter(line => !paths.has(line.slice(2, -1)))
      if (remaining.length) parts[index] = remaining.join('\n')
      else parts.splice(index, 1)
    }
  }
  return parts.join('\n\n')
}

// OMP returns just text and inline images on withdrawal. Only reconstruct
// complete, absolute media blocks in the layout emitted by the composer.
export const pathOnlyHeader = '仅发送路径'
export function queuedDraft(items) {
  const files = [], messages = []
  for (const item of items) {
    const text = typeof item === 'string' ? item : item.text
    if (typeof text !== 'string' && !item.images?.length) throw Error('无法识别排队消息的内容')
    for (const image of item.images || []) files.push({name:'图片', image})
    const parts = (text || '').split('\n\n')
    const take = pathOnly => {
      const lines = parts.at(-1)?.split('\n') || []
      if (pathOnly && lines.shift() !== pathOnlyHeader) return
      const entries = []
      for (const line of lines) {
        const path = pathOnly ? line : /^@"([^"\n]+)"$/.exec(line)?.[1]
        const kind = path && mediaKind(path)
        if (!kind || !/^(?:[a-z]:[\\/]|\/(?!\/))/i.test(path)) return
        entries.push({name:path.split(/[\\/]/).at(-1), path, kind, pathOnly})
      }
      if (!entries.length) return
      files.push(...entries)
      parts.pop()
    }
    take(true)
    for (const [header, kind] of [[videoHeader, 'video'], [audioHeader, 'audio']]) {
      const paths = referencePaths(parts.at(-1), header, kind)
      if (!paths.length) continue
      for (const path of paths) files.push({name:path.split(/[\\/]/).at(-1), path, kind, pathOnly:false})
      parts.pop()
    }
    take(false)
    if (parts.length) messages.push(parts.join('\n\n'))
  }
  return {text:messages.filter(Boolean).join('\n\n'), files}
}

const drive = /^[a-z]:\//i
const absolute = /^(?:[a-z]:\/|\/(?!\/))/i

function localPath(raw, cwd, quoted) {
  if (raw.startsWith('\\') || raw.includes('"')) return null
  let path = raw.replaceAll('\\', '/')
  if (/^file:/i.test(path)) {
    if (!/^file:\/(?:\/(?:localhost)?\/)?(?!\/)/i.test(path) || /[?#]/.test(path)) return null
    try {
      const url = new URL(path)
      if (url.hostname) return null
      path = decodeURIComponent(url.pathname).replace(/^\/(?=[a-z]:\/)/i, '')
    } catch { return null }
  }
  if (path.startsWith('//')) return null
  if (!absolute.test(path)) {
    // Spaces in a bare filename are indistinguishable from prose ending in a filename.
    if (!quoted && /\s/.test(path.split('/')[0])) return null
    const base = cwd?.replaceAll('\\', '/')
    if (!absolute.test(base) || path.startsWith('/') || path.startsWith('~/')) return null
    path = base.replace(/\/$/, '') + '/' + path
  }
  const windows = drive.test(path)
  const tail = path.slice(windows ? 3 : 1)
  if (!mediaKind(tail) || /[\x00-\x1f<>:"|?*\\]/.test(tail)) return null
  const parts = []
  for (const part of tail.split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return windows ? path.slice(0, 2) + '\\' + parts.join('\\') : '/' + parts.join('/')
}

export function pastedMediaPaths(text, cwd) {
  const paths = []
  for (const line of text.split(/[\r\n]+/)) {
    let rest = line.trim()
    while (rest) {
      const quoted = /^(["'])(.*?)\1(?=\s|$)/.exec(rest)
      if (!quoted && /^["']/.test(rest)) return []
      // Keep spaces within a path, but never absorb a second rooted path or quoted item.
      const end = quoted ? quoted[0].length : rest.search(/\s+(?=["']|[a-z]:[\\/]|[\\/]|\.{1,2}[\\/]|[a-z]+:)|(?<=\.[a-z0-9]{2,5})\s+/i)
      const raw = quoted ? quoted[2] : end < 0 ? rest : rest.slice(0, end)
      const path = localPath(raw, cwd, !!quoted)
      if (!path) return []
      paths.push(path)
      rest = end < 0 ? '' : rest.slice(end).trimStart()
    }
  }
  return paths
}
