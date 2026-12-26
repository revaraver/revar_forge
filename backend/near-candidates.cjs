'use strict'
const {nearMatcher} = require('./near-match.mjs')
const {bodySnippet} = require('./conversation-journal.cjs')
const {zstdDecompressSync} = require('node:zlib')

// Separate bounded postings lists keep a common trigram from drowning out
// a rarer one. Both stores use contentless FTS, so fetch text only for the
// highest-overlap rows. No full body scan on a typo, even for very short names.
function nearGroups(db,text,{forge=false,accept}={}) {
  const matcher=nearMatcher(text)
  if (!matcher?.grams.length) return []
  const postings=db.prepare('SELECT rowid FROM search WHERE search MATCH ? ORDER BY rowid DESC LIMIT 1024')
  const counts=new Map()
  const grams=matcher.grams
  const n=Math.min(grams.length,12)
  for (let i=0; i<n; i++) {
    const gram=grams[Math.round(i*(grams.length-1)/Math.max(1,n-1))]
    for (const {rowid} of postings.iterate('"'+gram.replaceAll('"','""')+'"')) counts.set(rowid,(counts.get(rowid)||0)+1)
  }
  if (!counts.size) return []
  const ranked=[...counts.keys()].sort((a,b)=>counts.get(b)-counts.get(a)||b-a)
  const lookup=db.prepare(forge ? `SELECT f.chat id,e.role,e.eid,e.timestamp,e.body FROM events e
    JOIN files f ON f.id=e.file WHERE e.row=? AND e.active=1 AND f.sid=f.chat AND e.body IS NOT NULL` :
    `SELECT c.id,m.role,m.eid,m.pos AS "index",m.timestamp,m.body FROM messages m JOIN catalog c ON c.chat=m.chat WHERE m.row=?`)
  const best=new Map(), attempts=new Map()
  let remaining=2400000, checked=0
  for (const rowid of ranked) {
    if (remaining<=0 || checked>=384) break
    const row=lookup.get(rowid)
    if (!row) continue
    const old=best.get(row.id)
    const tries=attempts.get(row.id)||0
    if (old?.distance===1 || (old && tries>=8)) continue
    attempts.set(row.id,tries+1)
    checked++
    const {body,...hit}=row
    const value=forge ? zstdDecompressSync(body).toString() : Buffer.from(body.buffer,body.byteOffset,body.byteLength).toString()
    remaining-=value.length
    const match=matcher.find(value)
    if (!match || !match.distance || (old && old.distance<=match.distance) || (accept && !accept(row,value))) continue
    const {start,matchedText,distance}=match
    if (hit.eid===null) delete hit.eid
    best.set(hit.id,{...hit,count:1,matchedText,distance,snippet:bodySnippet(value,start,matchedText.length)})
  }
  return [...best.values()]
}
module.exports={nearGroups}
