'use strict'
const fs = require('node:fs')
const {DatabaseSync} = require('node:sqlite')
const {bodySnippet} = require('./conversation-journal.cjs')

const APPLICATION = 0x46534958 // FSIX, never migrate a conversation or source database
const VERSION = 1
const CONTEXT = 6000
const schema = `
CREATE TABLE catalog(chat INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
  updated REAL NOT NULL, stamp TEXT NOT NULL, partial INTEGER NOT NULL, messages INTEGER NOT NULL) STRICT;
CREATE TABLE messages(row INTEGER PRIMARY KEY, chat INTEGER NOT NULL REFERENCES catalog ON DELETE CASCADE,
  pos INTEGER NOT NULL CHECK(pos>=0), role TEXT NOT NULL CHECK(role IN ('user','assistant')),
  timestamp REAL, eid TEXT, body BLOB NOT NULL, UNIQUE(chat,pos)) STRICT;
CREATE VIRTUAL TABLE search USING fts5(text,content='',contentless_delete=1,detail=none,
  tokenize='trigram case_sensitive 1');
INSERT INTO search(search,rank) VALUES('secure-delete',1);
CREATE TRIGGER drop_text AFTER DELETE ON messages BEGIN
  DELETE FROM search WHERE rowid=old.row;
END;
CREATE TABLE state(updated INTEGER NOT NULL) STRICT;
INSERT INTO state VALUES(0);
PRAGMA application_id=${APPLICATION};
PRAGMA user_version=${VERSION};`

function initialize(db) {
  const {application_id:app} = db.prepare('PRAGMA application_id').get()
  const {user_version:version} = db.prepare('PRAGMA user_version').get()
  if (app === APPLICATION) {
    if (version === VERSION) return
    if (version > VERSION) throw Error('正文索引版本过新')
    // Derived rows and their source stamps must be invalidated together.
    db.exec(`DROP TABLE IF EXISTS search; DROP TABLE IF EXISTS messages;
      DROP TABLE IF EXISTS catalog; DROP TABLE IF EXISTS state;`)
  } else if (app || version || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
    throw Error('文件不是外部会话正文索引')
  }
  db.exec(schema)
}

// detail=none stores each trigram once per message. FTS supplies candidates,
// never the final match. Bound the expression even when pasting a long passage.
function trigrams(query) {
  const terms = new Set()
  let remaining = 12
  for (const [,term] of query.matchAll(/(?=(...))/gsu)) {
    terms.add('"' + term.replaceAll('\0',' ').replaceAll('"','""') + '"')
    if (--remaining === 0) break
  }
  return [...terms].join(' AND ')
}

// SQLite TEXT reads can truncate at NUL. Keep one copy of the original UTF-8
// bytes, also allowing native instr(blob,blob) for short Chinese searches.
function decode(body) {
  return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString()
}

function searchStatement(db, indexed, folded) {
  const from = indexed ? 'search CROSS JOIN messages m ON m.row=search.rowid WHERE search MATCH ? AND' : 'messages m WHERE'
  const body = folded ? 'CAST(fold(m.body) AS BLOB)' : 'm.body'
  // Do the count and select the newest source position before returning any
  // message text. A one-character query can match nearly the entire archive.
  return db.prepare(`WITH hits AS (
      SELECT m.chat, max(m.pos) pos, count(*) count FROM ${from} instr(${body},CAST(? AS BLOB))
      GROUP BY m.chat
    ) SELECT c.id,m.role,m.eid,m.pos AS "index",m.timestamp,h.count,m.body
      FROM hits h JOIN catalog c ON c.chat=h.chat JOIN messages m ON m.chat=h.chat AND m.pos=h.pos`)
}

function matchOffset(value, query) {
  const lower = value.toLowerCase(), pos = lower.indexOf(query)
  if (pos < 0 || lower.length === value.length) return pos
  // Unicode lowercasing can expand U+0130 before the hit.
  let start = 0, offset = 0
  for (const ch of value) {
    offset += ch.toLowerCase().length
    if (offset > pos) break
    start += ch.length
  }
  return start
}

function crop(value, start, length) {
  let end = start + length
  if (start > 0 && /[\uDC00-\uDFFF]/.test(value[start])) start++
  if (end < value.length && /[\uDC00-\uDFFF]/.test(value[end])) end--
  return value.slice(start, end)
}

function excerpt(rows, pivot, query) {
  const messages = rows.map(({role,body}) => ({role,text:decode(body)}))
  const pos = pivot < 0 ? -1 : matchOffset(messages[pivot].text, query)
  if (pivot >= 0 && pos < 0) return []
  if (messages.reduce((n,m) => n + m.text.length,0) <= CONTEXT) return messages
  // Reserve room for the full keyword, then share unused space from shorter
  // messages. Keep the ends facing the hit, or the newest text for a title.
  const reserved = pivot < 0 ? 0 : Math.min(query.length, CONTEXT)
  let remaining = CONTEXT - reserved
  const order = messages.map(({text},i) => ({i, size:text.length - (i === pivot ? reserved : 0)}))
    .sort((a,b) => a.size - b.size)
  for (let n = 0; n < order.length; n++) {
    const {i} = order[n], {text} = messages[i]
    const length = Math.min(text.length, Math.floor(remaining / (order.length - n)) + (i === pivot ? reserved : 0))
    let start = pivot < 0 || i < pivot ? text.length - length : 0
    if (i === pivot) start = Math.max(0, Math.min(text.length - length, pos - Math.floor((length - reserved) / 2)))
    messages[i].text = crop(text, start, length)
    remaining -= messages[i].text.length - (i === pivot ? reserved : 0)
  }
  return messages.filter(message => message.text)
}

