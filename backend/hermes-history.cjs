'use strict'
const path = require('node:path')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { Worker, parentPort, workerData } = require('node:worker_threads')

// hermes_state_ids.py: interactive, gateway and imported sessions use 6, 8 and 12 hex digits.
// Cron and /bg ids deliberately aren't accepted, even if a row inherited an interactive source.
const validId = /^(?:\d{8}_\d{6}_[a-f0-9]{6}(?:[a-f0-9]{2}|[a-f0-9]{6})?|(?:room_|run_)[a-f0-9]{32}|api_\d{9,}_[a-f0-9]{8}|api-[a-f0-9]{16}|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/
const internal = new Set(['kanban', 'tool', 'oneshot', 'cron', 'subagent', 'delegate', 'background', 'bg', 'heartbeat', 'scheduler'])
const notice = 'Hermes 历史只读，仅显示可恢复的用户和助手文字，不含工具调用、思考过程及附件。'
const clean = value => typeof value === 'string' ? value.trim() : ''
function millis(time) {
  const n = Number(time)
  return n > 0 && n < 8640000000000000 ? Math.round(n < 1e11 ? n * 1000 : n) : 0
}
function json(text) {
  try { return JSON.parse(text) } catch { return null }
}

// Hermes stores structured parts behind a literal NUL. Read as bytes so SQLite bindings
// that terminate TEXT at NUL don't turn an entire multimodal prompt into an empty row.
const prefix = '\x00json:'
const decoder = new TextDecoder()
function publicPart(part) {
  return !part.hidden && !part.thought && !part.model_only && part.display_kind !== 'hidden' &&
    !part.display_metadata?.model_only && !part.display_metadata?.presentation_suppressed && !part.display_metadata?.hidden
}
function body(bytes, status) {
  if (!bytes) return ''
  const raw = decoder.decode(bytes)
  let value
  if (raw.startsWith(prefix)) {
    value = json(raw.slice(prefix.length))
    if (value == null && status) status.partial = true
  } else {
    // Some imports contain bare JSON parts. Preserve ordinary user-authored JSON.
    if (!/^\s*\[?\s*\{/.test(raw)) return raw
    value = json(raw)
    if (!(Array.isArray(value) ? value.some(p => p?.type) : value?.type)) return raw
  }
  if (typeof value === 'string') return value
  const parts = []
  for (const part of Array.isArray(value) ? value : [value]) {
    if (typeof part === 'string') parts.push(part)
    else if (typeof part?.text === 'string' && publicPart(part) &&
      (part.type == null || part.type === 'text' || part.type === 'input_text' || part.type === 'output_text'))
      parts.push(part.text)
  }
  return parts.join('\n')
}

function finalAnswer(raw) {
  const items = raw && json(raw)
  if (!Array.isArray(items)) return ''
  return items.filter(item => item?.type === 'message' && item.role === 'assistant' && publicPart(item) &&
    (item.phase == null || item.phase === 'final_answer' || item.phase === 'final') && Array.isArray(item.content))
    .map(item => item.content.filter(p => p?.type === 'output_text' && typeof p.text === 'string' && publicPart(p))
      .map(p => p.text).join('')).join('\n')
}

// Older providers embedded private blocks in the answer itself. A truncated open block
// consumes the remaining text, and an orphan closer discards the untrusted prefix.
function withoutInternalBlocks(text) {
  if (!text.includes('<')) return text
  const tags = /<(\/?)(?:[\w.-]+:)?(?:think|thinking|reasoning|reasoning_scratchpad|thought|analysis|思考|反思|推理|推敲|tool_calls?|tool_result|tool_use|function_calls?|function(?=\s+name\s*=|>)|system|system-reminder|hidden)(?=[\s>])[^>]*>/gi
  let depth = 0, start = 0, result = ''
  for (const m of text.matchAll(tags)) {
    if (m[1]) {
      if (depth) depth--
      else result = ''
      start = m.index + m[0].length
    } else if (!depth++) result += text.slice(start, m.index)
  }
  return (depth ? result : result + text.slice(start)).trim()
}

const merged = '[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]'
const prior = '[PRIOR CONTEXT — for reference only; not a new message]'
const end = '--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---'
function unwrap(text, summary) {
  const split = text.indexOf(merged)
  if (split >= 0) {
    const head = text.slice(0, split).trim()
    return head.startsWith(prior) ? head.slice(prior.length).trimStart() : head
  }
  if (!summary && !/^\[CONTEXT (?:COMPACTION|SUMMARY\])/.test(text)) return text
  const marker = text.indexOf(end)
  return marker < 0 ? '' : text.slice(marker + end.length).trimStart()
}

const synthetic = /^(?:\[(?:System:|System note:|SYSTEM\]|Runtime note:|IMPORTANT: Background|ASYNC |Your active task list|Planning state preserved|PRIOR CONTEXT|OUT-OF-BAND)|Cronjob Response:|A background (?:fan-out of \d+ subagent\(s\)|subagent) you dispatched earlier has finished\.)/i
function userText(text) {
  const skill = text.match(/^\[IMPORTANT: The (user has invoked the )?"([^"\n]+)"/)
  if (skill) {
    const command = skill[2].startsWith('/') ? skill[2] : '/' + skill[2]
    if (!skill[1]) {
      const footer = 'then run them with the terminal tool using the absolute path.'
      const at = text.lastIndexOf(footer)
      return (at < 0 ? '' : text.slice(at + footer.length).trim()) || command
    }
    const bundle = text.includes(' skill bundle,')
    const marker = bundle ? '\nUser instruction: ' : 'The user has provided the following instruction alongside the skill invocation: '
    const at = bundle ? text.indexOf(marker) : text.lastIndexOf(marker)
    const stop = bundle ? '\n\n[Loaded as part of the ' : '\n\n[Runtime note:'
    const request = at < 0 ? '' : text.slice(at + marker.length).split(stop, 1)[0].trim()
    return request ? command + ' ' + request : command
  }
  if (synthetic.test(text)) return ''
  return text.replace(/^\[Triggering message id: `[^`\n]*` — use as `message_id` for reply\/react\/pin via the discord tools\.\]$/gm, '')
    .replace(/^(?:@image:.*|\[Image attached at: [^\n]*\]|\[screenshot\])$/gm, '').trim()
}

function visibleText(row, status) {
  let text = body(row.payload, status).trim()
  if (!text && row.role === 'assistant') text = finalAnswer(row.finals).trim()
  text = unwrap(text, row._compressed_summary)
  if (row.display_kind === 'steer') text = text.replace(/^\[OUT-OF-BAND USER MESSAGE [^\n]*\]\s*/, '').replace(/\s*\[\/OUT-OF-BAND USER MESSAGE\]$/, '')
  if (row.role === 'user') text = userText(text)
  return withoutInternalBlocks(text)
}

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name))
}

function messageQueries(db, cols, batch = false) {
  const optional = ['timestamp', 'display_kind', 'active', 'display_order', 'message_uid', '_compressed_summary'].filter(field => cols.has(field))
  const select = ['role', 'CAST(content AS BLOB) AS payload', cols.has('id') ? 'id' : 'rowid AS id', ...optional]
  if (cols.has('codex_message_items')) select.push(`CASE WHEN role='assistant' AND (content IS NULL OR content='') THEN codex_message_items END AS finals`)
  const where = [`role IN ('user','assistant')`]
  if (cols.has('active')) where.push(cols.has('compacted') ? '(active=1 OR compacted=1)' : 'active=1')
  if (cols.has('hidden')) where.push('COALESCE(hidden,0)=0')
  if (cols.has('display_kind')) where.push(`(COALESCE(display_kind,'')='' OR (role='user' AND display_kind='steer'))`)
  if (cols.has('display_metadata')) where.push(`CASE WHEN display_metadata IS NULL OR display_metadata='' THEN 1
    WHEN json_valid(display_metadata) THEN COALESCE(json_extract(display_metadata,'$.model_only'),0)=0
      AND COALESCE(json_extract(display_metadata,'$.presentation_suppressed'),0)=0
      AND COALESCE(json_extract(display_metadata,'$.hidden'),0)=0 END`)
  for (const key of ['tool_call_id', 'tool_name']) if (cols.has(key)) where.push(`COALESCE(${key},'')=''`)
  if (cols.has('tool_calls')) where.push(`COALESCE(tool_calls,'') IN ('','[]','null')`)
  // Match Hermes' index hints when present. Stale statistics can otherwise make an edge
  // probe sort the entire session, including the attached media, before returning a row.
  const indexes = new Set(db.prepare("PRAGMA index_list(messages)").all().filter(i => !i.partial).map(i => i.name))
  const byTime = cols.has('timestamp') && indexes.has('idx_messages_session') ? ' INDEXED BY idx_messages_session' : ''
  const byId = indexes.has('idx_messages_session_id') ? ' INDEXED BY idx_messages_session_id' : ''
  const filter = where.join(' AND ')
  // Old imports have no session index. Collect only positions and times in
  // one pass. A targeted check never enumerates other sessions' content.
  const positions = batch && !db.prepare(`SELECT 1 FROM pragma_index_list('messages') l,
    pragma_index_info(l.name) i WHERE l.partial=0 AND i.seqno=0 AND i.name='session_id' LIMIT 1`).get() && new Map()
  const times = positions && cols.has('timestamp') && new Map()
  if (positions) {
    for (const row of db.prepare(`SELECT session_id,rowid AS pos${times ? ',timestamp' : ''} FROM messages`).iterate()) {
      if (!positions.has(row.session_id)) positions.set(row.session_id, [])
      positions.get(row.session_id).push(row.pos)
      if (times && row.timestamp > (times.get(row.session_id) ?? 0)) times.set(row.session_id,row.timestamp)
    }
    for (const [key,ids] of positions) positions.set(key,JSON.stringify(ids))
  }
  const match = positions ? 'rowid IN (SELECT value FROM json_each(?)) AND session_id=?' : 'session_id=?'
  const iterate = positions ? (stmt,id,...args) => stmt.iterate(positions.get(id) || '[]',id,...args)
    : (stmt,id,...args) => stmt.iterate(id,...args)
  const sql = hint => `SELECT ${select.join(',')} FROM messages${hint} WHERE ${match} AND ${filter}`
  function edge(direction) {
    const time = cols.has('timestamp') ? `timestamp ${direction},` : ''
    const stmt = db.prepare(`${sql(byTime)} AND role=? ORDER BY ${time}id ${direction}`)
    return (id, role) => {
      for (const row of iterate(stmt,id,role)) {
        const text = visibleText(row)
        if (text) return { text, time:millis(row.timestamp) }
      }
    }
  }
  const latest = cols.has('timestamp') && !positions && db.prepare(`SELECT timestamp FROM messages${byTime} WHERE session_id=? ORDER BY timestamp DESC LIMIT 1`)
  const ordered = sql(byId) + ' ORDER BY id'
  const rows = db.prepare(ordered)
  let digest
  function revision(id) {
    // In-place edits and active-copy changes need not advance timestamps.
    // Frame the metadata in SQLite and stream the original bytes without
    // decoding structured payloads or collecting the whole conversation.
    if (!digest) {
      const fields = ['id','role',...optional,'length(payload)']
      if (cols.has('codex_message_items')) fields.push('finals')
      digest = db.prepare(`SELECT json_array(${fields.join(',')}) AS meta,payload FROM (${ordered})`)
    }
    const hash = createHash('sha256')
    for (const {meta,payload} of iterate(digest,id)) {
      hash.update(meta)
      if (payload) hash.update(payload)
    }
    return hash.digest('base64url')
  }
  return {
    first:edge('ASC'), last:edge('DESC'), rows:id => iterate(rows,id), revision,
    activity:row => Math.max(millis(row.last_activity_at), millis(row.started_at), millis(latest ? latest.get(row.id)?.timestamp : times?.get(row.id)))
  }
}

const resets = new Set(['session_reset','session_switch','idle','daily','suspended','resume_pending_expired'])
function independent(row, parent) {
  return row.fork === 1 || (parent?.end_reason === 'branched' && parent.ended_at != null && row.started_at >= parent.ended_at) ||
    (resets.has(parent?.end_reason) && row.session_key && row.session_key === parent.session_key)
}

function* chains(db, cols, target, messages, eligible) {
  const fields = ['id', 'source', 'created_source', 'title', 'cwd', 'started_at', 'ended_at', 'end_reason', 'last_activity_at', 'parent_session_id',
    'git_repo_root', 'git_branch', 'pinned', 'session_key', 'hidden', 'archived', 'auto_archived'].filter(key => cols.has(key))
  if (cols.has('model_config')) fields.push(`CASE WHEN json_valid(model_config) THEN CASE
    WHEN json_extract(model_config,'$._delegate_from') IS NOT NULL THEN -1
    WHEN json_extract(model_config,'$._branched_from') IS NOT NULL OR json_extract(model_config,'$._reset_from') IS NOT NULL THEN 1 END END AS fork`,
    `CASE WHEN json_valid(model_config) THEN json_type(model_config,'$._usage_anchor')='object' END AS anchored`)
  const sql = `SELECT ${fields.join(',')} FROM sessions`
  // Keep excluded parents distinguishable from missing ones. Full listings group
  // the catalog once, while a lookup only needs ancestors, siblings and the tip.
  const catalog = new Map(), children = new Map()
  const byId = target && db.prepare(sql + ' WHERE id=?')
  const byParent = target && cols.has('parent_session_id') && db.prepare(sql + ' WHERE parent_session_id=?')
  if (!target) for (const row of db.prepare(sql).iterate()) {
    catalog.set(row.id,row)
    if (!row.parent_session_id) continue
    if (!children.has(row.parent_session_id)) children.set(row.parent_session_id,[])
    children.get(row.parent_session_id).push(row)
  }
  function lookup(id) {
    if (byId && !catalog.has(id)) catalog.set(id,byId.get(id))
    return catalog.get(id)
  }
  const allowed = row => validId.test(row.id) && !row.hidden && !row.archived && !row.auto_archived && row.fork !== -1 &&
    !internal.has(clean(row.source).toLowerCase()) && !internal.has(clean(row.created_source).toLowerCase())
  // Old CLI jobs inherited source=cli and wrote ordinary user-role messages.
  // Require separate evidence before recovering an unmarked fork or orphan.
  function conversation(row) {
    const origin = clean(row.created_source).toLowerCase()
    return clean(row.title) || row.pinned || clean(row.session_key) || origin === 'cli' || origin === 'desktop' || platforms.has(origin) ||
      row.end_reason === 'compression' || row.end_reason === 'branched' || row.end_reason === 'cli_close'
  }
  const priority = row => row.end_reason === 'compression' ? 2 : row.ended_at == null ? 1 : 0
  const continuations = new Map()
  function continuation(parent) {
    if (parent?.end_reason !== 'compression') return
    if (continuations.has(parent.id)) return continuations.get(parent.id)
    const siblings = byParent ? byParent.all(parent.id) : children.get(parent.id) || []
    let best, gap = Infinity
    for (const row of siblings) {
      if (!allowed(row) || independent(row,parent)) continue
      // Hermes writes the two timestamps separately. Preserve sub-millisecond
      // precision and accept either write order, preferring an exact handoff.
      let distance = Infinity
      if (parent.ended_at > 0 && row.started_at > 0) {
        const delta = (row.started_at - parent.ended_at) / (parent.ended_at < 1e11 ? 1 : 1000)
        // Newer anchored rotations can create the child several seconds
        // before finalizing the parent. A later fork never extends the window.
        if (delta > 1 || delta < (row.anchored ? -5 : -1) || (delta < 0 && !conversation(row))) continue
        distance = Math.abs(delta)
      }
      if (!best || distance < gap || (distance === gap && (priority(row) - priority(best) ||
          messages.activity(row) - messages.activity(best) || row.started_at - best.started_at || row.id.localeCompare(best.id)) > 0)) {
        best = row
        gap = distance
      }
    }
    continuations.set(parent.id,best)
    return best
  }
  function classify(row, parent) {
    if (!allowed(row)) return 'excluded'
    if (!row.parent_session_id || independent(row,parent)) return 'independent'
    if (!validId.test(row.parent_session_id)) return 'excluded'
    if (continuation(parent)?.id === row.id) return 'segment'
    if (conversation(row) || (parent?.end_reason === 'compression' && parent.ended_at > 0 && row.started_at >= parent.ended_at)) return 'root'
    return 'excluded'
  }
  // An implicit fork cannot escape an excluded ancestor. Memoize the walk
  // across a full listing without recursing through long compression chains.
  function classifyLineage(row) {
    let trail
    while (!row.kind) {
      const parent = row.parent_session_id && lookup(row.parent_session_id)
      row.kind = classify(row,parent)
      if (row.kind === 'excluded' || row.kind === 'independent' || !parent) break
      trail ??= []
      trail.push(row)
      row = parent
    }
    if (row.kind === 'excluded' && trail) for (const child of trail) child.kind = 'excluded'
  }
  for (const first of target ? [lookup(target)] : catalog.values()) {
    if (!first || (target && first.id !== target)) continue
    classifyLineage(first)
    if (first.kind === 'excluded') continue
    eligible?.push(first)
    if (first.kind === 'segment') continue
    const chain = [first]
    let next
    while ((next = continuation(chain.at(-1))) && next.id !== first.id) chain.push(next)
    yield chain
  }
}

const byMessage = (a,b) => (b.messageAt || b.created) - (a.messageAt || a.created)

function summary(chain, messages) {
  let first, last, reply, title = '', cwd = ''
  for (const row of chain) {
    title = clean(row.title) || title
    cwd = clean(row.cwd) || cwd
    first ??= messages.first(row.id, 'user')
  }
  for (let i = chain.length - 1; i >= 0 && ((!last && first) || !reply); i--) {
    if (first) last ??= messages.last(chain[i].id, 'user')
    reply ??= messages.last(chain[i].id, 'assistant')
  }
  if (!first) {
    for (const row of chain) first ??= messages.first(row.id, 'assistant')
    if (!first) return null
  }
  const preview = first.text.replace(/\s+/g, ' ').slice(0, 120).replace(/[\uD800-\uDBFF]$/, '')
  const created = millis(chain[0].started_at) || first.time
  const lastPrompt = last?.time || 0
  const updated = Math.max(created, lastPrompt, messages.activity(chain.at(-1)))
  const messageAt = Math.max(lastPrompt, reply?.time || 0) || (created ? 0 : updated)
  return {
    source:'hermes', id:'hermes:' + chain[0].id, title:withoutInternalBlocks(userText(unwrap(title, false))) || preview || '未命名对话',
    cwd, created, lastPrompt, messageAt, updated, preview
  }
}

function transcript(chain, queries, status) {
  const messages = [], uids = new Set(), seen = {user:new Map(), assistant:new Map()}
  for (const session of chain) {
    // A protected tail can be copied both in place and across a rotation. Prefer the
    // active representative at its original display position, including compacted history.
    const segment = new Map()
    for (const row of queries.rows(session.id)) {
      const order = row.display_order ?? row.id
      if (segment.get(order)?.active && !row.active) continue
      const content = visibleText(row, status)
      if (content) segment.set(order, {order, active:row.active, uid:row.message_uid, role:row.role, content, time:row.timestamp})
    }
    for (const row of [...segment.values()].sort((a,b) => a.order - b.order)) {
      if (row.uid && uids.has(row.uid)) continue
      if (row.uid) uids.add(row.uid)
      // Keep references, not a second string containing each entire message. Only compare
      // exact authoring times, so a later repetition of the same request remains visible.
      if (row.time != null) {
        const times = seen[row.role], previous = times.get(row.time)
        if (!previous) times.set(row.time, row.content)
        else if (typeof previous === 'string') {
          if (previous === row.content) continue
          times.set(row.time, new Set([previous, row.content]))
        } else if (previous.has(row.content)) continue
        else previous.add(row.content)
      }
      const timestamp = millis(row.time)
      messages.push(timestamp ? {role:row.role, content:row.content, timestamp} : {role:row.role, content:row.content})
    }
  }
  return { messages, notice:messages.length ? notice : notice + '未找到可恢复的正文。' }
}

// Hermes Desktop resolves both lineage roots and compression tips. Read order hints
// in the same worker as state.db, and expose only the ranks of visible conversations.
const platforms = new Map(Object.entries({telegram:'Telegram', discord:'Discord', slack:'Slack', mattermost:'Mattermost',
  matrix:'Matrix', signal:'Signal', whatsapp:'WhatsApp', bluebubbles:'iMessage', photon:'Photon', homeassistant:'Home Assistant',
  email:'Email', sms:'SMS', webhook:'Webhook', api_server:'API', weixin:'微信', wecom:'企业微信', qqbot:'QQ', yuanbao:'元宝',
  dingtalk:'钉钉', feishu:'飞书'}))
function ranks(ids) {
  return new Map([...new Set(ids)].map((id,index) => [id,index]))
}
function sidebarInfo(row, chain, pins, manual) {
  let pinOrder, order
  for (const session of chain) {
    if (pins.has(session.id)) pinOrder = Math.min(pinOrder ?? Infinity, pins.get(session.id))
    if (manual.has(session.id)) order = Math.min(order ?? Infinity, manual.get(session.id))
    if (session.git_repo_root) row.hermesRepo = session.git_repo_root
    if (session.git_branch) row.hermesBranch = session.git_branch
  }
  row.hermesSource = clean(chain.at(-1).source || chain[0].source).toLowerCase()
  row.hermesMeta = { pinned:pinOrder != null || chain.some(s => !!s.pinned), pinOrder:pinOrder ?? pins.size, order }
}
function sidebar(home, rows, prefs, manual) {
  const local = [], messaging = new Map()
  let known = false
  for (const row of rows) {
    // Unknown sessions ahead of the first saved position are new. Older, previously
    // unloaded sessions belong below the user's hand-ordered rows.
    if (row.hermesMeta.order != null) known = true
    else if (known) row.hermesMeta.order = manual.size
    const source = row.hermesSource
    if (!platforms.has(source)) local.push(row)
    else {
      const key = 'hermes-messages:' + source
      if (!messaging.has(key)) messaging.set(key, {key, name:platforms.get(source), messaging:true, closed:!prefs.messagingOpen?.includes(source)})
      row.hermesProject = key
    }
  }
  const projects = require('./hermes-projects.cjs').hermesProjects(home, local, prefs)
  projects.push(...messaging.values())
  const closed = {pinned:prefs.pinsOpen === false}, expanded = {}
  for (const project of projects) {
    if (project.closed) closed[project.key] = true
    if (!project.messaging && prefs.sidebarShowAllSessions) expanded[project.key] = true
  }
  for (const row of rows) {
    if (row.hermesLane?.closed) closed[row.hermesLane.key] = true
    delete row.hermesRepo
    delete row.hermesBranch
    delete row.hermesSource
  }
  return {rows, sidebar:{projects, closed, expanded, groupBy:'default', sortBy:'default', pinSortBy:'default', manual:known}}
}

function empty(action, reason) {
  return action === 'sidebar' ? {rows:[], sidebar:null} : action === 'list' ? [] : action === 'get' ? null : {messages:[], notice:reason}
}
function prepareHistory(db, batch) {
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN')
  const sessions = columns(db, 'sessions'), messages = columns(db, 'messages')
  if (sessions.has('id') && ['session_id', 'role', 'content'].every(key => messages.has(key)))
    return {sessions, queries:messageQueries(db, messages, batch)}
}

// Cache only revision strings, never bodies. PRAGMA data_version is local to
// an open connection. Across batches only reuse a quiescent file generation.
let previous
function generation(file) {
  if (fs.statSync(file+'-wal',{throwIfNoEntry:false})?.size) return
  const s = fs.statSync(file,{bigint:true})
  return [file,s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join('|')
}
function chainStamp(chain, queries, revisions) {
  return JSON.stringify(chain.map(s => {
    let digest = revisions?.get(s.id)
    if (!digest) {
      digest = queries.revision(s.id)
      revisions?.set(s.id,digest)
    }
    return [s.id,s.end_reason,s.last_activity_at,digest]
  }))
}

// One read-only connection per worker batch. Release the catalog snapshot
// before the worker yields or writes to its own index, even on rollback-mode DBs.
function openHermesBatch(home, target) {
  if (!clean(home)) throw Error('未找到 Hermes 历史数据库。')
  const { DatabaseSync } = require('node:sqlite')
  const file = path.join(home, 'state.db')
  const db = new DatabaseSync(file, {readOnly:true})
  try {
    const gen = !target && generation(file)
    const prepared = prepareHistory(db, !target)
    if (!prepared) throw Error('无法识别 Hermes 历史数据库格式。')
    const {sessions,queries} = prepared, visible = new Map(), rows = []
    const version = db.prepare('PRAGMA data_version'), initial = version.get().data_version
    const revisions = gen && gen === previous?.gen ? previous.revisions : new Map()
    const eligible = target ? null : []
    for (const chain of chains(db, sessions, target, queries, eligible)) {
      const row = summary(chain, queries)
      if (eligible) for (const segment of chain) segment.readable = !!row
      if (!row) continue
      const {id,title,updated,created,messageAt} = row
      const record = {id,title,updated,created,messageAt,segments:chain.length}
      rows.push(record)
      visible.set(id,{chain,record})
    }
    // Count the source catalog independently of emitted chains. Empty carriers
    // count with a readable chain. Unclaimed rows (e.g. a cycle) need their own text.
    let eligibleSegments = target ? rows[0]?.segments ?? 0 : 0
    if (eligible) for (const segment of eligible) {
      if (segment.readable ?? (queries.first(segment.id,'user') || queries.first(segment.id,'assistant'))) eligibleSegments++
    }
    // Never pin the entire source while fingerprinting older conversations.
    // An individual ticket check, in contrast, must reflect one atomic snapshot.
    if (!target) db.exec('COMMIT')
    for (const {chain,record} of visible.values()) record.stamp = chainStamp(chain,queries,revisions)
    if (target) db.exec('COMMIT')
    else previous = gen && gen === generation(file) && version.get().data_version === initial ? {gen,revisions} : undefined
    function read(id) {
      const entry = visible.get(id)
      if (!entry) throw Error('未找到可读取的 Hermes 对话。')
      db.exec('BEGIN')
      try {
        let {chain} = entry, current = queries
        if (version.get().data_version !== initial) {
          // A writer committed after listing. Revalidate this conversation
          // alone, including ancestry and visibility, before exposing any text.
          current = messageQueries(db,columns(db,'messages'))
          const [fresh] = chains(db,columns(db,'sessions'),id.slice(7),current)
          if (!fresh || chainStamp(fresh,current) !== entry.record.stamp) throw Error('Hermes 历史已变化，请重新读取')
          chain = fresh
        }
        const status = {partial:chain.at(-1).end_reason === 'compression'}
        const {messages} = transcript(chain,current,status)
        return {messages, partial:status.partial || !messages.length}
      } finally { db.exec('ROLLBACK') }
    }
    return {rows:rows.sort(byMessage), eligibleSegments, read, close:() => db.close()}
  } catch (error) { db.close(); throw error }
}

function checkHermes(home,id) {
  if (typeof id !== 'string' || !id.startsWith('hermes:') || !validId.test(id.slice(7))) return
  const batch = openHermesBatch(home,id.slice(7))
  try { return batch.rows[0] } finally { batch.close() }
}

function query({file, action, id}) {
  let db
  try {
    const { DatabaseSync } = require('node:sqlite')
    db = new DatabaseSync(file, {readOnly:true})
    const prepared = prepareHistory(db, !id)
    if (!prepared) return empty(action, '无法识别 Hermes 历史数据库格式。')
    const {sessions,queries} = prepared, rows = []
    const prefs = action === 'sidebar' && require('./hermes-layout.cjs').readHermesLayout()
    const pins = prefs && ranks(prefs.pinnedSessions), manual = prefs && ranks(prefs.manual ? prefs.sessionOrder : [])
    for (const chain of chains(db, sessions, id, queries)) {
      if (action === 'read') return transcript(chain, queries)
      const row = summary(chain, queries)
      if (action === 'get') return row
      if (row && prefs) sidebarInfo(row, chain, pins, manual)
      if (row) rows.push(row)
    }
    db.close()
    db = null
    rows.sort(byMessage)
    if (prefs) return sidebar(path.dirname(file), rows, prefs, manual)
    return action === 'list' ? rows : empty(action, '未找到可读取的 Hermes 对话。')
  } catch (error) {
    if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE' && !error.code?.startsWith('ERR_SQLITE')) throw error
    return empty(action, '无法读取 Hermes 历史数据库。')
  } finally { db?.close() }
}

function createHermesHistory(home) {
  const file = clean(home) && path.join(home, 'state.db')
  const listings = {}
  async function run(action, args) {
    let id
    if (action === 'get' || action === 'read') {
      if (typeof args?.id === 'string' && args.id.startsWith('hermes:')) id = args.id.slice(7)
      if (!id || !validId.test(id)) {
        if (action === 'get') return null
        throw Error('无效的 Hermes 对话 ID')
      }
    }
    if (!file) return empty(action, '未找到 Hermes 历史数据库。')
    // One short-lived worker owns one read snapshot. No SQLite work on Electron's main thread.
    return new Promise((resolve, reject) => {
      const worker = new Worker(__filename, {workerData:{file, action, id}})
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', code => { if (code) reject(Error('Hermes 历史读取异常结束')) })
    })
  }
  return {
    list:options => {
      const key = options?.sidebar ? 'sidebar' : 'list'
      return listings[key] ??= run(key).finally(() => { delete listings[key] })
    },
    get:args => run('get', args), read:args => run('read', args)
  }
}

if (require.main === module && parentPort) parentPort.postMessage(query(workerData))
module.exports = {createHermesHistory,openHermesBatch,checkHermes}
