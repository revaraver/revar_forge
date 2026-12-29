'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomUUID } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { createReaders, publicMessage } = require('./search-readers.cjs')
const { createLegacyHistory } = require('./legacy-history.cjs')
const { createHermesHistory, openHermesBatch } = require('./hermes-history.cjs')

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'forge-readers-'))
  const readers = createReaders({legacyAgent:dir,hermesHome:dir})
  const handles = []
  t.after(() => {
    readers.close()
    for (const db of handles) db.close()
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:4})
  })
  function db(name,sql) {
    const handle = new DatabaseSync(path.join(dir,name))
    try { handle.exec(sql) } finally { handle.close() }
  }
  function agy() {
    const file = require.resolve('./agy.cjs'), previous = require.cache[file]
    const saved = process.env.FORGE_AGY_ARCHIVE
    process.env.FORGE_AGY_ARCHIVE = dir
    delete require.cache[file]
    t.after(() => {
      if (saved == null) delete process.env.FORGE_AGY_ARCHIVE
      else process.env.FORGE_AGY_ARCHIVE = saved
      delete require.cache[file]
      if (previous) require.cache[file] = previous
    })
    return require(file)
  }
  return {dir,readers,db,agy,handles}
}

const message = (id,role,content,extra) => ({type:'message',id,message:{role,content,...extra}})
const journal = rows => rows.map(row => JSON.stringify(row)).join('\n')+'\n'

test('原 OMP 选中叶与离线历史一致，隐藏条目、工具及压缩占位保持原消息下标',async t => {
  const {dir,readers} = fixture(t)
  const root = path.join(dir,'sessions','project'), id = 'legacy:session'
  fs.mkdirSync(root,{recursive:true})
  const file = path.join(root,'main.jsonl')
  const rows = [
    {type:'session',id:'session',cwd:dir,version:3,title:'例子'},
    message('q','user',[{type:'text',text:'问题'},{type:'text',text:'PRIVATE',private:true},
      {type:'image',data:'blob:sha256:'+'f'.repeat(64)}],{timestamp:151}),
    message('old','assistant','PRIVATE'),
    {...message('r','assistant',[{type:'text',text:'PRIVATE'},{type:'toolCall',name:'read'}]),parentId:'q'},
    message('tool','toolResult','PRIVATE'),
    {type:'compaction',id:'summary',summary:'PRIVATE'},
    {...message('hidden','user','PRIVATE'),visibility:'private'},
    message('agent','user','PRIVATE',{attribution:'agent'}),
    message('sys','system','PRIVATE'),
    message('err','assistant','PRIVATE',{stopReason:'error'}),
    message('answer','assistant',[{type:'thinking',thinking:'PRIVATE'},{type:'text',text:'回答'}],{stopReason:'stop'}),
    {...message('sibling','user','PRIVATE'),parentId:'q',activeLeafId:'answer'}
  ]
  fs.writeFileSync(file,journal(rows))
  const [row] = await readers.list('omp-legacy')
  assert.equal(row.id,id)
  assert.equal(row.title,'例子')
  assert.ok(Number.isSafeInteger(row.updated))
  const result = await readers.read('omp-legacy',id)
  assert.deepEqual(result.messages,[{role:'user',text:'问题',timestamp:151,eid:'q',index:0},
    {role:'assistant',text:'回答',eid:'answer',index:8}])
  const archive = createLegacyHistory(dir)
  const opened = await archive.messages({id})
  assert.equal(opened[4].hidden,true)
  for (const {index,eid} of result.messages) assert.equal(opened[index].journalEntryId,eid)
  assert.equal(publicMessage({type:'message',message:opened[4]}),undefined)
  assert.equal(fs.readFileSync(file,'utf8'),journal(rows))
  fs.appendFileSync(file,journal([message('next','assistant','补充')]))
  await assert.rejects(readers.read('omp-legacy',id),/已变化/)
  assert.notEqual((await readers.list('omp-legacy'))[0].stamp,row.stamp)
  fs.appendFileSync(file,'{"type":"message"')
  await readers.list('omp-legacy')
  assert.deepEqual(await readers.read('omp-legacy',id),{messages:[],partial:true})
  fs.unlinkSync(file)
  assert.deepEqual(await readers.read('omp-legacy',id),{messages:[],partial:true})
})

