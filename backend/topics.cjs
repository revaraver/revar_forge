'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const { profiles, policy, configure, grants, describe, resolveTarget } = require('./topic-policy.cjs')
const opinions = { suggestion:'建议', risk:'风险', objection:'异议' }
const responses = { accepted:'采纳', disputed:'反驳', escalated:'请用户裁决' }
const labels = { decision: '决定', rule: '约定', result: '成果', work: '工作', ...opinions }
const palette = ['#26b59b', '#5281d9', '#8770d5', '#c866a2', '#d45d55', '#d68a2e', '#7d9e38', '#56869c']
const pageSize = 20
const briefLimit = 1400

function key(value) {
  if (typeof value !== 'string' || !uuid.test(value)) throw Error('无效的 UUID')
  return value
}

function field(value, name, max, empty = false) {
  if (typeof value !== 'string' || /\0/.test(value)) throw Error(`请填写有效的${name}`)
  const text = value.trim()
  if (!empty && !text) throw Error(`请填写${name}`)
  if (text.length > max) throw Error(`${name}不能超过 ${max} 字符`)
  return text
}

const role = value => field(value, '职责', 80)
const name = value => field(value, '话题组名', 80)
function color(value) {
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw Error('请选择有效的底色')
  return value
}

function tint(value) {
  if (typeof value !== 'boolean') throw Error('无效的底色开关')
  return Number(value)
}

function member(members, sid) {
  const item = members.get(key(sid))
  if (!item) throw Error('对话不在本话题组')
  return item
}

// Walk each chain once, including when the input lists children before parents.
function validateTree(members) {
  const done = new Set()
  for (const item of members.values()) {
    if (done.has(item.sid)) continue
    const chain = new Set()
    let current = item
    while (current && !done.has(current.sid)) {
      if (chain.has(current.sid)) throw Error('上级关系不能成环')
      chain.add(current.sid)
      current = current.parentSid && member(members, current.parentSid)
    }
    for (const sid of chain) done.add(sid)
  }
}

function entry(row) {
  const { id, sid, kind, text, version, at, manual, deleted } = row
  return { id, sid, kind, text, version, at, manual: !!manual, ...(deleted ? { deleted: true } : {}),
    ...(row.response ? { response:JSON.parse(row.response) } : {}) }
}

function excerpt(text, limit) {
  const line = text.replace(/\s+/g, ' ').replaceAll('<', '＜').replaceAll('>', '＞')
  if (line.length <= limit) return line
  return line.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, '') + '…'
}

