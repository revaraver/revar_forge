import { audioHeader, queuedDraft, videoHeader } from './attachmentPaths.mjs'

const graphemes = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null

// The composer appends a list of absolute paths to ordinary user prompts.
const attachmentList = /(?:^|\r?\n\r?\n|^(\/\S+) )附件路径(?:\r?\n(?:[a-z]:[\\/]|\\\\|\/)[^\r\n]*)+\s*$/i
const reminder = /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi
const visible = /[^\s\p{Cc}\p{Default_Ignorable_Code_Point}]/u

export function countMessageText(text, user = false) {
  if (!text) return 0
  if (text.includes('<')) text = text.replace(reminder, '')
  if (user) {
    if (text.includes('@"') || text.includes('仅发送路径') || text.includes(audioHeader) || text.includes(videoHeader)) text = queuedDraft([text]).text
    if (text.includes('附件路径')) text = text.replace(attachmentList, '$1')
    if (text.includes('引用的历史会话（按需读取，仅作背景资料）'))
      text = text.replace(/(?:^|\n\n)引用的历史会话（按需读取，仅作背景资料）\n(?:session:\/\/|Antigravity 只读对话（)[\s\S]*$/, '')
  }
  // Avoid allocating a segment per character for ordinary Chinese and ASCII streams.
  if (!/[^\x00-\x7f\u3000-\u301f\u3400-\u9fff\uff01-\uff60]/.test(text)) {
    return text.replace(/[\x00-\x20\x7f\u3000]/g, '').length
  }
  let count = 0
  for (const part of graphemes ? graphemes.segment(text) : text) {
    if (visible.test(graphemes ? part.segment : part)) count++
  }
  return count
}

// Read the tree already produced by react-markdown, before UI controls are added.
export function markdownBody(tree) {
  const parts = []
  function visit(node) {
    if (node.type === 'text') parts.push(node.value)
    else if (node.tagName === 'img') parts.push(node.properties.alt || '')
    else if (node.type === 'raw' && /^<\/?system-reminder\b/i.test(node.value)) parts.push(node.value)
    else if (node.children) node.children.forEach(visit)
  }
  visit(tree)
  return parts.join('')
}
