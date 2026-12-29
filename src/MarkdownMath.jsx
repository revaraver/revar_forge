import React, { memo } from 'react'
import katex from 'katex'
import CopyButton from './CopyButton.jsx'
import './markdownMath.css'

// Consume TeX before CommonMark can unescape \[ or interpret _ and * as emphasis.
// Only register in text context, so code spans, fences and link targets stay literal.
const dollar = 36, slash = 92, tick = 96
const paren = 40, bracket = 91
const lineEnding = code => code < -2 // micromark CR, LF and CRLF
const whitespace = code => code === 32 || code < 0
const digit = code => code >= 48 && code <= 57
function tokenizeMath(effects, ok, nok) {
  let first, close, escaped = false, previous, length = 0, startsWithNumber = false
  return start
  function start(code) {
    first = code
    effects.enter('forgeMath')
    effects.consume(code)
    return open
  }
  function open(code) {
    if (first === slash) {
      if (code !== paren && code !== bracket) return nok(code)
      close = code === paren ? 41 : 93 // ) or ]
    } else if (code === dollar) close = dollar
    else {
      if (code === null || whitespace(code)) return nok(code)
      startsWithNumber = digit(code)
      return inside(code)
    }
    effects.consume(code)
    return inside
  }
  function inside(code) {
    if (code === null) {
      if (!close) return nok(code)
      // Keep unfinished, unambiguous delimiters verbatim during streaming.
      effects.exit('forgeMath')
      return ok(code)
    }
    if (code === tick || length > 16384) return nok(code)
    let next = inside
    if (escaped) {
      if (first === slash && code === close) return end(code)
      if (code === paren || code === bracket) return nok(code)
      escaped = false
    } else if (code === slash) escaped = true
    else if (code === dollar) {
      if (first !== dollar) return nok(code)
      if (!close) {
        if (!length || whitespace(previous)) return nok(code)
        // A price followed by punctuation or Chinese prose can precede real math.
        if (startsWithNumber && /[,;:，、。；：\p{Script=Han}]/u.test(String.fromCharCode(previous))) return nok(code)
        return end(code)
      }
      next = secondDollar
    } else if (!close && lineEnding(code)) return nok(code)
    // Micromark needs a leaf for each line break and a nonempty final line.
    const leaf = lineEnding(code) ? 'forgeMathBreak' : lineEnding(previous) ? 'forgeMathData' : null
    if (leaf) effects.enter(leaf)
    effects.consume(code)
    if (leaf) effects.exit(leaf)
    previous = code
    length++
    return next
  }
  function secondDollar(code) {
    if (code === null) return inside(code)
    return code === dollar ? end(code) : nok(code)
  }
  function end(code) {
    effects.consume(code)
    effects.exit('forgeMath').complete = true
    // In "$33 to $100" the second dollar starts another price.
    return close ? ok : code => digit(code) || code === dollar ? nok(code) : ok(code)
  }
}

export function remarkMath() {
  const data = this.data()
  const math = { name: 'forgeMath', tokenize: tokenizeMath }
  data.micromarkExtensions ??= []
  data.fromMarkdownExtensions ??= []
  data.micromarkExtensions.push({ text: { [slash]: math, [dollar]: math } })
  data.fromMarkdownExtensions.push({
    enter: { forgeMath(token) {
      const value = this.sliceSerialize(token)
      const name = token.complete ? 'forge-math' : 'forge-math-pending'
      this.enter({ type: 'forgeMath', value, data: {
        hName: name, hChildren: [{ type: 'text', value }]
      } }, token)
    } },
    exit: { forgeMath(token) { this.exit(token) } }
  })
}

// Memoize by source alone. Markdown rebuilds node objects on each streaming update.
const Formula = memo(function Formula({ source }) {
  const displayMode = source.startsWith('$$') || source.startsWith('\\[')
  const width = displayMode || source.startsWith('\\(') ? 2 : 1
  const tex = source.slice(width, -width).trim()
  if (!tex) return source
  let html
  try {
    html = katex.renderToString(tex, { displayMode, trust: false, throwOnError: true,
      strict: 'ignore', maxSize: 20, maxExpand: 500 })
  } catch { return source }
  return <span className={displayMode ? 'math-block' : 'math-in-text'} data-math-source={source}>
    <span className={displayMode ? 'math-display' : 'math-inline'} dangerouslySetInnerHTML={{ __html: html }}/>
    <CopyButton text={source} label="复制公式（LaTeX）"/>
  </span>
})

export const mathComponents = {
  'forge-math': ({ children }) => <Formula source={children}/>,
  'forge-math-pending': ({ children }) => <span className="math-pending">{children}</span>
}
