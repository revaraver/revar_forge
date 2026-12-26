'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {DatabaseSync} = require('node:sqlite')
const {SearchIndexStore} = require('./search-index-store.cjs')

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'forge-search-store-'))
  const file = path.join(root,'index.sqlite')
  const handles = []
  function open(Type = SearchIndexStore) {
    const db = new Type(file)
    handles.push(db)
    return db
  }
  t.after(() => {
    for (const handle of handles.reverse()) if (handle.isOpen !== false) handle.close()
    fs.rmSync(root,{recursive:true,force:true})
  })
  return open
}
const row = {id:'legacy:one',title:'项目标题',updated:101.375,stamp:'revision-1'}
const user = (index,text) => ({index,text,role:'user'})
const assistant = (index,text) => ({index,text,role:'assistant'})

test('近似正文复用三字符索引，重复命中不会挤掉其他会话，删除后无残留',t=>{
  const store=fixture(t)(), query='独立剧场星际航海', name='独立剧场星空航海'
  store.replace(row,{messages:[user(32,`提问：${name}的海报`)]})
  store.replace({...row,id:'legacy:two'},{messages:Array.from({length:300},(_,i)=>assistant(i,name))})
  assert.deepEqual(store.search(query),[])
  const hits=store.search(query,true)
  assert.equal(hits.length,2)
  assert.deepEqual(store.context(row.id,32,hits.find(h=>h.id===row.id).matchedText),[{role:'user',text:`提问：${name}的海报`}])
  store.remove([row.id])
  assert.deepEqual(store.search(query,true).map(h=>h.id),['legacy:two'])
})

test('literal substring hits count distinct messages and keep the newest source position', t => {
  const store = fixture(t)()
  const body = '相同关键字 KEY key " OR * %_\n\0尾部𠀀'
  store.replace(row,{messages:[
    {...assistant(18,body),eid:'a',timestamp:203.5}, user(4,'key 相同关键字'), user(6,'相同关 关关键 键字')
  ],partial:true})
  assert.deepEqual(store.catalog(),[{...row,partial:true}])
  const latest = {id:row.id,role:'assistant',eid:'a',index:18,timestamp:203.5,count:2,snippet:body}
  for (const query of ['key','KEY','Ke','k','相同关键字']) assert.deepEqual(store.search(query),[latest],query)
  for (const query of ['相','关键']) assert.deepEqual(store.search(query),[{...latest,count:3}],query)
  for (const query of ['" OR *','%_','\n\0尾','\0','尾部𠀀','𠀀','部𠀀']) {
    assert.deepEqual(store.search(query),[{...latest,count:1}],query)
  }
  for (const query of ['',row.title,'\n 尾','* NEAR','%\n','相同关键字尾']) assert.deepEqual(store.search(query),[],query)
})

test('trigram intersections are verified against original text, including very long queries', t => {
  const store = fixture(t)()
  const prefix = 'a'.repeat(800)
  store.replace(row,{messages:[user(0,'abc bcd cde'),assistant(1,prefix+'yes')]})
  for (const query of ['abcde',prefix+'no',prefix+'a']) assert.deepEqual(store.search(query),[])
  assert.equal(store.search(prefix+'yes')[0].index,1)
  store.replace(row,{messages:[user(0,'İ'.repeat(150)+'中文结束')]})
  assert.match(store.search('中文结束')[0].snippet,/中文结束/)
  assert.equal(store.search('i\u0307i')[0].index,0)
})

test('replacement, deletion and reopening keep counts, catalog and FTS consistent across connections', t => {
  const open = fixture(t), writer = open(), reader = open()
  const other = {...row,id:'legacy:two',updated:202}
  const initial = {messages:[user(0,'old old'),assistant(3,'old')],partial:true}
  const next = {...row,stamp:'revision-2'}
  for (let i = 0; i < 2; i++) writer.replace(row,initial)
  writer.replace(other,{messages:[user(0,'old')]})
  assert.equal(reader.stats().messages,3)
  assert.equal(reader.search('old').length,2)
  assert.throws(() => writer.replace(next,{messages:[user(1,'new'),assistant(1,'duplicate')]}),/UNIQUE/)
  assert.equal(reader.search('old').find(hit => hit.id === row.id).count,2)
  assert.deepEqual(reader.search('new'),[])
  assert.deepEqual(reader.catalog(),[{...other,partial:false},{...row,partial:true}])
  writer.replace(next,{messages:[assistant(7,'new')]})
  assert.deepEqual(reader.search('old').map(hit => hit.id),[other.id])
  assert.deepEqual(reader.context(row.id,0,'old'),[])
  reader.remove([other.id,other.id,'legacy:gone'])
  const stats = writer.stats()
  assert.equal(stats.messages,1)
  assert.ok(stats.updated > 0 && stats.updated <= Date.now() && stats.bytes > 0)
  assert.deepEqual(writer.search('old'),[])
  writer.close()
  reader.close()
  const reopened = open()
  assert.deepEqual(reopened.stats(),stats)
  assert.deepEqual(reopened.catalog(),[{...next,partial:false}])
  assert.deepEqual(reopened.search('new'),[{id:row.id,role:'assistant',index:7,timestamp:null,count:1,snippet:'new'}])
  reopened.replace(next,{messages:[]})
  assert.equal(reopened.stats().messages,0)
  assert.deepEqual(reopened.search('new'),[])
  assert.deepEqual(reopened.catalog(),[{...next,partial:false}])
})

