const internal = /^(?:agent|proc|history|session|local|skill|omp|help|cfg|rule|git|memory|attachment|issue|pr|mr|ssh|mcp|conflict):\/\//i
const remote = /^https?:\/\//i
const drive = /^[a-z]:[\\/]/i
const scheme = /^([a-z][\w+.-]*):\/\//i
const line = '(?:L?\\d+(?:C\\d+)?(?:-L?\\d*(?:C\\d+)?|\\+\\d+|:\\d+(?:-\\d+:\\d+)?)?|-\\d+)'
const suffix = new RegExp(`(?::raw)?(?:[:#](${line}(?:, *${line})*))?(?::raw)?$`, 'i')
const diagnostic = /\((\d+)(?:, *(\d+))?\)$/
const commonFile = /\.(?:[cm]?[jt]sx?|[hm]?pp|c|cc|cpp|cs|h|rb|go|php|swift|sh|ps1|bat|cmd|exe|dll|pyi?|rs|java|kt|lua|vue|svelte|html?|css|s[ac]ss|less|sql|json[cl]?|xml|ini|conf|cfg|env|toml|ya?ml|mdx?|rst|txt|pdf|docx?|xlsx?|pptx?|csv|tsv|log|lock|patch|diff|zip|tar|gz|7z|rar|mp[34]|mkv|avi|wav|flac|svg|jpe?g|gif|png|ico|webp|avif|bmp)$/i
const fileName = /(?:\.[a-z][a-z\d_-]{0,15}|^\.[a-z][\w.-]*|^(?:Makefile|Dockerfile|LICENSE|README))$/i
const glob = /[*?]|\[[^\]]+\]|\{[^{}]+,[^{}]+\}/

function decoded(value) {
  try { return decodeURIComponent(value) } catch { return value }
}