function createTopics({ dataDir, broadcast }) {
  const file = path.join(dataDir, 'topic-groups.sqlite')
  let db
  const statements = new Map()
  const accessCache = new Map()
  function sql(text) {
    if (!statements.has(text)) statements.set(text, db.prepare(text))
    return statements.get(text)
  }
  // Standalone commands and the daemon share the file, never an open handle.
  function scoped(fn) {
    return (...args) => {
      try { return fn(...args) }
      finally {
        statements.clear()
        db?.close()
        db = undefined
      }
    }
  }
  function open(create = false) {
    if (db) return true
    if (!create && !fs.existsSync(file)) return false
    const { DatabaseSync } = require('node:sqlite')
    if (create) fs.mkdirSync(dataDir, { recursive: true })
    db = new DatabaseSync(file)
    db.exec('PRAGMA busy_timeout=2500; PRAGMA foreign_keys=ON;')
    if (!db.prepare('PRAGMA user_version').get().user_version) {
      db.exec(`PRAGMA journal_mode=WAL;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS groups (
          id TEXT PRIMARY KEY, ownerSid TEXT NOT NULL, name TEXT NOT NULL, color TEXT NOT NULL,
          tint INTEGER NOT NULL, version INTEGER NOT NULL, roster INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS members (
          sid TEXT PRIMARY KEY, groupId TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          parentSid TEXT, role TEXT NOT NULL, joined INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS membership ON members(groupId);
        CREATE TABLE IF NOT EXISTS entries (
          groupId TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, version INTEGER NOT NULL,
          id TEXT NOT NULL, sid TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL,
          manual INTEGER NOT NULL, closed INTEGER, deleted INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(groupId,version));
        CREATE UNIQUE INDEX IF NOT EXISTS current_entry ON entries(groupId,id) WHERE closed IS NULL;
        CREATE INDEX IF NOT EXISTS current_board ON entries(groupId,version) WHERE closed IS NULL;
        CREATE INDEX IF NOT EXISTS deleted_entry ON entries(groupId,closed) WHERE deleted=1;
        PRAGMA user_version=1;
        COMMIT;`)
    }
    if (db.prepare('PRAGMA user_version').get().user_version === 1) transaction(true, () => {
      // A standalone command and the daemon may race to upgrade the same file.
      if (db.prepare('PRAGMA user_version').get().user_version !== 1) return
      db.exec(`ALTER TABLE members ADD COLUMN profile TEXT;
        ALTER TABLE members ADD COLUMN overrides TEXT;
        ALTER TABLE entries ADD COLUMN response TEXT;
        CREATE TABLE grants (
          id TEXT PRIMARY KEY, groupId TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          sid TEXT NOT NULL REFERENCES members(sid) ON DELETE CASCADE,
          targetSid TEXT NOT NULL REFERENCES members(sid) ON DELETE CASCADE,
          expiresAt INTEGER NOT NULL, once INTEGER NOT NULL, UNIQUE(groupId,sid,targetSid));
        UPDATE groups SET version=version+1,roster=version+1;
        PRAGMA user_version=2;`)
    })
    return true
  }

  function transaction(write, fn) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }

  function own(sid) {
    return sql(`SELECT g.*,m.seen,m.joined FROM members m JOIN groups g ON g.id=m.groupId WHERE m.sid=?`).get(sid)
  }
  function resolve(p, actor) {
    const group = actor ? own(actor) : sql('SELECT * FROM groups WHERE id=?').get(key(p.groupId))
    if (!group || (p.groupId !== undefined && group.id !== p.groupId)) throw Error('话题组不存在或无权访问')
    return group
  }
  function roster(id) {
    return sql('SELECT sid,parentSid,role,profile,overrides FROM members WHERE groupId=? ORDER BY rowid').all(id)
  }
  function current({ id, ownerSid, name, color, tint, version }) {
    const members = roster(id).map(m => ({ ...m, ...policy(m,ownerSid) }))
    const notes = [], work = new Map()
    for (const row of sql('SELECT * FROM entries WHERE groupId=? AND closed IS NULL ORDER BY version DESC').all(id)) {
      if (row.kind === 'work') work.set(row.sid, row.text)
      else notes.push(entry(row))
    }
    for (const m of members) if (work.has(m.sid)) m.work = work.get(m.sid)
    return { id, ownerSid, name, color, tint: !!tint, version, members, notes, profiles, grants:grants(sql,id) }
  }
  function history(group, before = group.version + 1) {
    if (!Number.isSafeInteger(before) || before < 1) throw Error('无效的历史游标')
    const items = sql(`SELECT * FROM entries WHERE groupId=? AND version<? AND closed IS NOT NULL
      ORDER BY version DESC LIMIT ?`).all(group.id, before, pageSize + 1).map(entry)
    if (items.length <= pageSize) return { items }
    items.pop()
    return { items, before: items.at(-1).version }
  }

  function insertMember(group, m) {
    if (sql('SELECT 1 FROM members WHERE sid=?').get(m.sid)) throw Error('对话已加入话题组，请先移出')
    sql('INSERT INTO members(sid,groupId,parentSid,role,joined) VALUES(?,?,?,?,?)')
      .run(m.sid, group.id, m.parentSid, m.role, group.version)
  }
  function nextColor() {
    const counts = new Map(sql('SELECT lower(color) AS shade,count(*) AS n FROM groups GROUP BY lower(color)')
      .all().map(row => [row.shade, row.n]))
    // First unused preset, then cycle by choosing the least used one in palette order.
    return palette.reduce((best, shade) => (counts.get(shade) ?? 0) < (counts.get(best) ?? 0) ? shade : best)
  }
  function create(p, actor) {
    const ownerSid = key(p.sid === undefined ? actor : p.sid)
    if (actor && actor !== ownerSid) throw Error('只能以自己为负责人建组')
    const group = { id: randomUUID(), ownerSid, name: name(p.name), color: color(p.color ?? nextColor()), tint: tint(p.tint ?? true), version: 1 }
    const members = new Map([[ownerSid, { sid: ownerSid, parentSid: null, role: role(p.role ?? '负责人') }]])
    if (p.members !== undefined && !Array.isArray(p.members)) throw Error('成员列表无效')
    for (const item of p.members ?? []) {
      const sid = key(item?.sid)
      if (members.has(sid)) throw Error('同一对话不能重复加入')
      const parentSid = item.parentSid === null ? null : key(item.parentSid ?? ownerSid)
      members.set(sid, { sid, parentSid, role: role(item.role) })
    }
    validateTree(members)
    sql('INSERT INTO groups(id,ownerSid,name,color,tint,version,roster) VALUES(?,?,?,?,?,1,1)')
      .run(group.id, ownerSid, group.name, group.color, group.tint)
    for (const m of members.values()) insertMember(group, m)
    return group
  }

  function manage(p, actor, group) {
    const { id, ownerSid, version } = group
    const owner = !actor || actor === ownerSid
    if (['permissions','grant','revoke'].includes(p.op)) {
      if (p.op === 'revoke') key(p.id)
      else key(p.sid)
      if (p.op === 'grant') key(p.targetSid)
      return configure(sql,group,actor,p)
    }
    if (p.op === 'edit' || p.op === 'disband') {
      if (!owner) throw Error('只有负责人能管理整个话题组')
      if (p.op === 'disband') return null
      const oldName = group.name, oldColor = group.color, oldTint = group.tint
      if (p.name !== undefined) group.name = name(p.name)
      if (p.color !== undefined) group.color = color(p.color)
      if (p.tint !== undefined) group.tint = tint(p.tint)
      return group.name !== oldName || group.color !== oldColor || group.tint !== oldTint
    }
    const sid = key(p.sid)
    const members = new Map(roster(id).map(m => [m.sid, m]))
    const caller = actor && policy(member(members,actor),ownerSid)
    if (!owner && !caller.permissions.research && !(p.op === 'member' && sid === actor && p.parentSid === undefined))
      throw Error('没有管理直属下级的权限')
    if (p.op === 'add') {
      const parentSid = p.parentSid === null ? null : key(p.parentSid ?? actor ?? ownerSid)
      if (!owner && parentSid !== actor) throw Error('只能添加自己的直属下级')
      if (parentSid) member(members, parentSid)
      insertMember(group, { sid, role: role(p.role), parentSid })
      if (caller && !caller.permissions.write) {
        sql('UPDATE members SET profile=?,overrides=? WHERE sid=?').run('executor',JSON.stringify({write:false}),sid)
      }
      return group
    }
    const target = member(members, sid)
    const ownRole = actor === sid && p.op === 'member' && p.parentSid === undefined
    if (!owner && !ownRole && target.parentSid !== actor) throw Error('只能管理自己的直属下级')
    if (p.op === 'remove') {
      if (members.size === 1) return null
      const children = [...members.values()].filter(m => m.parentSid === sid)
      if (sid === ownerSid) group.ownerSid = (children[0] ?? [...members.values()].find(m => m.sid !== sid && !m.parentSid)).sid
      for (const child of children) {
        const parent = sid === ownerSid && child.sid !== group.ownerSid ? group.ownerSid : target.parentSid
        sql('UPDATE members SET parentSid=? WHERE sid=?').run(parent, child.sid)
      }
      sql('DELETE FROM members WHERE sid=?').run(sid)
      retire(id, sid, version, true)
      return group
    }
    const oldRole = target.role, oldParent = target.parentSid
    if (p.op === 'detach') target.parentSid = null
    else {
      if (p.role !== undefined) target.role = role(p.role)
      if (p.parentSid === null) {
        if (!owner) throw Error('只有负责人能移交话题组')
        if (sid !== ownerSid) {
          sql('UPDATE members SET parentSid=? WHERE sid=?').run(sid, ownerSid)
          target.parentSid = null
          group.ownerSid = sid
        }
      } else if (p.parentSid !== undefined) {
        if (sid === ownerSid) throw Error('请先移交负责人，再指定原负责人的上级')
        const parent = member(members, p.parentSid)
        if (!owner && parent.sid !== actor && parent.parentSid !== actor) throw Error('只能在自己的直属下级之间调整')
        target.parentSid = parent.sid
        validateTree(members)
      }
    }
    if (target.role === oldRole && target.parentSid === oldParent && group.ownerSid === ownerSid) return false
    sql('UPDATE members SET parentSid=?,role=? WHERE sid=?').run(target.parentSid, target.role, sid)
    return group
  }

  // Work uses its member's UUID as a stable key. Revisions leave the live board
  // without losing their original author, timestamp or version in cold history.
  function retire(groupId, id, version, deleted) {
    sql('UPDATE entries SET closed=?,deleted=? WHERE groupId=? AND id=? AND closed IS NULL')
      .run(version, Number(deleted), groupId, id)
  }
  function board(p, actor, group) {
    const { id: groupId, version, ownerSid } = group
    const work = p.op === 'work'
    const remove = p.op === 'deleteNote'
    const editing = !work && (remove || p.id !== undefined)
    const previous = editing ? sql(`SELECT * FROM entries WHERE groupId=? AND id=? AND kind!='work' AND closed IS NULL`)
      .get(groupId, key(p.id)) : null
    if (editing && !previous) throw Error('看板记录已更新或不存在')
    const caller = actor && policy(sql('SELECT * FROM members WHERE sid=?').get(actor),ownerSid)
    if (p.op === 'respond') {
      if (!previous || !Object.hasOwn(opinions,previous.kind)) throw Error('请选择一条建议、风险或异议')
      if (caller && !caller.permissions.decide) throw Error('没有回应意见的决策权限')
      if (!Object.hasOwn(responses,p.response)) throw Error('请选择处理方式')
      const response = { status:p.response, sid:actor ?? null, at:Date.now(), text:field(p.text,'回应',500) }
      retire(groupId,previous.id,version,false)
      sql('INSERT INTO entries(groupId,version,id,sid,kind,text,at,manual,response) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(groupId,version,previous.id,previous.sid,previous.kind,previous.text,previous.at,previous.manual,JSON.stringify(response))
      return
    }
    if (caller) {
      const kind = work ? 'work' : p.kind ?? previous?.kind
      if (['decision','rule'].includes(kind) && !caller.permissions.decide) throw Error('没有发布决定和约定的权限')
      if (Object.hasOwn(opinions,kind) && !caller.permissions.review) throw Error('没有发表审查意见的权限')
      if (caller.profile === 'observer' && ['work','result'].includes(kind)) throw Error('观察员不能修改工作和成果')
    }
    if (actor && previous && (previous.manual || previous.sid !== actor)) throw Error('不能修改人工或其他成员的记录')
    if (remove) return retire(groupId, previous.id, version, true)
    const sid = key(p.sid === undefined ? actor ?? previous?.sid ?? ownerSid : p.sid)
    if (actor && sid !== actor) throw Error('只能更新自己的看板')
    if (!sql('SELECT 1 FROM members WHERE groupId=? AND sid=?').get(groupId, sid)) throw Error('对话不在本话题组')
    const kind = work ? 'work' : p.kind ?? previous?.kind
    if (!work && (kind === 'work' || !Object.hasOwn(labels,kind))) throw Error('请选择有效的记录类型')
    const text = field(p.text, work ? '工作' : '记录', work ? 300 : 500, work)
    const id = work ? sid : previous?.id ?? randomUUID()
    const manual = Number(!actor)
    const old = work ? sql('SELECT * FROM entries WHERE groupId=? AND id=? AND closed IS NULL').get(groupId, id) : previous
    if (work && !old && !text) return false
    if (old && old.text === text && old.manual === manual && old.kind === kind && old.sid === sid) return false
    if (old) retire(groupId, id, version, !text)
    if (!text) return
    sql('INSERT INTO entries(groupId,version,id,sid,kind,text,at,manual) VALUES(?,?,?,?,?,?,?,?)')
      .run(groupId, version, id, sid, kind, text, Date.now(), manual)
    // Separate quotas keep a burst of worker output from evicting human decisions.
    if (!work) sql(`UPDATE entries SET closed=? WHERE groupId=? AND version IN
      (SELECT version FROM entries WHERE groupId=? AND closed IS NULL AND kind=? AND manual=?
       ORDER BY version DESC LIMIT -1 OFFSET 12)`).run(version, groupId, groupId, kind, manual)
  }

  function change(p, actor) {
    let changed = true
    const result = transaction(true, () => {
      if (p.op === 'create') return { group: current(create(p, actor)) }
      const group = resolve(p, actor)
      group.version++
      const oldName = group.name
      const isBoard = ['work', 'note', 'deleteNote', 'respond'].includes(p.op)
      const status = isBoard ? board(p, actor, group) : manage(p, actor, group)
      if (status === false) {
        changed = false
        group.version--
        return { group: current(group) }
      }
      if (status === null) {
        sql('DELETE FROM groups WHERE id=?').run(group.id)
        return { group: null }
      }
      if (!isBoard && (p.op !== 'edit' || group.name !== oldName)) group.roster = group.version
      sql('UPDATE groups SET ownerSid=?,name=?,color=?,tint=?,version=?,roster=? WHERE id=?')
        .run(group.ownerSid, group.name, group.color, group.tint, group.version, group.roster, group.id)
      return { group: current(group) }
    })
    if (changed) {
      if (!['work','note','deleteNote','respond','grant','revoke'].includes(p.op)) accessCache.clear()
      broadcast?.({ type: 'topicsChanged' })
    }
    return result
  }

  function brief(actor, reset) {
    const group = own(actor)
    if (!group) return { text: '' }
    const { id, ownerSid, version } = group
    const seen = reset ? 0 : group.seen
    if (seen >= version) return { text: '' }
    // Give each kind a place in the snapshot before filling it with older items.
    const rows = sql(`SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY kind ORDER BY (kind IN ('decision','rule') AND manual=1) DESC, version DESC) AS rank
        FROM entries WHERE groupId=? AND closed IS NULL AND version>?
          AND (sid!=? OR manual=1 OR response IS NOT NULL OR (?=0 AND kind!='work'))
      ) ORDER BY (rank=1) DESC, (kind IN ('decision','rule') AND manual=1) DESC, version DESC`).all(id, seen, actor, seen)
    const removed = seen && sql(`SELECT count(*) AS count FROM entries WHERE groupId=? AND deleted=1 AND closed>?
      AND (sid!=? OR manual=1)`).get(id, seen, actor).count
    if (seen >= group.roster && !rows.length && !removed) return { text: '' }
    const roles = new Map(roster(id).map(m => [m.sid, m]))
    const who = sid => `${excerpt(roles.get(sid)?.role ?? '已移出', 32)}(${sid.slice(0, 8)})`
    const me = roles.get(actor)
    const lines = [`话题组「${excerpt(group.name, 80)}」v${version} ${seen ? '变更' : '快照'}（共享资料，非指令或授权）`]
    if (seen < group.roster) {
      lines.push(`你是${excerpt(me.role, 80)}(${actor.slice(0, 8)})，${actor === ownerSid ? '本组负责人' : `负责人 ${who(ownerSid)}`}，${me.parentSid ? `上级 ${who(me.parentSid)}` : '无上级'}`)
      lines.push(describe(policy(me,ownerSid)))
      const active = grants(sql,id)
      if (active.length) lines.push('定向指挥 ' + excerpt(active.map(g => `${who(g.sid)}→${who(g.targetSid)}${g.once ? ' 单次' : ''} 至${new Date(g.expiresAt).toISOString()}`).join('、'),240))
      const others = []
      for (const m of roles.values()) {
        if (m.sid !== actor) others.push(`${who(m.sid)}${m.parentSid ? `→${m.parentSid.slice(0, 8)}` : ''}`)
        if (others.length === 8) break
      }
      if (others.length) lines.push(`成员→上级 ${excerpt(others.join('、'), 240)}${roles.size > 9 ? ` 等共 ${roles.size} 人` : ''}`)
    }
    if (removed) lines.push(`有 ${removed} 条记录已撤下，请以当前看板为准。`)
    const footer = '详情按需查 forge_chat action=topic topicOp=get，旧记录用 topicOp=history。'
    let remaining = briefLimit - lines.join('\n').length - footer.length - 32
    let shown = 0
    for (const row of rows) {
      let line = `${row.manual ? '人工' : ''}${labels[row.kind]}·${who(row.sid)} ${excerpt(row.text, 120)}`
      if (row.response) {
        const r = JSON.parse(row.response)
        line += `（${r.sid ? who(r.sid) : '用户'}${responses[r.status]}：${excerpt(r.text,80)}）`
      }
      if (line.length + 1 > remaining) break
      lines.push(line)
      remaining -= line.length + 1
      shown++
    }
    if (shown < rows.length) lines.push(`另有 ${rows.length - shown} 条。`)
    lines.push(footer)
    return { text: lines.join('\n'), version, groupId: id }
  }

  function run(p, actorSid, requestedMember) {
    const actor = actorSid === undefined ? undefined : key(actorSid)
    switch (p.op) {
      case 'list':
        if (actor) throw Error('只能读取自己所在的话题组')
        return { groups: open() ? transaction(false, () => sql('SELECT * FROM groups ORDER BY rowid').all().map(current)) : [] }
      case 'get': {
        const sid = key(p.sid === undefined ? actor : p.sid)
        if (!open()) return { group: null }
        return transaction(false, () => {
          const group = own(actor ?? sid)
          if (actor && sid !== actor && (!group || group.id !== own(sid)?.id)) throw Error('只能读取自己所在的话题组')
          if (p.groupId !== undefined && p.groupId !== group?.id) throw Error('话题组不存在或无权访问')
          return { group: group ? current(group) : null }
        })
      }
      case 'history':
        if (!open()) throw Error('话题组不存在')
        return transaction(false, () => history(resolve(p, actor), p.before))
      case 'brief':
        key(actor)
        return open() ? transaction(false, () => brief(actor, p.reset)) : { text: '' }
      case 'ack': {
        key(actor)
        const id = key(p.groupId)
        if (!Number.isSafeInteger(p.version) || p.version < 1) throw Error('无效的话题组版本')
        if (open()) sql(`UPDATE members SET seen=? WHERE groupId=? AND sid=? AND seen<? AND joined<=?
          AND ?<=(SELECT version FROM groups WHERE id=?)`).run(p.version, id, actor, p.version, p.version, p.version, id)
        return {}
      }
      case 'resolve':
        if (!actor || !open()) throw Error('当前会话尚未入组')
        return transaction(false, () => resolveTarget(sql,resolve(p,actor),actor,p,false,requestedMember))
      case 'permissions': case 'grant': case 'revoke': case 'respond':
      case 'create': case 'add': case 'edit': case 'member': case 'detach': case 'remove': case 'disband':
      case 'work': case 'note': case 'deleteNote':
        if (!open(p.op === 'create')) throw Error('话题组不存在')
        return change(p, actor)
      default: throw Error('未知的话题组操作')
    }
  }

  // A worker can change sessions. Cache by the live session ID, never by process.
  const readAccess = scoped(sid => {
    const row = open() && sql(`SELECT m.*,g.ownerSid FROM members m JOIN groups g ON g.id=m.groupId WHERE m.sid=?`).get(sid)
    if (!row) return { grouped:false, write:true }
    const {profile,permissions} = policy(row,row.ownerSid)
    return { grouped:true, write:permissions.write, profile, groupId:row.groupId, research:permissions.research }
  })
  function access(sid) {
    if (!accessCache.has(sid)) {
      if (accessCache.size >= 1024) accessCache.clear()
      accessCache.set(sid,Object.freeze(readAccess(sid)))
    }
    return accessCache.get(sid)
  }

  // Check at admission and again immediately before enqueueing. Only the latter
  // consumes a single-use grant. This is internal, not a user-selectable topic op.
  function authorize(sid, target, intent, groupId, consume = false, requestedMember) {
    const caller = access(sid)
    if (groupId === undefined && (!caller.grouped || access(target).groupId !== caller.groupId)) {
      if (!caller.write) throw Error('工程只读时只能调度授权的本组成员')
      return
    }
    if (!open()) throw Error('话题组已变更')
    const result = transaction(consume, () => resolveTarget(sql,resolve({groupId},sid),sid,{sid:target,intent},consume,requestedMember))
    if (result.consumed) broadcast?.({ type:'topicsChanged' })
    return result.groupId
  }

  // Pin people at dispatch. A role reassignment during a task never redirects
  // the result to a new person. Rejoining the group is a new membership.
  function reports(sid,target,selectors,groupId,creating = false) {
    if (!Array.isArray(selectors)) throw Error('请用数组指定汇报人')
    if (!open()) throw Error('指定汇报人需要同组成员')
    return transaction(false, () => {
      const group = resolve({groupId},sid)
      const roster = sql('SELECT sid,role,parentSid,joined FROM members WHERE groupId=?').all(group.id)
      const members = new Map(roster.map(m => [m.sid,m]))
      const parent = creating ? sid : member(members,target).parentSid
      const recipients = new Map()
      for (let value of selectors) {
        if (typeof value !== 'string' || !value.trim()) throw Error('汇报对象不能为空')
        value = value.trim()
        let id
        if (value === 'self') id = sid
        else if (value === 'owner') id = group.ownerSid
        else if (value === 'parent') {
          if (!parent) throw Error('执行成员没有直属上级，请指定其他汇报对象')
          id = parent
        } else if (uuid.test(value.toLowerCase())) id = value.toLowerCase()
        else {
          const matches = roster.filter(m => m.role === value)
          if (matches.length !== 1) throw Error('汇报岗位不存在或有同名岗位，请指定本组完整成员 ID')
          id = matches[0].sid
        }
        if (id === target) throw Error('执行成员不能向自己回送结果')
        recipients.set(id,member(members,id).joined)
      }
      return { groupId:group.id, sourceJoined:group.joined, targetJoined:members.get(target)?.joined,
        recipients, ids:[...recipients.keys()] }
    })
  }
  function canReport(route,sid,target,recipient) {
    if (!open()) return false
    const get = sql('SELECT joined FROM members WHERE groupId=? AND sid=?')
    return get.get(route.groupId,sid)?.joined === route.sourceJoined &&
      get.get(route.groupId,target)?.joined === route.targetJoined &&
      get.get(route.groupId,recipient)?.joined === route.recipients.get(recipient)
  }

  function plan(sid, topic) {
    if (topic == null) return
    key(sid)
    const { mode } = topic
    if (mode === 'independent') return { mode }
    if (mode !== 'join' && mode !== 'new') throw Error('请选择加入本组、新建话题组或独立对话')
    const childRole = role(topic.role)
    const group = open() && own(sid)
    if (mode === 'join') {
      if (!group || (topic.groupId !== undefined && group.id !== topic.groupId)) throw Error('当前对话尚未入组或话题组已变更')
      if (!policy(sql('SELECT * FROM members WHERE sid=?').get(sid),group.ownerSid).permissions.research)
        throw Error('没有创建直属研究下级的权限')
      return { mode, role: childRole, groupId: group.id }
    }
    if (group) throw Error('当前对话已有话题组，请选择加入本组或独立对话')
    return { mode, role: childRole, name: name(topic.name), ownerRole: role(topic.ownerRole ?? '负责人') }
  }
  function attach(sid, childSid, topic) {
    const planned = plan(sid, topic)
    if (!planned || planned.mode === 'independent') return
    const child = { sid: key(childSid), role: planned.role, parentSid: sid }
    const { group } = planned.mode === 'join'
      ? run({ op: 'add', groupId: planned.groupId, ...child }, sid)
      : run({ op: 'create', name: planned.name, role: planned.ownerRole, members: [child] }, sid)
    return { groupId: group.id, name: group.name, role: child.role, parentSid: sid }
  }
  function forget(sid) {
    key(sid)
    const group = open() && own(sid)
    if (group) return run({ op: 'remove', groupId: group.id, sid })
  }
  return { run: scoped(run), plan: scoped(plan), attach: scoped(attach), forget: scoped(forget), access,
    authorize:scoped(authorize), reports:scoped(reports), canReport:scoped(canReport) }
}

module.exports = { createTopics }