test('short Chinese matches require contiguous characters and removing a large body releases its pages', t => {
  const store = fixture(t)()
  store.replace(row,{messages:[user(0,'搜 索'),user(1,'搜索'.repeat(20000))]})
  const before = store.stats().bytes
  assert.equal(store.search('搜')[0].count,2)
  assert.equal(store.search('搜索')[0].count,1)
  store.remove([row.id])
  assert.deepEqual(store.search('搜索'),[])
  assert.deepEqual(store.search('搜索搜'),[])
  assert.ok(store.stats().bytes < before)
})

test('a reader never observes a partly replaced conversation', t => {
  const open = fixture(t), writer = open(), reader = open()
  writer.replace(row,{messages:[user(0,'previous')]})
  const interrupted = {
    get index() {
      assert.deepEqual(reader.catalog(),[{...row,partial:false}])
      assert.deepEqual(reader.search('pending'),[])
      assert.equal(reader.search('previous')[0].index,0)
      throw Error('interrupted')
    }
  }
  assert.throws(() => writer.replace({...row,stamp:'new'},{messages:[user(0,'pending'),interrupted]}),/interrupted/)
  assert.equal(writer.search('previous')[0].index,0)
  assert.deepEqual(writer.search('pending'),[])
})

test('context validates body and title hits, follows visible neighbors across gaps and keeps a distant keyword', t => {
  const store = fixture(t)()
  const visible = [user(1,'一'),assistant(3,'二'),user(7,'三'),assistant(9,'Four'),user(20,'五'),assistant(25,'六'),user(30,'七')]
  const plain = visible.map(({role,text}) => ({role,text}))
  store.replace(row,{messages:visible})
  assert.deepEqual(store.context(row.id,9,'FOUR'),plain.slice(1,6))
  assert.deepEqual(store.context(row.id,1,'一'),plain.slice(0,3))
  assert.deepEqual(store.context(row.id,null,'标题'),plain.slice(-5))
  for (const [index,text] of [[8,'Four'],[9,'标题'],[9,''],[null,'Four']]) {
    assert.deepEqual(store.context(row.id,index,text),[])
  }
  const long = '𠀀'.repeat(5000)
  store.replace(row,{messages:[user(0,long+'A'),assistant(4,long+'Needle'+long),user(8,'B'+long)]})
  const context = store.context(row.id,4,'needle')
  assert.equal(context.length,3)
  assert.match(context[0].text,/A$/)
  assert.match(context[1].text,/Needle/)
  assert.match(context[2].text,/^B/)
  for (const records of [context,store.context(row.id,null,'项目')]) {
    assert.ok(records.reduce((sum,m) => sum + m.text.length,0) <= 6000)
    assert.ok(records.every(m => m.text.isWellFormed()))
  }
})

test('only an older owned index is invalidated, preserving unrelated and newer files', t => {
  const unrelated = fixture(t), db = unrelated(DatabaseSync)
  db.exec('CREATE TABLE messages(text); INSERT INTO messages VALUES(42)')
  assert.throws(() => unrelated(),/不是外部会话正文索引/)
  assert.equal(db.prepare('SELECT text FROM messages').get().text,42)
  const open = fixture(t), first = open()
  first.replace(row,{messages:[user(0,'obsolete')]})
  first.close()
  const version = open(DatabaseSync)
  version.exec('PRAGMA user_version=1000')
  assert.throws(() => open(),/版本过新/)
  assert.equal(version.prepare('SELECT count(*) n FROM messages').get().n,1)
  version.exec('PRAGMA user_version=0')
  const fresh = open()
  assert.deepEqual(fresh.catalog(),[])
  assert.deepEqual(fresh.search('obsolete'),[])
  assert.equal(fresh.stats().messages,0)
})
