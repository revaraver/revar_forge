// A local Levenshtein alignment: prefixes and suffixes outside the matched
// span are free. Return the original span, never a reconstructed spelling.
export function nearMatcher(text) {
  if (typeof text !== 'string' || text.length < 4 || text.length > 96 || text.includes('\0')) return null
  const chars = Array.from(text.toLowerCase()), size = chars.length
  if (size < 4 || size > 48 || !/[\p{L}\p{N}]/u.test(text)) return null
  const edits = Math.min(4, Math.floor(size / 4))
  const pattern = chars.map(ch => ch.codePointAt(0))
  // At least one of k+1 disjoint pieces must survive k edits. Most titles
  // can therefore be rejected with a few native substring searches.
  const pieces = new Set()
  for (let i = 0; i <= edits; i++) {
    const start = Math.floor(i * size / (edits + 1)), end = Math.floor((i + 1) * size / (edits + 1))
    pieces.add(chars.slice(start,end).join(''))
  }
  const grams = new Set()
  for (let i = 0; i < size-2; i++) {
    const gram = chars.slice(i,i+3).join('')
    if (/[\p{L}\p{N}]/u.test(gram)) grams.add(gram)
  }
  const costs = new Uint8Array(size+1), offsets = new Uint32Array(size+1)
  const radius=text.length+2*edits
  const next=new Int32Array(pieces.size)
  function find(value) {
    if (!value || value.length < size-edits) return null
    const lower = value.toLowerCase()
    let index=0, at=Infinity
    for (const piece of pieces) {
      const pos=next[index++]=lower.indexOf(piece)
      if (pos>=0 && pos<at) at=pos
    }
    if (at===Infinity) return null
    let distance=edits+1, start=0, end=0, until=0, budget=8192
    // Merge overlapping anchor windows. This avoids running a JS alignment
    // across a long transcript just because one word occurs near the end.
    while (at!==Infinity && budget>0) {
      const fromIndex=Math.max(0,at-radius), stop=Math.min(lower.length,at+radius)
      if (fromIndex>until || !until) {
        for (let j=0; j<=size; j++) { costs[j]=j; offsets[j]=fromIndex }
        until=fromIndex
      }
      while (until<stop) {
        const code=lower.codePointAt(until)
        let diagonal=0, origin=until
        until += code>0xffff ? 2 : 1
        offsets[0]=until
        for (let j=1; j<=size; j++) {
          const above=costs[j], previous=offsets[j]
          let cost=diagonal + (pattern[j-1]===code ? 0 : 1), from=origin
          if (above+1<cost) { cost=above+1; from=previous }
          if (costs[j-1]+1<cost) { cost=costs[j-1]+1; from=offsets[j-1] }
          costs[j]=cost; offsets[j]=from
          diagonal=above; origin=previous
        }
        budget--
        if (costs[size]<distance || (costs[size]===distance && distance<=edits &&
            Math.abs(until-offsets[size]-text.length)<Math.abs(end-start-text.length))) {
          distance=costs[size]; start=offsets[size]; end=until
          if (!distance) break
        }
      }
      if (!distance || until>=lower.length) break
      const last=at
      index=0; at=Infinity
      for (const piece of pieces) {
        let pos=next[index]
        if (pos===last) pos=next[index]=lower.indexOf(piece,last+1)
        if (pos>=0 && pos<at) at=pos
        index++
      }
    }
    if (!end) return null
    // Lowercase expansion (e.g. U+0130) changes UTF-16 offsets.
    if (lower.length!==value.length) {
      let source=0, folded=0
      for (const ch of value) {
        const next=folded+ch.toLowerCase().length
        if (folded<=start && start<next) start=source
        source+=ch.length
        if (next>=end) { end=source; break }
        folded=next
      }
    }
    return {matchedText:value.slice(start,end),distance,start}
  }
  return {grams:[...grams],find}
}
