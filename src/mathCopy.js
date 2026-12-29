const formula = '[data-math-source]'
function enclosingFormula(node) {
  return (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest(formula)
}

// A range can begin in a denominator and end in the next paragraph. Expand a
// private copy of the range so neither the visible selection nor the DOM moves.
export function selectedMathText(selection) {
  if (!selection?.rangeCount || selection.isCollapsed) return null
  const range = selection.getRangeAt(0).cloneRange()
  const first = enclosingFormula(range.startContainer)
  const last = enclosingFormula(range.endContainer)
  if (first && first === last) return first.dataset.mathSource
  if (first) range.setStartBefore(first)
  if (last) range.setEndAfter(last)
  if (!first && !last && !range.commonAncestorContainer.querySelector?.(formula)) return null
  const fragment = range.cloneContents()
  if (!fragment.querySelector(formula)) return null

  // Detached fragments have no innerText layout. Preserve paragraph boundaries
  // and hard breaks while skipping the duplicate MathML and positioned glyphs.
  let text = '', breaks = 0
  function append(value) {
    if (!value || (breaks && /^\n+$/.test(value))) return
    if (text && breaks) text += '\n'.repeat(breaks)
    breaks = 0
    text += value
  }
  function visit(node) {
    if (node.nodeType === Node.TEXT_NODE) return append(node.data)
    if (node.nodeType !== Node.ELEMENT_NODE) return
    if (node.matches('button, [hidden], .oc-message-actions, .oc-code > div')) return
    if (node.tagName === 'BR') { text += '\n'; return }
    const lines = node.matches('p,h1,h2,h3,h4,h5,h6') ? 2 :
      node.matches('.math-block,div,pre,li,blockquote,tr,article') ? 1 : 0
    breaks = Math.max(breaks, lines)
    if (node.matches(formula)) append(node.dataset.mathSource)
    else node.childNodes.forEach(visit)
    if (node.matches('td,th') && node.nextElementSibling) append('\t')
    breaks = Math.max(breaks, lines)
  }
  fragment.childNodes.forEach(visit)
  return text
}

export function copyMathSelection(event) {
  if (event.defaultPrevented || !event.clipboardData || event.target.closest?.('input,textarea,[contenteditable=true]')) return
  const text = selectedMathText(window.getSelection())
  if (text === null) return
  event.clipboardData.setData('text/plain', text)
  event.preventDefault()
}