test('原 OMP 一代线性日志保留序号，只有摘要的会话不伪造正文',async t => {
  const {dir,readers} = fixture(t)
  const root = path.join(dir,'sessions','project')
  fs.mkdirSync(root,{recursive:true})
  fs.writeFileSync(path.join(root,'v1.jsonl'),journal([{type:'session',id:'v1',cwd:dir},
    {type:'compaction',summary:'private'},message(undefined,'user','继续')]))
  fs.writeFileSync(path.join(root,'summary.jsonl'),journal([{type:'session',id:'s',cwd:dir},
    {type:'branch_summary',summary:'private'}]))
  assert.deepEqual((await readers.read('omp-legacy','legacy:v1')).messages,[{index:1,role:'user',text:'继续'}])
  assert.deepEqual(await readers.read('omp-legacy','legacy:s'),{messages:[],partial:true})
  await assert.rejects(readers.read('omp-legacy','legacy:../other'))
})

test('AGY 使用侧栏可见集，跳过工具、备忘及原始步号，单独变化的 WAL 会使版本失效',async t => {
  const {dir,readers,db,agy,handles} = fixture(t)
  const {agyRead,agyList} = agy()
  const id = randomUUID(), hidden = randomUUID(), missing = randomUUID(), recovered = randomUUID()
  db('conversation_summaries.db',`
    CREATE TABLE conversation_summaries(conversation_id PRIMARY KEY,title,nesting_depth);
    INSERT INTO conversation_summaries VALUES ('${id}','对话',0),('${hidden}','PRIVATE',1),('${missing}','仅摘要',0),('${recovered}','补回',0);
    ALTER TABLE conversation_summaries ADD COLUMN last_modified_time;
    ALTER TABLE conversation_summaries ADD COLUMN last_user_input_time;
    ALTER TABLE conversation_summaries ADD COLUMN raw_summary;
    UPDATE conversation_summaries SET last_modified_time='2026-12-24T00:00:00Z' WHERE conversation_id='${missing}';
    UPDATE conversation_summaries SET last_modified_time='2026-12-29T00:00:00Z',last_user_input_time='2026-12-01T00:00:00Z' WHERE conversation_id='${id}';
    UPDATE conversation_summaries SET last_modified_time='2026-12-30T00:00:00Z',raw_summary=X'3a020801' WHERE conversation_id='${recovered}';
    CREATE TABLE conversations_fts(conversation_id,chunk_index,user_step_byte_offsets,agent_step_byte_offsets,user_body,agent_body);
    INSERT INTO conversations_fts VALUES ('${recovered}',0,'[[3,0]]',null,'补回内容',null);`)
  fs.mkdirSync(path.join(dir,'conversations'))
  const raw = new DatabaseSync(path.join(dir,'conversations',id+'.db'))
  handles.push(raw)
  raw.exec(`PRAGMA journal_mode=WAL; CREATE TABLE steps(idx,step_type,step_payload);
    INSERT INTO steps VALUES(3,14,X'9a0103120171'),(6,12,X'00'),(9,15,X'a201030a0161');`)
  const summaries = agyList()
  assert.equal(summaries[0].id,'agy:'+missing)
  assert.equal(summaries[0].messageAt,Date.parse('2026-12-24T00:00:00Z'))
  assert.equal(summaries[0].lastPrompt,0)
  assert.equal(summaries.find(row=>row.id==='agy:'+id).messageAt,Date.parse('2026-12-01T00:00:00Z'))
  const createdOnly = summaries.find(row=>row.id==='agy:'+recovered)
  assert.equal(createdOnly.created,1000)
  assert.equal(createdOnly.messageAt,0)
  const rows = await readers.list('agy')
  assert.deepEqual(rows.map(r=>r.id).sort(),[id,missing,recovered].map(x=>'agy:'+x).sort())
  await assert.rejects(readers.read('agy','agy:'+hidden))
  const {messages,partial} = await readers.read('agy','agy:'+id)
  assert.equal(partial,false)
  assert.deepEqual(messages,[{role:'user',text:'q',index:0},{role:'assistant',text:'a',index:1}])
  assert.deepEqual(messages.map(x=>x.text),agyRead({id:'agy:'+id}).messages.map(m=>m.content))
  assert.deepEqual(await readers.read('agy','agy:'+missing),{messages:[],partial:true})
  assert.deepEqual(await readers.read('agy','agy:'+recovered),{messages:[{index:0,role:'user',text:'补回内容'}],partial:true})
  const stamp = list => list.find(x=>x.id==='agy:'+id).stamp
  raw.exec(`INSERT INTO steps VALUES(12,14,X'9a0103120172'),(13,15,X'80');`)
  assert.notEqual(stamp(await readers.list('agy')),stamp(rows))
  const current = await readers.read('agy','agy:'+id)
  assert.ok(current.partial)
  assert.deepEqual(current.messages.at(-1),{role:'user',text:'r',index:2})
})

