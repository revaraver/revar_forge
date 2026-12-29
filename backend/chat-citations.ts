import {userTurn} from './forge-recall.ts'

const maxCitations = 8, maxFiles = 8
const maxTextBytes = 64 * 1024, maxImageChars = 16 * 1024 * 1024
const extensions:Record<string,string> = {'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif'}

type Citation = {turn:number, quote?:boolean, files?:number[]}
type Image = {type:'image', data:string, mimeType:string}
type FileRef = {name:string, image:Image} | {name:string, content:string}
type Ref = {turn:number, text?:string, files?:FileRef[]}
type Source = {turn:number, position:number, text:string, images:Image[]}

function publicInput(value) {
  return value && !value.hidden && !value.redacted && !value.private && !value.isPrivate && !value.synthetic &&
    !value.excludeFromContext && value.display !== false && (value.visibility === undefined || value.visibility === 'public') &&
    (!value.role || value.role === 'user' || value.role === 'fileMention' || value.role === 'custom') &&
    (!value.attribution || value.attribution === 'user')
}

// A reminder may span text blocks with an image in between. Apply the same
// boundary to both kinds of content, even when a closing tag is missing.
function prompt(entry, turn:number, position:number): Source | undefined {
  const m = entry.message
  if (entry.customType || m.customType || !publicInput(entry) || !publicInput(m)) return
  const images:Image[] = [], parts:string[] = [], tags:string[] = []
  const blocks = typeof m.content === 'string' ? [{type:'text',text:m.content}] : m.content
  for (const block of blocks) {
    if (!publicInput(block)) continue
    if (block.type === 'image' && !tags.length) images.push(block)
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    const text = block.text
    if (!text.includes('<')) {
      if (!tags.length) parts.push(text)
      continue
    }
    let start = 0, part = ''
    for (const match of text.matchAll(/<(\/?)(system-reminder|system-notice|system|project-context|workstation|environment[_-]context|environment|memories|memory|memory-context|skills)\b[^>]*>/gi)) {
      if (!tags.length) part += text.slice(start,match.index)
      const name = match[2].toLowerCase()
      if (!match[1]) tags.push(name)
      else if (tags.at(-1) === name) tags.pop()
      start = match.index + match[0].length
    }
    if (!tags.length) part += text.slice(start)
    if (part) parts.push(part)
  }
  const text = parts.join('\n').trim()
  if (text || images.length) return {turn,position,text,images}
}

function resolveTurns(branch, requested:number[]) {
  const wanted = new Set(requested)
  for (const turn of wanted) if (!Number.isSafeInteger(turn) || turn < 0) throw Error('引用 turn 必须为非负整数，0 表示最新用户轮')
  const sources = new Map<number,Source>()
  const reset = branch.findLastIndex(entry => entry.type === 'reset_boundary')
  // Count exactly as forge_recall does. A reset or a stricter disclosure
  // check can make a number inaccessible, never reassign it to another user.
  let turn = 0
  for (let i=0; i<branch.length; i++) {
    if (userTurn(branch[i]) === undefined) continue
    turn++
    if (i <= reset || !wanted.has(turn)) continue
    const source = prompt(branch[i],turn,i)
    if (source) sources.set(turn,source)
  }
  // Only parse the tail for the latest prompt, not all historical content.
  if (wanted.has(0)) for (let i=branch.length-1; i>reset; i--) {
    if (userTurn(branch[i]) === undefined) continue
    const source = sources.get(turn) ?? prompt(branch[i],turn,i)
    if (source) {
      sources.set(0,source)
      break
    }
    turn--
  }
  return requested.map(number => {
    const source = sources.get(number)
    if (!source) throw Error('找不到该轮可引用的用户消息，不能跨重置边界引用')
    return source
  })
}

