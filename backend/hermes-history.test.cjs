'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { createHermesHistory } = require('./hermes-history.cjs')

const root = '20260101_120000_abcdef'
const id = 'hermes:' + root
const start = 1767268800
const encoded = value => '\0json:' + JSON.stringify(value)
const schema = `
  CREATE TABLE sessions(id TEXT PRIMARY KEY, source TEXT DEFAULT 'cli', created_source TEXT, title TEXT,
    cwd TEXT, started_at REAL, last_activity_at REAL, parent_session_id TEXT, ended_at REAL, end_reason TEXT,
    hidden INTEGER DEFAULT 0, archived INTEGER DEFAULT 0, model_config TEXT, session_key TEXT, system_prompt TEXT);
  CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL,
    display_kind TEXT, display_metadata TEXT, tool_name TEXT, tool_calls TEXT, reasoning TEXT, reasoning_content TEXT,
    api_content TEXT, codex_message_items TEXT, active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0,
    _compressed_summary INTEGER DEFAULT 0, display_order INTEGER, message_uid TEXT);
  CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
  CREATE INDEX idx_messages_session ON messages(session_id,timestamp);
  CREATE INDEX idx_messages_session_id ON messages(session_id,id);`

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-hermes-'))
  const file = path.join(home, 'state.db')
  t.after(() => fs.rmSync(home, {recursive:true, force:true, maxRetries:4}))
  function seed(populate, ddl = schema) {
    const db = new DatabaseSync(file)
    function put(table, fields) {
      const keys = Object.keys(fields)
      db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(fields))
    }
    try {
      db.exec(ddl)
      populate((key, fields) => put('sessions', {id:key, started_at:start, ...fields}),
        (key, role, content, offset, fields) => put('messages', {session_id:key, role, content, timestamp:start + offset, ...fields}), db)
    } finally { db.close() }
  }
  return {file, seed, history:createHermesHistory(home)}
}

test('only public text reaches previews or transcripts, including NUL-prefixed multimodal rows', async t => {
  const {file, seed, history} = fixture(t)
  seed((session, message) => {
    session(root, {system_prompt:'PRIVATE', model_config:'{"provider":"PRIVATE"}', cwd:'D:/example'})
    message(root, 'system', 'PRIVATE', 0)
    message(root, 'user', '[System: PRIVATE]', 1)
    message(root, 'user', 'PRIVATE', 2, {display_kind:'hidden'})
    message(root, 'user', 'PRIVATE', 3, {display_metadata:'{"model_only":true}'})
    message(root, 'user', 'PRIVATE', 4, {active:0})
    message(root, 'user', encoded([{type:'input_text',text:'请求'}, {type:'image_url',image_url:'PRIVATE'},
      {type:'text',text:'第二段'}, {type:'text',hidden:true,text:'PRIVATE'},
      {type:'text',display_metadata:{model_only:true},text:'PRIVATE'}]), 5.125, {api_content:'PRIVATE'})
    message(root, 'tool', 'PRIVATE', 6)
    message(root, 'assistant', 'PRIVATE', 7, {tool_calls:'[{"name":"PRIVATE"}]'})
    message(root, 'assistant', encoded([{type:'thinking', text:'PRIVATE'}, {type:'text',text:'<思考>PRIVATE</思考>回复'},
      {type:'tool_use',text:'PRIVATE'}, {type:'output_text',text:'公开<tool_call>PRIVATE</tool_call>'}]), 8,
    {reasoning:'PRIVATE', reasoning_content:'PRIVATE', api_content:'PRIVATE'})
    message(root, 'user', 'PRIVATE', 9, {display_kind:'async_delegation_complete'})
    message(root, 'assistant', 'PRIVATE', 10, {display_metadata:'{"presentation_suppressed":true}'})
    message(root, 'user', '\0json:{PRIVATE', 11)
    message(root, 'assistant', '<think>PRIVATE', 12)
    message(root, 'assistant', null, 13, {codex_message_items:JSON.stringify([
      {type:'message',role:'assistant',phase:'analysis',content:[{type:'output_text',text:'PRIVATE'}]},
      {type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'完成'},
        {type:'output_text',display_kind:'hidden',text:'PRIVATE'}]}
    ])})
  })
  const before = fs.readFileSync(file)
  const [row] = await history.list()
  assert.deepEqual(row, {source:'hermes', id, title:'请求 第二段', preview:'请求 第二段', cwd:'D:/example',
    created:start*1000, updated:(start+13)*1000, lastPrompt:start*1000+5125})
  assert.deepEqual(await history.get({id}), row)
  const data = await history.read({id})
  assert.deepEqual(data.messages, [
    {role:'user', content:'请求\n第二段', timestamp:start*1000+5125},
    {role:'assistant', content:'回复\n公开', timestamp:(start+8)*1000},
    {role:'assistant', content:'完成', timestamp:(start+13)*1000}
  ])
  assert.match(data.notice, /只读/)
  assert.deepEqual(fs.readFileSync(file), before)
})