const root = '20261201_100000_abcdef', child = '20261201_100001_abcdef', other = '20261201_100002_abcdef'
const key = 'hermes:'+root
const schema = `CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,parent_session_id TEXT,end_reason TEXT,hidden INTEGER DEFAULT 0);
  CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,timestamp REAL,display_order INTEGER,active INTEGER,compacted INTEGER);`

test('Hermes 折叠压缩链且原位修订可单独失效，过滤和定位与打开历史一致',async t => {
  const {dir,readers,db} = fixture(t)
  db('state.db',`${schema}
    CREATE INDEX idx_messages_session ON messages(session_id,timestamp);
    CREATE INDEX idx_messages_session_id ON messages(session_id,id);
    INSERT INTO sessions VALUES('${root}','开头',null,'compression',0),('${child}','现标题','${root}',null,0),
      ('${other}','独立会话',null,null,0),('20261201_100003_abcdef','PRIVATE',null,null,1);
    INSERT INTO messages VALUES (1,'${root}','user','开场',10,1,0,1),(2,'${root}','assistant','PRIVATE',11,2,0,1),
      (3,'${root}','assistant','答复',11,2,1,0),(4,'${child}','assistant','答复',11,1,1,0),
      (5,'${child}','user','[CONTEXT SUMMARY]: PRIVATE',12,2,1,0),(6,'${child}','tool','PRIVATE',13,3,1,0),
      (7,'${child}','assistant','<think>PRIVATE</think>结束',14,4,1,0),(8,'${other}','user','另一个',9,1,1,0);`)
  const file = path.join(dir,'state.db'), before = fs.readFileSync(file)
  const rows = await readers.list('hermes')
  assert.deepEqual(rows.map(r=>r.id),[key,'hermes:'+other])
  assert.equal(rows[0].title,'现标题')
  assert.equal(rows[0].updated,14000)
  const result = await readers.read('hermes',key)
  assert.equal(result.partial,false)
  assert.deepEqual(result.messages.map(x=>x.text),['开场','答复','结束'])
  const ui = await createHermesHistory(dir).read({id:key})
  assert.deepEqual(result.messages,ui.messages.map(({role,content,timestamp},index)=>({role,text:content,timestamp,index})))
  await assert.rejects(readers.read('hermes','hermes:'+child))
  readers.close()
  assert.deepEqual(fs.readFileSync(file),before)
  db('state.db',`UPDATE messages SET content='改写' WHERE id=3`)
  const next = await readers.list('hermes')
  assert.notEqual(next[0].stamp,rows[0].stamp)
  assert.equal(next[1].stamp,rows[1].stamp)
  readers.close()
  db('state.db',`DELETE FROM sessions WHERE id='${child}'`)
  const truncated = await readers.list('hermes')
  assert.notEqual(truncated[0].stamp,next[0].stamp)
  assert.ok((await readers.read('hermes',key)).partial)
})

test('Hermes 覆盖数含可读链的空载体和未认领的有效正文，不含空链及隐藏分支',t => {
  const {dir,db} = fixture(t)
  const cycle = '20261201_100003_abcdef', empty = '20261201_100004_abcdef', hidden = '20261201_100005_abcdef'
  db('state.db',`${schema}
    INSERT INTO sessions VALUES('${root}','开头',null,'compression',0),('${child}','标题','${root}',null,0),
      ('${other}','孤立段','${cycle}','compression',0),('${cycle}','环','${other}','compression',0),
      ('${empty}','空链',null,null,0),('${hidden}','PRIVATE','${root}',null,1);
    INSERT INTO messages VALUES(1,'${child}','user','正文',11,1,1,0),(2,'${other}','user','未认领',12,1,1,0),
      (3,'${cycle}','tool','PRIVATE',13,1,1,0),(4,'${empty}','user','[System: PRIVATE]',14,1,1,0),
      (5,'${hidden}','user','PRIVATE',15,1,1,0);`)
  const batch = openHermesBatch(dir)
  try {
    assert.deepEqual(batch.rows.map(r=>[r.id,r.segments]),[[key,2]])
    assert.equal(batch.eligibleSegments,3)
    assert.deepEqual(batch.read(key).messages.map(m=>m.content),['正文'])
    assert.throws(()=>batch.read('hermes:'+other),/未找到/)
  } finally { batch.close() }
})