class SearchIndexStore {
  constructor(file) {
    const stat = fs.lstatSync(file, {throwIfNoEntry:false})
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('非法正文索引文件')
    const db = this._db = new DatabaseSync(file, {timeout:3000})
    try {
      // SQLite fixes the pointer-map layout when the first write transaction starts.
      if (!stat?.size) db.exec('PRAGMA auto_vacuum=FULL')
      db.exec('PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON')
      this._transaction(() => initialize(db))
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=4194304')
      db.function('fold', {deterministic:true}, body => decode(body).toLowerCase())
      this._catalog = db.prepare('SELECT id,title,updated,stamp,partial FROM catalog ORDER BY updated DESC,id')
      this._remove = db.prepare('DELETE FROM catalog WHERE id=?')
      this._insert = db.prepare('INSERT INTO catalog(id,title,updated,stamp,partial,messages) VALUES(?,?,?,?,?,?)')
      this._message = db.prepare('INSERT INTO messages(chat,pos,role,timestamp,eid,body) VALUES(?,?,?,?,?,CAST(? AS BLOB))')
      this._index = db.prepare('INSERT INTO search(rowid,text) VALUES(?,?)')
      this._touch = db.prepare('UPDATE state SET updated=?')
      this._stats = db.prepare(`SELECT (SELECT coalesce(sum(messages),0) FROM catalog) messages,
        page_count*page_size bytes, updated FROM state,pragma_page_count,pragma_page_size`)
      this._queries = new Map()
      this._tail = db.prepare(`SELECT m.role,m.body,c.title FROM catalog c JOIN messages m ON m.chat=c.chat
        WHERE c.id=? ORDER BY m.pos DESC LIMIT 5`)
      this._around = db.prepare(`WITH target AS (SELECT chat FROM catalog WHERE id=?),
        before AS (SELECT pos,role,body FROM messages WHERE chat=(SELECT chat FROM target) AND pos<? ORDER BY pos DESC LIMIT 2),
        after AS (SELECT pos,role,body FROM messages WHERE chat=(SELECT chat FROM target) AND pos>=? ORDER BY pos LIMIT 3)
        SELECT * FROM before UNION ALL SELECT * FROM after ORDER BY pos`)
    } catch (error) { db.close(); throw error }
  }

  _transaction(fn) {
    this._db.exec('BEGIN IMMEDIATE')
    try { fn(); this._db.exec('COMMIT') }
    catch (error) {
      if (this._db.isTransaction) this._db.exec('ROLLBACK')
      throw error
    }
  }

  catalog() {
    return this._catalog.all().map(({partial,...row}) => ({...row,partial:!!partial}))
  }

  replace({id,title,updated,stamp}, {messages,partial}) {
    this._transaction(() => {
      this._remove.run(id)
      const chat = this._insert.run(id,title,updated,stamp,+!!partial,messages.length).lastInsertRowid
      for (const {index,role,timestamp,eid,text} of messages) {
        const row = this._message.run(chat,index,role,timestamp ?? null,eid ?? null,text).lastInsertRowid
        this._index.run(row,text.toLowerCase().replaceAll('\0',' '))
      }
      this._touch.run(Date.now())
    })
  }

  remove(ids) {
    if (!ids.length) return
    this._transaction(() => {
      let changed = 0
      for (const id of ids) changed += this._remove.run(id).changes
      if (changed) this._touch.run(Date.now())
    })
  }

  stats() { return {...this._stats.get()} }

  search(text,near=false) {
    if (near) return require('./near-candidates.cjs').nearGroups(this._db,text)
    if (!text) return []
    const query = text.toLowerCase(), match = trigrams(query)
    const folded = query.toUpperCase() !== query || query.includes('\u0307')
    const key = `${!!match}:${folded}`
    if (!this._queries.has(key)) this._queries.set(key,searchStatement(this._db,!!match,folded))
    const stmt = this._queries.get(key)
    const rows = match ? stmt.iterate(match,query) : stmt.iterate(query)
    const result = []
    for (const {body,eid,...group} of rows) {
      const value = decode(body)
      if (eid !== null) group.eid = eid
      group.snippet = bodySnippet(value,matchOffset(value,query),query.length)
      result.push(group)
    }
    return result
  }

  context(id,index,text) {
    if (!text) return []
    const query = text.toLowerCase()
    if (index === null) {
      const rows = this._tail.all(id)
      if (!rows[0]?.title.toLowerCase().includes(query)) return []
      return excerpt(rows.reverse(),-1,query)
    }
    const rows = this._around.all(id,index,index)
    const pivot = rows.findIndex(row => row.pos === index)
    return pivot < 0 ? [] : excerpt(rows,pivot,query)
  }

  close() { if (this._db.isOpen) this._db.close() }
}

module.exports = {SearchIndexStore}