test('compression folds protected copies and carriers while forks and resets keep their own IDs', async t => {
  const {seed, history} = fixture(t)
  const child = '20260101_120003_1234abcd', tip = '20260101_120004_abc123abc123'
  const branch = '20260101_120005_abcdef', reset = '20260101_120006_abcdef'
  seed((session, message) => {
    session(root, {title:'原名', end_reason:'compression', ended_at:start+3})
    session(child, {parent_session_id:root, started_at:start+3, end_reason:'compression', ended_at:start+4})
    session(tip, {parent_session_id:child, started_at:start+4, title:'现名', last_activity_at:start+30})
    for (const [key, marker] of [[branch,'_branched_from'], [reset,'_reset_from']]) {
      session(key, {parent_session_id:root, model_config:JSON.stringify({[marker]:root})})
      message(key, 'user', key, 20)
    }
    message(root, 'user', '开头', 1, {active:0, compacted:1, display_order:1})
    message(root, 'assistant', '旧副本', 2, {active:0, compacted:1, display_order:2})
    message(root, 'assistant', '答复', 2, {display_order:2})
    message(child, 'user', '[CONTEXT SUMMARY]: PRIVATE', 3)
    message(child, 'assistant', '答复', 2)
    message(child, 'user', '[PRIOR CONTEXT — for reference only; not a new message]\n继续\n[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\nPRIVATE', 4,
      {_compressed_summary:1, message_uid:'shared'})
    message(tip, 'user', '继续', 5, {message_uid:'shared'})
    message(tip, 'assistant', '完成', 6)
    message(tip, 'user', encoded([{type:'text',text:'[CONTEXT SUMMARY]: PRIVATE\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---'},
      {type:'text',text:'继续'}]), 7, {_compressed_summary:1})
  })
  const rows = await history.list()
  assert.deepEqual(rows.map(x => x.id).sort(), [id,'hermes:'+branch,'hermes:'+reset])
  assert.deepEqual(rows[0], {source:'hermes', id, title:'现名', preview:'开头', cwd:'', created:start*1000,
    updated:(start+30)*1000, lastPrompt:(start+7)*1000})
  assert.deepEqual((await history.read({id})).messages.map(x => x.content), ['开头','答复','继续','完成','继续'])
  assert.equal(await history.get({id:'hermes:'+tip}), null)
  assert.deepEqual((await history.read({id:'hermes:'+branch})).messages.map(x => x.content), [branch])
})

test('hidden, archived, background and non-conversation rows cannot be opened by guessing their IDs', async t => {
  const {seed, history} = fixture(t)
  const denied = [{hidden:1}, {archived:1}, {source:'kanban'}, {source:'TOOL'}, {source:'oneshot'}, {source:'cron'},
    {source:'subagent'}, {created_source:'background'}, {model_config:'{"_delegate_from":"parent"}'}, {parent_session_id:root}]
  seed((session, message) => {
    session(root)
    message(root, 'user', 'PRIVATE', 0, {display_kind:'hidden'})
    denied.forEach((options, i) => {
      const key = '20260101_12000' + i + '_aabbcc'
      session(key, options)
      message(key, 'user', 'PRIVATE', i)
    })
    for (const key of ['bg_abcdef','cron_example_20260101_120000','bad','20260101_120000_abcdef/ignored']) {
      session(key)
      message(key, 'user', 'PRIVATE', 1)
    }
  })
  assert.deepEqual(await history.list(), [])
  assert.deepEqual((await history.read({id:'hermes:20260101_120000_aabbcc'})).messages, [])
  assert.equal(await history.get({id:'hermes:20260101_120008_aabbcc'}), null)
  for (const invalid of [root, 'agy:'+root, 'hermes:../state.db', id+'\0', id+' OR 1', 'hermes:bg_abcdef']) {
    await assert.rejects(history.read({id:invalid}), /无效/)
    assert.equal(await history.get({id:invalid}), null)
  }
})