test('Hermes 分支重新归入主线后，旧批次与单条检查都拒绝使用原分支 ID',async t => {
  const {readers,db} = fixture(t)
  db('state.db',`${schema}
    ALTER TABLE sessions ADD COLUMN started_at REAL;
    ALTER TABLE sessions ADD COLUMN ended_at REAL;
    INSERT INTO sessions VALUES('${root}','开头',null,'compression',0,1,10),('${child}','主线','${root}',null,0,10,11),
      ('${other}','分支','${root}',null,0,10.0001,12);
    INSERT INTO messages VALUES(1,'${root}','user','开头',1,1,1,0),(2,'${child}','user','主线',11,1,1,0),
      (3,'${other}','user','分支',12,1,1,0);`)
  const branch = 'hermes:'+other
  const rows = await readers.list('hermes')
  assert.deepEqual(rows.map(r=>[r.id,r.segments]),[[branch,1],[key,2]])
  assert.deepEqual((await readers.read('hermes',key)).messages.map(m=>m.text),['开头','主线'])
  db('state.db',`UPDATE sessions SET ended_at=10.0001 WHERE id='${root}'`)
  assert.equal(await readers.check('hermes',branch),undefined)
  await assert.rejects(readers.read('hermes',branch),/已变化/)
  await assert.rejects(readers.read('hermes',key),/已变化/)
  await readers.list('hermes')
  assert.deepEqual((await readers.read('hermes',key)).messages.map(m=>m.text),['开头','分支'])
  assert.deepEqual((await readers.read('hermes','hermes:'+child)).messages.map(m=>m.text),['主线'])
})

test('检查 Hermes 当前链时忽略其他对话，列表与读正文之间允许写入并重新验证可见性',async t => {
  const {readers,db} = fixture(t)
  db('state.db',`${schema}
    INSERT INTO sessions VALUES('${root}','会话',null,'compression',0),('${child}','末段','${root}',null,0),
      ('${other}','独立会话',null,null,0);
    INSERT INTO messages VALUES(1,'${root}','user','原文',10,1,1,0),(2,'${child}','assistant','答案',11,1,1,0),
      (3,'${other}','user','另一会话',9,1,1,0);`)
  const [{title,stamp}] = await readers.list('hermes')
  assert.deepEqual(await readers.check('hermes',key),{title,stamp})
  assert.equal(await readers.check('hermes','hermes:'+child),undefined)
  assert.equal(await readers.check('hermes','hermes:../../state.db'),undefined)
  db('state.db',`UPDATE messages SET content='修订' WHERE id=2`)
  assert.notEqual((await readers.check('hermes',key)).stamp,stamp)
  await assert.rejects(readers.read('hermes',key),/已变化/)
  assert.equal((await readers.read('hermes','hermes:'+other)).messages[0].text,'另一会话')
  db('state.db',`UPDATE sessions SET hidden=1 WHERE id='${root}'`)
  assert.equal(await readers.check('hermes',key),undefined)
  await assert.rejects(readers.read('hermes',key),/已变化/)
})

test('Hermes 旧版无索引数据库依然按会话隔离，坏的多模态正文标记不完整',async t => {
  const {readers,db} = fixture(t)
  db('state.db',`CREATE TABLE sessions(id TEXT); CREATE TABLE messages(session_id,role,content,timestamp);
    INSERT INTO sessions VALUES('${root}'),('${other}');
    INSERT INTO messages VALUES ('${root}','user','提问',1),('${other}','user','其他会话',2),
      ('${root}','assistant',char(0)||'json:{',3),('${root}','tool','PRIVATE',5);`)
  const rows = await readers.list('hermes')
  assert.equal(rows[0].id,'hermes:'+other)
  assert.equal(rows[1].updated,5000)
  assert.equal(rows[1].messageAt,1000)
  assert.deepEqual(await readers.read('hermes',key),{messages:[{role:'user',text:'提问',index:0,timestamp:1000}],partial:true})
  assert.equal((await readers.read('hermes','hermes:'+other)).messages[0].text,'其他会话')
})

test('目录缺失、数据库损坏与有效空库有不同结果，读取不创建原库',async t => {
  const {dir,readers,db,agy} = fixture(t)
  agy()
  for (const source of ['omp-legacy','agy','hermes','omp']) await assert.rejects(readers.list(source))
  assert.deepEqual(fs.readdirSync(dir),[])
  for (const [source,file,ddl] of [['agy','conversation_summaries.db','CREATE TABLE conversation_summaries(conversation_id);'],['hermes','state.db',schema]]) {
    const name = path.join(dir,file)
    fs.writeFileSync(name,'corrupt')
    await assert.rejects(readers.list(source))
    assert.equal(fs.readFileSync(name,'utf8'),'corrupt')
    fs.unlinkSync(name)
    db(file,'CREATE TABLE incompatible(id);')
    await assert.rejects(readers.list(source))
    db(file,ddl)
    assert.deepEqual(await readers.list(source),[])
  }
  fs.mkdirSync(path.join(dir,'sessions'))
  assert.deepEqual(await readers.list('omp-legacy'),[])
})
