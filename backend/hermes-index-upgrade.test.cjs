'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { EventEmitter, once } = require('node:events')
const { DatabaseSync } = require('node:sqlite')
const { archiveSource } = require('./archive-search.cjs')
const { SearchIndexStore } = require('./search-index-store.cjs')

const root = '20260630_014100_aaaaaa', next = '20260630_014110_bbbbbb'
const fork = '20260630_014130_cccccc', orphan = '20260630_014200_dddddd'
const start = Date.UTC(2026,5,30,1,41)/1000
const title = '六月开发记录', game = '云上小镇夏夜冒险记'
const first = '帮我看看六月的游戏项目', main = `《${game}》的头像在左下角`
const parallel = '并行分支单独调试音效', separate = '旧会话单独调整字幕'

function seed(file,dir) {
  const db = new DatabaseSync(file)
  try {
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, source TEXT DEFAULT 'cli', title TEXT,
        parent_session_id TEXT, started_at INTEGER, ended_at INTEGER, end_reason TEXT, model_config TEXT);
      CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp INTEGER);
      CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
      CREATE INDEX idx_messages_session ON messages(session_id,timestamp);`)
    const session = db.prepare('INSERT INTO sessions(id,title,parent_session_id,started_at,ended_at,end_reason) VALUES(?,?,?,?,?,?)')
    session.run(root,title,null,start,start+10,'compression')
    session.run(next,title,root,start+10,null,null)
    session.run(fork,title,root,start+30,null,null)
    session.run(orphan,'六月字幕','20260629_230000_eeeeee',start+60,null,null)
    const message = db.prepare('INSERT INTO messages VALUES(?,?,?,?,?)')
    message.run(1,root,'user',first,start+1)
    message.run(2,next,'assistant',main,start+45)
    message.run(3,fork,'user',parallel,start+45)
    message.run(4,orphan,'user',separate,start+61)
  } finally { db.close() }

  // Both children have the same title and activity. The old tie-break picked
  // the later fork, so only the chain stamp distinguishes the corrected row.
  function revision(id,time,text) {
    const meta = JSON.stringify([id,'user',time,Buffer.byteLength(text)])
    return createHash('sha256').update(meta).update(text).digest('base64url')
  }
  const stamp = JSON.stringify([[root,'compression',null,revision(1,start+1,first)],
    [fork,null,null,revision(3,start+45,parallel)]])
  fs.mkdirSync(dir)
  const store = new SearchIndexStore(path.join(dir,'hermes.sqlite'))
  try {
    store.replace({id:'hermes:'+root,title,updated:(start+45)*1000,stamp}, {partial:false,messages:[
      {index:0,role:'user',text:first,timestamp:(start+1)*1000},
      {index:1,role:'user',text:parallel,timestamp:(start+45)*1000}
    ]})
  } finally { store.close() }
}

test('Hermes 启动自动纠正旧索引的压缩链，补齐并行和缺父会话，近似游戏名可回看原文', {timeout:10000}, async t => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-hermes-upgrade-')))
  const file = path.join(home,'state.db'), dir = path.join(home,'index')
  let index
  t.after(async () => {
    try { await index?.close() }
    finally { fs.rmSync(home,{recursive:true,force:true,maxRetries:5}) }
  })
  seed(file,dir)
  const before = fs.readFileSync(file)
  const events = new EventEmitter()
  function broadcast(event) {
    if (event.type === 'searchIndex' && event.source === 'hermes' && event.phase !== 'running')
      events.emit('finished',event.phase)
  }
  const previous = process.env.HERMES_HOME
  process.env.HERMES_HOME = home
  try { index = archiveSource({source:'hermes',dir,broadcast}) }
  finally {
    if (previous === undefined) delete process.env.HERMES_HOME
    else process.env.HERMES_HOME = previous
  }
  const [phase] = await once(events,'finished',{signal:t.signal})
  const state = index.status()
  assert.equal(phase,'ready',state.error || undefined)
  assert.deepEqual(state.segments,{total:4,indexed:4,partial:0})
  assert.equal(state.total,3)
  assert.equal(state.messages,4)

  for (const [text,id,pos] of [[first,root,0],[game,root,1],[parallel,fork,0],[separate,orphan,0]]) {
    const {groups} = await index.search(text,true)
    assert.deepEqual(groups.map(hit=>[hit.id,hit.index,hit.count]),[['hermes:'+id,pos,1]],text)
  }
  const query = '云上小镇春日冒险记'
  assert.deepEqual((await index.search(query,true)).groups,[])
  const {groups,rows,incomplete} = await index.search(query,true,true)
  assert.equal(incomplete,false)
  assert.deepEqual(groups.map(hit=>[hit.id,hit.index,hit.matchedText,hit.distance]),[['hermes:'+root,1,game,2]])
  const [hit] = groups
  const row = rows.find(row=>row.id === hit.id)
  assert.deepEqual(await index.context({...row,index:hit.index},hit.matchedText),[
    {role:'user',text:first},{role:'assistant',text:main}
  ])
  assert.deepEqual(fs.readFileSync(file),before)
})