test('older stores recover slash commands and steer text without the model scaffolding', async t => {
  const {seed, history} = fixture(t)
  seed((session, message) => {
    session(root)
    message(root, 'user', '[IMPORTANT: The user has invoked the "work" skill. The full skill content is loaded below.]\nPRIVATE\nThe user has provided the following instruction alongside the skill invocation: 查找\n\n[Runtime note: PRIVATE]', 1)
    message(root, 'user', '[OUT-OF-BAND USER MESSAGE — volatile]\n补充\n[/OUT-OF-BAND USER MESSAGE]', 2, {display_kind:'steer'})
    message(root, 'assistant', '回复<think>PRIVATE</think>', 3)
  }, `CREATE TABLE sessions(id TEXT PRIMARY KEY, started_at REAL);
      CREATE TABLE messages(session_id TEXT, role TEXT, content TEXT, timestamp REAL, display_kind TEXT);`)
  const row = await history.get({id})
  assert.equal(row.title, '/work 查找')
  assert.equal(row.lastPrompt, (start+2)*1000)
  assert.deepEqual((await history.read({id})).messages.map(x => x.content), ['/work 查找','补充','回复'])
})

test('sidebar keeps a pin on a rotated conversation and separates platform sessions from Home', async t => {
  const {seed, history, file} = fixture(t)
  const tip = '20260101_120100_aaaaaa', chat = '20260101_120200_bbbbbb', other = '20260101_120300_cccccc'
  const previous = process.env.HERMES_DESKTOP_USER_DATA_DIR
  process.env.HERMES_DESKTOP_USER_DATA_DIR = path.dirname(file)
  t.after(() => {
    if (previous == null) delete process.env.HERMES_DESKTOP_USER_DATA_DIR
    else process.env.HERMES_DESKTOP_USER_DATA_DIR = previous
  })
  seed((session, message) => {
    session(root, {end_reason:'compression', ended_at:start+60})
    session(tip, {parent_session_id:root, started_at:start+60, pinned:1})
    session(chat, {source:'telegram'})
    session(other, {source:'desktop'})
    message(tip, 'user', 'pin', 62)
    message(chat, 'user', 'platform', 63)
    message(other, 'user', 'home', 64)
  },schema+'ALTER TABLE sessions ADD COLUMN pinned INTEGER DEFAULT 0;')
  const [plain, {rows,sidebar}] = await Promise.all([history.list(),history.list({sidebar:true})])
  assert.equal(plain.some(row=>row.hermesProject),false)
  assert.deepEqual(rows.filter(row=>row.hermesMeta.pinned).map(row=>row.id),[id])
  const groups = new Map(sidebar.projects.map(project=>[project.key,project]))
  assert.equal(groups.get(rows.find(row=>row.id==='hermes:'+other).hermesProject).home,true)
  assert.equal(groups.get(rows.find(row=>row.id==='hermes:'+chat).hermesProject).name,'Telegram')
})

test('missing, incompatible and corrupt databases stay untouched and do not break other history sources', async t => {
  const {file, seed, history} = fixture(t)
  assert.deepEqual(await history.list(), [])
  assert.equal(fs.existsSync(file), false)
  seed(() => {}, 'CREATE TABLE sessions(other TEXT);')
  assert.equal(await history.get({id}), null)
  assert.deepEqual((await history.read({id})).messages, [])
  fs.writeFileSync(file, 'invalid database')
  assert.deepEqual(await history.list(), [])
  assert.equal(fs.readFileSync(file,'utf8'), 'invalid database')
})
