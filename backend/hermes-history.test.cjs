'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { createHermesHistory, openHermesBatch, checkHermes } = require('./hermes-history.cjs')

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
  let batch
  t.after(() => {
    batch?.close()
    fs.rmSync(home, {recursive:true, force:true, maxRetries:4})
  })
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
  return {file, seed, history:createHermesHistory(home), openBatch:() => batch ??= openHermesBatch(home)}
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
    created:start*1000, updated:(start+13)*1000, messageAt:(start+13)*1000, lastPrompt:start*1000+5125})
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
  assert.deepEqual(rows.at(-1), {source:'hermes', id, title:'现名', preview:'开头', cwd:'', created:start*1000,
    updated:(start+30)*1000, messageAt:(start+7)*1000, lastPrompt:(start+7)*1000})
  assert.deepEqual((await history.read({id})).messages.map(x => x.content), ['开头','答复','继续','完成','继续'])
  assert.equal(await history.get({id:'hermes:'+tip}), null)
  assert.deepEqual((await history.read({id:'hermes:'+branch})).messages.map(x => x.content), [branch])
})

test('legacy forks keep their own chains while the closest compression handoff wins over activity', async t => {
  const {file,seed,history,openBatch} = fixture(t)
  const main = '20260101_120010_111111', tip = '20260101_120020_222222'
  const fork = '20260101_120030_333333', forkTip = '20260101_120040_444444'
  const parallel = '20260101_120050_555555', early = '20260101_120001_666666'
  const job = '20260101_120002_777777', delegate = '20260101_120010_888888'
  seed((session,message) => {
    session(root,{title:'原会话',end_reason:'compression',ended_at:start+10})
    session(fork,{title:'分支',parent_session_id:root,started_at:start+30,end_reason:'compression',ended_at:start+40})
    session(forkTip,{parent_session_id:fork,started_at:start+40,last_activity_at:start+100})
    session(parallel,{parent_session_id:main,title:'平行分支',started_at:start+50,last_activity_at:start+200})
    session(early,{parent_session_id:root,title:'提前分叉',started_at:start+1})
    session(job,{parent_session_id:root,started_at:start+2,end_reason:'startup_orphan_reap'})
    session(delegate,{parent_session_id:root,started_at:start+10,title:'PRIVATE',model_config:'{"_delegate_from":"job"}'})
    session(main,{parent_session_id:root,started_at:start+10,end_reason:'compression',ended_at:start+20})
    session(tip,{parent_session_id:main,started_at:start+20.0059,title:'续接'})
    for (const [i,key] of [root,main,tip,fork,forkTip,parallel,early,job,delegate].entries()) message(key,'user',key,i)
  })
  const expected = new Map([[id,[root,main,tip]],['hermes:'+fork,[fork,forkTip]],['hermes:'+parallel,[parallel]],['hermes:'+early,[early]]])
  const home = path.dirname(file), batch = openBatch()
  const rows = await history.list()
  assert.deepEqual(rows.map(r=>r.id).sort(),[...expected.keys()].sort())
  assert.deepEqual(batch.rows.map(r=>r.id),rows.map(r=>r.id))
  assert.equal(batch.eligibleSegments,7)
  for (const row of rows) {
    const {id} = row, ids = expected.get(id), record = batch.rows.find(r=>r.id===id)
    assert.deepEqual(await history.get({id}),row)
    assert.deepEqual(checkHermes(home,id),record)
    assert.equal(record.segments,ids.length)
    assert.deepEqual(JSON.parse(record.stamp).map(s=>s[0]),ids)
    const data = await history.read({id})
    assert.deepEqual(data.messages.map(m=>m.content),ids)
    assert.deepEqual(batch.read(id).messages,data.messages)
  }
  for (const segment of [main,tip,forkTip,job,delegate]) {
    const id = 'hermes:'+segment
    assert.equal(await history.get({id}),null)
    assert.deepEqual((await history.read({id})).messages,[])
    assert.equal(checkHermes(home,id),undefined)
    assert.throws(()=>batch.read(id),/未找到/)
  }
})

