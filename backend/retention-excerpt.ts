export const omitted = '〔省略〕'
const timestamp = /^[ \t]*\[?(?:\d{4}[-/]\d\d[-/]\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?(?=\]|\s|$)/

// Scan once. Only a matching closing fence can hide text, so an unfinished
// paste cannot swallow a question after the code. Keep surrounding CRLFs.
function foldBlocks(text:string) {
  const parts:string[] = []
  let copied = 0, start = 0, fence = '', run = '', lines = 0
  function fold(end:number) {
    if (end - start < 80) return
    parts.push(text.slice(copied,start),omitted)
    copied = end
  }
  function finishRun(end:number) {
    if (lines >= (run === 'quote' ? 2 : 3)) fold(end)
    lines = 0
  }
  let end = 0
  for (let pos = 0; pos < text.length;) {
    const lf = text.indexOf('\n',pos)
    const next = lf < 0 ? text.length : lf
    const lineEnd = next - Number(text[next-1] === '\r')
    const line = text.slice(pos,lineEnd)
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close && close[1].startsWith(fence)) {
        fold(lineEnd)
        fence = ''
      }
    } else {
      const kind = /^[ \t]*>/.test(line) ? 'quote' : timestamp.test(line) ? 'log' : ''
      if (kind !== run) {
        finishRun(end)
        run = kind
        start = pos
      }
      if (kind) lines++
      else {
        const open = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(line)
        if (open) {
          fence = open[1]
          start = pos
        }
      }
    }
    end = lineEnd
    pos = next + 1
  }
  finishRun(end)
  if (!copied) return text
  parts.push(text.slice(copied))
  // A paste with no surrounding prose is itself the user's message.
  return parts.some((part,i)=>i%2 === 0 && /\S/.test(part)) ? parts.join('') : text
}

// Round a cut down for the prefix and up for the suffix. Neither an astral
// character nor a marker inserted by the first pass may be cut in two.
function boundary(text:string, at:number, suffix:boolean) {
  if (/[\uDC00-\uDFFF]/.test(text[at])) return at + (suffix ? 1 : -1)
  // Absorb a neighboring marker into the new omission as well.
  for (let i = Math.max(0,at-omitted.length); i <= at; i++) {
    if (text.startsWith(omitted,i)) return suffix ? i+omitted.length : i
  }
  return at
}

export function excerpt(text:string, budget:number, count:(text:string)=>number):string {
  if (!text || budget <= 0) return ''
  let cost = count(text)
  if (cost <= budget) return text
  const folded = foldBlocks(text)
  if (folded !== text) {
    cost = count(folded)
    if (cost <= budget) return folded
  }

  // Start near the measured ratio. Grow locally before bisecting so a tiny
  // budget never sends half a huge paste through the counter again.
  let best = '', low = 0, high = folded.length, step = 1
  let size = Math.max(1,Math.floor(high*budget/cost)-omitted.length)
  let rejected = Infinity
  while (low+1 < high) {
    const head = Math.floor(size/3)
    const left = boundary(folded,head,false)
    const right = boundary(folded,folded.length-(size-head),true)
    // Both sides grow monotonically. Equal lengths mean identical cuts
    // after rounding, even if the proposed sizes differ.
    const length = left + omitted.length + folded.length - right
    if (length === best.length) low = size
    else if (length === rejected) high = size
    else {
      const candidate = folded.slice(0,left) + omitted + folded.slice(right)
      if (count(candidate) <= budget) {
        best = candidate
        low = size
      } else {
        rejected = length
        high = size
      }
    }
    size = high === folded.length ? Math.min(low+step,high-1) : Math.floor((low+high)/2)
    step *= 2
  }
  return /\S/.test(best.replaceAll(omitted,'')) ? best : ''
}