// FOMP appends both native @file snapshots and queued hook snapshots after
// the prompt. A non-public user row is still a hard attachment boundary.
function* mentions(branch, position:number) {
  for (let i=position+1; i<branch.length; i++) {
    const entry = branch[i]
    if (entry.type === 'reset_boundary' || entry.type === 'compaction' || entry.type === 'branch_summary') break
    const m = entry.type === 'custom_message' ? entry : entry.type === 'message' ? entry.message : undefined
    if (!m) continue
    const native = entry.type === 'message' && m.role === 'fileMention' && !entry.customType && !m.customType
    const custom = (entry.type === 'custom_message' || m.role === 'custom') && m.customType === 'forge-file-mention'
    if (!native && !custom) {
      if ((entry.type === 'custom_message' || m.role === 'custom') && m.attribution !== 'user' && m.customType !== 'forge-contact') continue
      break
    }
    if (!publicInput(entry) || !publicInput(m) || (custom && !publicInput(m.details))) continue
    const files = native ? m.files : m.details.files
    if (Array.isArray(files)) yield* files
  }
}

function filesFor(branch, source:Source) {
  const files:FileRef[] = []
  function imageRef(image, name?:string) {
    if (!publicInput(image) || image.type !== 'image') return
    const {data,mimeType} = image
    // getBranch() already has restored Base64. A missing blob stays a
    // blob:sha256: reference. Never follow it, a URL, or a local path.
    if (typeof mimeType !== 'string' || !Object.hasOwn(extensions,mimeType) || typeof data !== 'string' ||
        data.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) return
    files.push({name:name || `image-${files.length+1}.${extensions[mimeType]}`,image:{type:'image',data,mimeType}})
  }
  for (const image of source.images) imageRef(image)
  for (const file of mentions(branch,source.position)) {
    if (!publicInput(file) || file.skippedReason || file.audio || file.video || typeof file.path !== 'string') continue
    const name = file.path.split(/[\\/]/).at(-1)
    if (!name || name.length > 255 || /[\x00-\x1f\u2028\u2029]/.test(name)) continue
    // Image content is a dimension note. It is never a fallback text file.
    if (file.image) imageRef(file.image,name)
    else if (typeof file.content === 'string') files.push({name,content:file.content})
  }
  return files
}

export function describeCitations(branch,turn:number) {
  const [source] = resolveTurns(branch,[turn])
  return {turn:source.turn,files:filesFor(branch,source).map((file,i) => ({index:i+1,name:file.name,kind:'image' in file?'image':'text'}))}
}

export function collectCitations(branch,citations?:Citation[]): Ref[] {
  if (citations === undefined) return []
  if (!Array.isArray(citations) || citations.length > maxCitations) throw Error('citations 必须是数组，每次最多引用 8 项')
  if (!citations.length) return []
  let count = 0, textBytes = 0, imageChars = 0
  for (const item of citations) {
    if (!item || typeof item !== 'object' || (item.quote !== undefined && typeof item.quote !== 'boolean')) throw Error('请检查引用项与 quote 开关')
    if (item.files === undefined) continue
    if (!Array.isArray(item.files)) throw Error('引用 files 必须是附件编号数组')
    count += item.files.length
    if (count > maxFiles) throw Error('每次最多引用 8 个附件')
    if (new Set(item.files).size !== item.files.length) throw Error('同一附件不能重复引用')
    for (const index of item.files) if (!Number.isSafeInteger(index) || index < 1) throw Error('附件编号从 1 开始，请填写正整数')
  }
  const sources = resolveTurns(branch,citations.map(item => item.turn))
  const seen = new Set<number>()
  return sources.map((source,i) => {
    const {turn,text} = source
    if (seen.has(turn)) throw Error('同一轮的引用请合并成一项')
    seen.add(turn)
    const {quote,files} = citations[i], ref:Ref = {turn}
    if (quote ?? !files?.length) {
      if (!text) throw Error(`第 ${turn} 轮没有可引用的用户原话，请指定附件编号`)
      ref.text = text
      textBytes += Buffer.byteLength(text)
    }
    if (files?.length) {
      const available = filesFor(branch,source)
      ref.files = files.map(index => {
        const file = available[index-1]
        if (!file) throw Error(`第 ${turn} 轮没有可引用的附件 ${index}`)
        if ('image' in file) imageChars += file.image.data.length
        else textBytes += Buffer.byteLength(file.content)
        return file
      })
    }
    if (!ref.text && !ref.files) throw Error('请引用用户原话或指定附件编号')
    if (textBytes > maxTextBytes) throw Error('引用原话和附件文本合计不能超过 64 KiB')
    if (imageChars > maxImageChars) throw Error('引用图片 Base64 合计不能超过 16 MiB')
    return ref
  })
}
