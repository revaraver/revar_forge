'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL, fileURLToPath } = require('node:url')
const { local, keyOf, real } = require('./change-files.cjs')

const extensions = {
  image: 'png jpg jpeg webp gif bmp avif svg tif tiff heic',
  video: 'mp4 webm mov mkv m4v avi',
  audio: 'mp3 ogg wav flac m4a opus aac',
  doc: 'md markdown pdf txt csv tsv rtf doc docx odt xls xlsx ppt pptx epub log',
  code: 'js mjs cjs jsx ts cts mts tsx css less sass scss html htm xml json jsonl yaml yml toml ini sh bat cmd ps1 py ipynb go rs java kt kts c h cc cpp hpp cs swift vue svelte rb php lua dart sql gql diff patch gradle zig asm',
  archive: 'zip rar tar gz 7z bz2 xz'
}
const byExt = new Map(Object.entries(extensions).flatMap(([kind, list]) => list.split(' ').map(ext => [ext, kind])))
const ext = file => path.extname(file).slice(1).toLowerCase()
const kindOf = file => byExt.get(ext(file)) || 'other'
const pattern = [...byExt.keys()].join('|')
const bare = new RegExp(`(?:^|[\\s=:(])((?:[a-z]:[\\\\/]|/|\\.{1,2}[\\\\/]|~[\\\\/]|[\\w.-]+[\\\\/])[^\\s<>"\x60|]*?\\.(?:${pattern}))(?=$|[\\s,;:)\\]，。])`, 'gim')
const delimited = new RegExp(`(?:["'\x60<(])([^\\n\\r<>"'\x60]{1,1024}?\\.(?:${pattern}))["'\x60>)]`, 'gi')
const outputLine = new RegExp(`(?:^|[=:：]\\s*|\\s)((?:[a-z]:[\\\\/]|\\.{1,2}[\\\\/]|~[\\\\/]|/)[^\\r\\n<>"|\x60]{1,1024}?\\.(?:${pattern}))\\s*$`, 'gim')
function candidates(cwd, message, known) {
  const found = new Map()
  function add(name) {
    if (!name || found.size >= 48) return
    if (/^file:\/\/\//i.test(name)) {
      try { name = fileURLToPath(name) } catch { return }
    } else if (/^[a-z][\w+.-]*:\/\//i.test(name)) return
    const file = local(cwd, name.replaceAll('\\\\', '\\'))
    if (file && kindOf(file) !== 'other') found.set(keyOf(file), file)
  }
  for (const file of known || []) add(file)
  const details = message.details
  for (const name of ['path', 'file', 'output', 'outputPath', 'filePath', 'paths', 'files', 'outputs', 'artifacts']) {
    const value = details?.[name]
    if (typeof value === 'string') add(value)
    else if (Array.isArray(value)) for (const item of value.slice(0, 48)) {
      const file = typeof item === 'string' ? item : item?.path
      if (typeof file === 'string') add(file)
    }
  }
  const blocks = Array.isArray(message.content) ? message.content : [{ text: message.content }]
  let budget = 96000
  for (const block of blocks) {
    if (typeof block?.text !== 'string' || budget <= 0) continue
    const body = block.text.length > budget ? block.text.slice(0, budget / 2) + '\n' + block.text.slice(-budget / 2) : block.text
    budget -= body.length
    for (const re of [delimited, bare, outputLine]) {
      for (const match of body.matchAll(re)) {
        add(match[1]); if (found.size >= 48) break
      }
    }
  }
  return found.values()
}
function parameters(args) {
  if (!args || typeof args !== 'object') return ''
  const result = {}
  for (const key of ['engine', 'model', 'width', 'height', 'seed', 'steps', 'cfg', 'fps', 'duration', 'duration_s', 'mode', 'format', 'voice', 'style', 'prompt']) {
    const value = args[key]
    if (typeof value === 'number' || typeof value === 'boolean') result[key] = value
    else if (typeof value === 'string') result[key] = value.slice(0, 360)
  }
  return Object.keys(result).length ? JSON.stringify(result) : ''
}
function metadata(file) {
  real(file)
  const info = fs.statSync(file)
  if (!info.isFile()) throw Error('产物不是普通文件')
  const kind = kindOf(file)
  return { size: info.size, mtime: info.mtimeMs, kind, ext: ext(file), url: pathToFileURL(file).href }
}
function preview(file) {
  const meta = metadata(file)
  if (['image', 'audio', 'video'].includes(meta.kind)) return meta
  if (meta.kind === 'archive' || /^(docx?|pptx?|xlsx?|epub|odt|rtf)$/.test(meta.ext)) return { ...meta, external: true }
  const pdf = meta.ext === 'pdf', max = pdf ? 16 * 1024 * 1024 : 384 * 1024
  if (pdf && meta.size > max) return { ...meta, external: true }
  const fd = fs.openSync(file, 'r')
  try {
    const data = Buffer.allocUnsafe(Math.min(meta.size, max))
    const n = fs.readSync(fd, data, 0, data.length, 0)
    const bytes = data.subarray(0, n)
    if (pdf) return { ...meta, pdf: bytes.toString('base64') }
    if (bytes.includes(0)) return { ...meta, external: true }
    return { ...meta, text: bytes.toString('utf8'), truncated: meta.size > n }
  } finally { fs.closeSync(fd) }
}
module.exports = { candidates, parameters, metadata, preview, kindOf }