// Keep selectors in the tab, never in the path passed to the filesystem or shell.
export function parseReference(input) {
  if (!input || /^#/.test(input) || /[\x00-\x1f]/.test(input)) return null
  if (remote.test(input)) return { kind: 'browser', url: input }
  const value = decoded(input)
  const protocol = scheme.exec(value)?.[1].toLowerCase()
  if (internal.test(value) && !['local', 'skill'].includes(protocol)) {
    const id = value.slice(protocol.length + 3).split(/[/?#]/, 1)[0]
    if (protocol === 'proc') return { kind: 'job', jobId: id || undefined }
    if (protocol === 'agent' || protocol === 'history') return { kind: 'agent', agentId: id === 'peers' || id === 'current' ? undefined : id || undefined }
    if (protocol === 'session' && id) return { kind: 'session', id }
    if (/^git:\/\/(?:diff|status)\/?(?:\?.*)?$/i.test(value)) return { kind: 'diff' }
    return { kind: 'virtual', url: input }
  }
  const location = value.match(diagnostic)
  const selector = location ? location[1] + (location[2] ? ':' + location[2] : '') : value.match(suffix)[1]?.replaceAll(' ', '')
  let path = location ? value.slice(0, location.index) : value.replace(suffix, '')
  if (protocol === 'file') {
    path = path.slice(7).replace(/^localhost\//i, '/').replace(/^\/(?=[a-z]:[\\/])/i, '')
    if (!drive.test(path) && !path.startsWith('/')) path = '//' + path
  } else if (protocol === 'local' || protocol === 'skill') {
    path = path.slice(protocol.length + 3)
  } else if (!drive.test(path) && /^[a-z][\w+.-]*:/i.test(path)) return null
  if ((!path && !['local', 'skill'].includes(protocol)) || /[<>"|]/.test(path)) return null
  return { kind: 'file', path, selector, resource: protocol === 'file' ? undefined : protocol, pattern: glob.test(path) }
}

// A comma in a brace expansion or a numeric selector belongs to the current path.
function parts(text) {
  const result = []
  let start = 0, depth = 0, range = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if ('[{('.includes(char)) depth++
    else if (']})'.includes(char)) depth = Math.max(0, depth - 1)
    else if (!depth && (char === ';' || char === ',' || (char === ' ' && /^(?:[!*?]|[^\s]*[\\/][^\s]*[*?])/.test(text.slice(i + 1, i + 256))))) {
      if (char === ',' && /^ *L?-?\d+(?:$|[,;:+\-])/.test(text.slice(i + 1, i + 32)) && (range || suffix.exec(text.slice(start, i))[1])) {
        range = true
        continue
      }
      result.push(text.slice(start, i), char)
      start = i + 1
      range = false
    }
  }
  result.push(text.slice(start))
  return result
}

function looksLikePath(value) {
  if (remote.test(value) || internal.test(value)) return true
  if (/^(?:\*+|\?|[-+]|\/|\d+(?:[/:]\d+)+)$/.test(value)) return false
  const ref = parseReference(value)
  if (!ref) return false
  const { path, selector, pattern } = ref
  // Quoting and Markdown backticks identify formatting, not a base directory.
  // A bare name can refer to a deliverable anywhere, even if cwd has a namesake.
  if (/^[\\/]{2}/.test(path)) return false
  if (pattern && !/^(?:~|\.{0,2}|[a-z]:)[\\/]/i.test(path)) return commonFile.test(path) || /(?:^|[\\/])\*{1,2}(?:[.\\/]|$)|\{[^{}]+,[^{}]+\}/.test(path)
  if (drive.test(path) || /^(?:~|\.{0,2})[\\/]/.test(path)) return true
  if (selector) return fileName.test(path)
  if (!/[\\/]/.test(path)) return false
  if (/^(?:text|image|audio|video|application|true|false|on|off|yes|no)\//i.test(path)) return false
  // Do not turn prose like 颜色/亮度, read/write or a model ID into a directory.
  return /[\\/]$/.test(path) || fileName.test(path.split(/[\\/]/).at(-1))
}

const token = /[a-z][\w+.-]*:\/\/[^\s<>"'`，。；、！？（）【】“”‘’]*|"[^"\n]+"|'[^'\n]+'|`[^`\n]+`|“[^”\n]+”|‘[^’\n]+’|[^\s<>"'`，。；、！？（）【】：=“”‘’]+/gi
const complete = value => fileName.test(value.replace(suffix, ''))

// In prose, only extend an unquoted path across spaces up to a filename.
function spacedFile(text, start, value) {
  if (!/[\\/]/.test(value) || remote.test(value) || internal.test(value) || complete(value) || /[,;]/.test(value) || /[\\/]$/.test(value) || !looksLikePath(value)) return value
  const rest = text.slice(start + value.length, start + value.length + 512)
  let candidate = value
  for (const match of rest.matchAll(/ +([^\s<>"'`，。；、！？（）【】“”‘’=;]+)/gy)) {
    if (/^(?:[a-z]:[\\/]|\.{0,2}[\\/]|(?:and|or|和|或|然后|与)$)/i.test(match[1])) break
    candidate += match[0]
    if (complete(candidate)) return candidate
  }
  return value
}

// Return interleaved text and links, preserving every character for selection and copying.
export function references(text, mode = 'text') {
  const result = []
  const add = (value, url) => { if (value) result.push({ value, url }) }
  function group(input, explicit) {
    if (remote.test(input) || (internal.test(input) && !/^(?:local|skill):/i.test(input))) return add(input, input)
    for (const part of parts(input)) {
      const value = part.trim()
      if (!value || value === ';' || value === ',') { add(part); continue }
      const start = part.indexOf(value)
      add(part.slice(0, start))
      const target = value.replace(/^!(?=.*[*?])/, '').replace(/^(["'`])(.*)\1$/, '$2')
      const link = explicit || looksLikePath(target)
      add(value, link ? target : undefined)
      add(part.slice(start + value.length))
    }
  }
  const whole = text.trim()
  const singleCodePath = mode === 'code' && !/[\n"'`=]/.test(whole) && (
    !/\s/.test(whole) || /[,;]\s/.test(whole) ||
    (!complete(whole.split(/\s/, 1)[0]) && !/\s+(?:[a-z]:[\\/]|\.{0,2}[\\/]|-)/i.test(whole) &&
      (/^\S*[\\/]/.test(whole) || (complete(whole) && !/^(?:node|npm|npx|python\d*|cat|type|git|cd|code|open|read|edit|write)\s/i.test(whole))))
  )
  if (mode === 'path' || singleCodePath) {
    group(text, mode === 'path')
    return result
  }
  const scanner = new RegExp(token)
  let last = 0, match
  while ((match = scanner.exec(text))) {
    let value = match[0]
    if (/^["'`“‘]/.test(value)) {
      const quoted = value.slice(1, -1)
      if (!looksLikePath(quoted) && !/[;,]/.test(quoted)) continue
      add(text.slice(last, match.index + 1))
      group(quoted, false)
      last = scanner.lastIndex - 1
      continue
    }
    if (value.endsWith(',') && suffix.exec(value.slice(0, -1))[1]) {
      const more = text.slice(scanner.lastIndex).match(/^ +L?-?\d+(?:[\dL,+-]| +(?=L?-?\d))*(?::raw)?/i)?.[0]
      if (more) { value += more; scanner.lastIndex += more.length }
    }
    const left = value.match(/^(?:\[[^\]]*\]\(|\(|\[(?=[^\]]*\]$))/)?.[0] || ''
    value = value.slice(left.length).replace(/[.,;!:]+$/, '')
    if (value.endsWith(')') && (!value.includes('(') || left)) value = value.slice(0, -1)
    if (value.endsWith(']') && (!value.includes('[') || left)) value = value.slice(0, -1)
    if (!value || !/[.:/\\*?]/.test(value)) continue
    const start = match.index + left.length
    if (text[scanner.lastIndex] === ' ' && value.length + start === scanner.lastIndex) {
      value = spacedFile(text, start, value)
      scanner.lastIndex = start + value.length
    }
    add(text.slice(last, start))
    group(value, false)
    last = start + value.length
  }
  add(text.slice(last))
  return result
}

export function selectedLines(selector, total, truncated = false) {
  const spans = []
  for (const item of selector.split(',')) {
    if (truncated && item.startsWith('-')) continue
    const range = item.replace(/L/gi, '').replace(/[C:]\d+/gi, '')
    const [, first, operator, second] = /^(\d*)(?:([-+])(\d*))?$/.exec(range) || []
    const start = first ? Number(first) : Math.max(1, total - Number(second) + 1)
    const end = !first ? total : !operator ? start : operator === '+' ? start + Number(second) - 1 : Number(second) || total
    if (start > 0 && start <= total && end >= start) spans.push([start, Math.min(total, end)])
  }
  return spans
}
