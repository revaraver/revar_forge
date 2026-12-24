// The journal index and visible Markdown rows must agree on heading ordinals.
export function headings(text) {
  const result = []
  let fence
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,}|#{1,6}[ \t]+)(.*)$/gm)) {
    const token = match[1]
    if (token[0] !== '#') {
      if (!fence) fence = token
      else if (token.startsWith(fence) && !match[2].trim()) fence = null
    } else if (!fence) {
      result.push({ heading:result.length, text:match[2].replace(/[\s#]+$/, '').replace(/[*_`]/g, '') })
    }
  }
  return result
}
