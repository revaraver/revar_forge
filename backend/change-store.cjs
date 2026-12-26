'use strict'

const { DatabaseSync } = require('node:sqlite')
const path = require('node:path')
const { hash, keyOf, limit } = require('./change-files.cjs')
const { kindOf } = require('./change-artifacts.cjs')

module.exports = function changeStore(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'changes.sqlite'))
  db.exec(`PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=2500;
    CREATE TABLE IF NOT EXISTS scopes (project TEXT, sid TEXT, value TEXT NOT NULL, PRIMARY KEY(project,sid));
    CREATE TABLE IF NOT EXISTS blobs (digest TEXT PRIMARY KEY, bytes BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, sid TEXT, turn TEXT, title TEXT, timestamp INTEGER,
      time INTEGER, name TEXT, path TEXT, tool TEXT, old TEXT, new TEXT, oldMode INTEGER, newMode INTEGER, note TEXT);
    CREATE INDEX IF NOT EXISTS revision_session ON revisions(sid,project,id);
    CREATE INDEX IF NOT EXISTS revision_project ON revisions(project,time);
    CREATE INDEX IF NOT EXISTS revision_file ON revisions(project,name,id);
    CREATE INDEX IF NOT EXISTS revision_old ON revisions(old);
    CREATE INDEX IF NOT EXISTS revision_new ON revisions(new);
    CREATE TABLE IF NOT EXISTS artifacts (
      id INTEGER PRIMARY KEY, project TEXT, sid TEXT, name TEXT, path TEXT, kind TEXT, time INTEGER,
      timestamp INTEGER, tool TEXT, params TEXT, size INTEGER, UNIQUE(project,sid,name));
    CREATE INDEX IF NOT EXISTS artifact_session ON artifacts(sid,time);
    CREATE INDEX IF NOT EXISTS artifact_project ON artifacts(project,time);
    CREATE INDEX IF NOT EXISTS artifact_time ON artifacts(time);`)
  const sql = query => db.prepare(query)
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); db.exec('COMMIT'); return result }
    catch (error) { db.exec('ROLLBACK'); throw error }
  }
  function policy(project, sid) {
    const record = sql('SELECT value FROM scopes WHERE project=? AND sid=?').get(project, sid)
    return record ? JSON.parse(record.value) : { readOnly: false, allowed: [], protected: [], ...(sid ? {} : { days: 30, capacity: 128 }) }
  }
  function setPolicy(project, sid, value) {
    sql('INSERT OR REPLACE INTO scopes VALUES(?,?,?)').run(project, sid, JSON.stringify(value))
  }
  function usage(project) {
    return sql(`SELECT coalesce(sum(length(bytes)),0) AS total FROM blobs WHERE digest IN
      (SELECT old FROM revisions WHERE project=? UNION SELECT new FROM revisions WHERE project=?)`).get(project, project).total
  }
  function prune(project) {
    const { days, capacity } = policy(project, '')
    sql('DELETE FROM revisions WHERE project=? AND time<?').run(project, Date.now() - days * 86400000)
    sql(`DELETE FROM revisions WHERE project=? AND id <= (SELECT id FROM revisions WHERE project=? ORDER BY id DESC LIMIT 1 OFFSET 3000)`).run(project, project)
    if (usage(project) > capacity * limit) {
      // Count each content-addressed snapshot once per project, newest first.
      const list = sql(`SELECT r.id,r.old,r.new,length(a.bytes) AS a,length(b.bytes) AS b FROM revisions r
        LEFT JOIN blobs a ON a.digest=r.old LEFT JOIN blobs b ON b.digest=r.new WHERE r.project=? ORDER BY r.id DESC`).all(project)
      const seen = new Set()
      let bytes = 0
      for (const row of list) {
        for (const [digest, size] of [[row.old, row.a], [row.new, row.b]]) {
          if (!digest || seen.has(digest)) continue
          bytes += size; seen.add(digest)
        }
        if (bytes > capacity * limit) {
          sql('DELETE FROM revisions WHERE project=? AND id<=?').run(project, row.id)
          break
        }
      }
    }
    db.exec(`DELETE FROM blobs WHERE NOT EXISTS (SELECT 1 FROM revisions WHERE old=digest)
      AND NOT EXISTS (SELECT 1 FROM revisions WHERE new=digest)`)
  }
  const putArtifact = sql(`INSERT INTO artifacts(project,sid,name,path,kind,time,timestamp,tool,params,size) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(project,sid,name) DO UPDATE SET path=excluded.path,kind=excluded.kind,time=excluded.time,
    timestamp=excluded.timestamp,tool=excluded.tool,params=excluded.params,size=excluded.size
    WHERE (excluded.time >= artifacts.time AND (excluded.tool <> '引用' OR artifacts.tool = '引用'))
      OR (excluded.tool <> '引用' AND artifacts.tool = '引用')`)
  function artifact(context, file, size, tool, params = '') {
    const { project, sid, time, timestamp } = context
    return putArtifact.run(project, sid, keyOf(file), file, kindOf(file), time, timestamp ?? null, tool, params, size).changes
  }
  function trimArtifacts(sid) {
    sql('DELETE FROM artifacts WHERE id IN (SELECT id FROM artifacts WHERE sid=? ORDER BY time DESC LIMIT -1 OFFSET 4096)').run(sid)
  }
  function latest(project, file) {
    return sql('SELECT * FROM revisions WHERE project=? AND name=? ORDER BY id DESC LIMIT 1').get(project, keyOf(file))
  }
  const putBlob = sql('INSERT OR IGNORE INTO blobs VALUES(?,?)')
  function record(context, file, before, after, note = '') {
    if (!note && before.hash === after.hash) return false
    const { project, sid, turn, title, timestamp, time, tool } = context
    const previous = latest(project, file)
    // OMP may prepare several calls against the same pre-batch image before
    // executing those calls in file order. Keep a single inverse in that case.
    const continuous = previous && (previous.new === before.hash || (previous.time >= context.started && previous.old === before.hash))
    const chain = continuous && !previous.note && !note && previous.sid === sid && previous.turn === turn && tool !== '恢复'
    if (!note) {
      if (chain) sql('DELETE FROM revisions WHERE id=?').run(previous.id)
      else if (before.hash) putBlob.run(before.hash, before.data)
      if (after.hash) putBlob.run(after.hash, after.data)
    }
    const old = chain ? previous.old : before.hash
    if (note || old !== after.hash) {
      sql(`INSERT INTO revisions(project,sid,turn,title,timestamp,time,name,path,tool,old,new,oldMode,newMode,note)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(project, sid, turn, title, timestamp ?? null, time, keyOf(file), file, tool,
        note ? null : old, note ? null : after.hash, (chain ? previous.oldMode : before.mode) ?? null, after.mode ?? null, note)
    }
    if (after.hash && tool !== '恢复') artifact(context, file, after.size, tool)
    return true
  }
  function forkPolicy(project,sid,next) {
    const result=sql('INSERT INTO scopes SELECT project,?,value FROM scopes WHERE project=? AND sid=?').run(next,project,sid)
    if(result.changes)return ()=>sql('DELETE FROM scopes WHERE project=? AND sid=?').run(project,next)
  }
  return { policy, setPolicy, forkPolicy, usage, prune, transaction, record, latest, ...reader(db), artifact, trimArtifacts, artifacts,
    item: id => sql('SELECT * FROM artifacts WHERE id=?').get(id),
    expire() { for (const { project } of sql('SELECT DISTINCT project FROM revisions').all()) transaction(() => prune(project)) },
    close() { db.close() } }

  function artifacts({ sid, project }, scope, since, until) {
    const condition = scope === 'all' ? '' : scope === 'project' ? ' AND project=?' : ' AND sid=?'
    return sql(`SELECT id,project,sid,path,kind,time,timestamp,tool,size FROM artifacts WHERE time>=? AND time<?${condition}
      ORDER BY time DESC LIMIT 4096`).all(since, until, ...(condition ? [scope === 'project' ? project : sid] : []))
  }
}

function reader(db) {
  const sql = query => db.prepare(query)
  function load(digest, mode) {
    if (!digest) return { hash: null, size: 0 }
    const bytes = sql('SELECT bytes FROM blobs WHERE digest=?').get(digest)?.bytes
    if (!bytes || hash(bytes) !== digest) throw Error('恢复点不可用或内容校验失败')
    return { hash: digest, size: bytes.length, data: bytes, mode }
  }
  function revision({ project, sid }, id) {
    const row = sql('SELECT * FROM revisions WHERE id=? AND project=? AND sid=?').get(id, project, sid)
    if (!row) throw Error('恢复点已更新或过期，请刷新列表')
    if (row.note) throw Error(row.note)
    return { row, before: load(row.old, row.oldMode), after: load(row.new, row.newMode) }
  }
  function list({ project, sid }) {
    return sql(`SELECT id,turn,title,timestamp,time,path,tool,note,
      CASE WHEN note<>'' THEN '?' WHEN old IS NULL THEN 'A' WHEN new IS NULL THEN 'D' ELSE 'M' END AS status
      FROM revisions WHERE project=? AND sid=? ORDER BY id DESC`).all(project, sid)
  }
  return { revision, list }
}

module.exports.readSnapshot = function readSnapshot(dataDir, fn) {
  const db = new DatabaseSync(path.join(dataDir, 'changes.sqlite'), { readOnly: true })
  try {
    db.exec('BEGIN')
    return fn(reader(db))
  } finally { db.close() }
}