test('a lone late child is a fork, while anchored early rotations and undated imports stay continuous', async t => {
  const {seed,history,openBatch} = fixture(t)
  const fork = '20260101_123000_111111', early = '20260101_123010_222222', tip = '20260101_123020_333333'
  const anonymous = '20260101_123030_444444'
  seed((session,message) => {
    session(root,{title:'同名',end_reason:'compression',ended_at:start+10})
    session(fork,{parent_session_id:root,title:'同名',started_at:start+1800,end_reason:'compression',ended_at:start+1815})
    session(early,{parent_session_id:fork,started_at:start+1810.1,created_source:'desktop',end_reason:'compression',ended_at:0,
      model_config:'{"_usage_anchor":{"base_count":10}}'})
    session(tip,{parent_session_id:early,started_at:start+1820,end_reason:'compression',ended_at:start+1830})
    session(anonymous,{parent_session_id:tip,started_at:start+1829.9})
    for (const [i,key] of [root,fork,early,tip,anonymous].entries()) message(key,'user',key,i)
  })
  const batch = openBatch(), branch = 'hermes:'+fork
  assert.equal(batch.eligibleSegments,4)
  assert.deepEqual(batch.read(id).messages.map(m=>m.content),[root])
  assert.deepEqual(batch.read(branch).messages.map(m=>m.content),[fork,early,tip])
  assert.deepEqual((await history.read({id:branch})).messages,batch.read(branch).messages)
  assert.equal(await history.get({id:'hermes:'+anonymous}),null)
})

test('named legacy CLI conversations survive missing or unfinished parents without restoring anonymous jobs or excluded lineages', async t => {
  const {file,seed,history,openBatch} = fixture(t)
  const missing = '20260101_120001_000001', stub = '20260101_120002_000002', live = '20260101_120003_000003'
  const hidden = '20260101_120004_000004', child = '20260101_120005_000005', grandchild = '20260101_120006_000006'
  const parents = [missing,stub,live]
  const names = parents.map((_,i)=>'20260101_12001'+i+'_111111')
  const jobs = parents.map((_,i)=>'20260101_12002'+i+'_222222')
  seed((session,message) => {
    session(stub,{parent_session_id:'',started_at:0,ended_at:0,end_reason:''})
    session(live,{end_reason:null})
    parents.forEach((parent_session_id,i) => {
      session(names[i],{parent_session_id,title:'可读会话',started_at:start+5})
      message(names[i],'user',names[i],i)
      session(jobs[i],{parent_session_id,started_at:start+5})
      message(jobs[i],'user','PRIVATE',i)
    })
    for (const [i,created_source] of ['desktop','cli'].entries()) {
      const key = '20260101_12003'+i+'_333333'
      names.push(key)
      session(key,{parent_session_id:parents[i],created_source,started_at:start+5})
      message(key,'user',key,i)
    }
    const sibling = '20260101_120040_444444'
    jobs.push(sibling)
    session(sibling,{parent_session_id:missing,started_at:start+5})
    message(sibling,'user','PRIVATE',6)
    session(hidden,{archived:1,end_reason:'compression',ended_at:start+1})
    session(child,{parent_session_id:hidden,started_at:start+1,title:'PRIVATE',end_reason:'compression',ended_at:start+2})
    session(grandchild,{parent_session_id:child,started_at:start+3,title:'PRIVATE'})
    message(child,'user','PRIVATE',1)
    message(grandchild,'user','PRIVATE',3)
  })
  const home = path.dirname(file), batch = openBatch()
  assert.deepEqual((await history.list()).map(row=>row.id).sort(),names.map(key=>'hermes:'+key))
  assert.equal(batch.eligibleSegments,5)
  for (const key of names) {
    const id = 'hermes:'+key
    assert.deepEqual((await history.read({id})).messages.map(m=>m.content),[key])
    assert.equal(batch.read(id).partial,false)
    assert.equal(checkHermes(home,id).segments,1)
  }
  for (const key of [...jobs,child,grandchild]) assert.equal(checkHermes(home,'hermes:'+key),undefined)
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

test('undated legacy messages use activity only if the session also has no creation time', async t => {
  const {seed,history} = fixture(t)
  const other = '20260101_120200_bbbbbb'
  seed((session,message) => {
    session(root,{started_at:null,last_activity_at:start+20})
    session(other,{last_activity_at:start+30})
    for (const key of [root,other]) message(key,'user','旧记录',0,{timestamp:null})
  }, `CREATE TABLE sessions(id TEXT PRIMARY KEY, started_at REAL, last_activity_at REAL);
      CREATE TABLE messages(session_id TEXT, role TEXT, content TEXT, timestamp REAL);`)
  const rows = await history.list()
  assert.deepEqual(rows.map(row=>[row.id,row.lastPrompt,row.messageAt,row.created]),
    [[id,0,(start+20)*1000,0],['hermes:'+other,0,0,start*1000]])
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
