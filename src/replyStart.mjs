// The projection marks only the final body of each turn with timing, including
// split and resumed answers. Its key may differ from the original message key.
export function replyStart(rows, messages, before = 0) {
  const row = rows.findLast(row => row.timing && !row.parent)
  if (row) return { key: row.key, offset: 14, replyStart: true }

  // Deferred previews can contain tool commentary or omit the answer. Load
  // the nearest candidate and let the next projection classify the whole page.
  for (let i = before - 1; i >= 0; i--) {
    if (messages[i]?.role === 'assistant') return { load: i }
  }
  return null
}
