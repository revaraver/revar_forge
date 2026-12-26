'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const start=require('./conversation-sync.cjs')
const {NativeIndex}=require('./conversation-index.cjs')
const {DatabaseSync}=require('node:sqlite')
const encode=o=>JSON.stringify(o)+'\n'
const msg=(id,parentId,content)=>encode({type:'message',id,parentId,message:{role:'user',content}})
function setup(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forge-sql-')),dataDir=path.join(root,'data'),sessionDir=path.join(root,'sessions')
  const folder=path.join(sessionDir,'bucket'),id=randomUUID(),file=path.join(folder,id+'.jsonl'),db=path.join(dataDir,'conversations.sqlite')
  fs.mkdirSync(folder,{recursive:true});fs.mkdirSync(dataDir)
  const bytes=encode({type:'session',version:3,id,cwd:root})+msg('a',null,'开始消息')
  fs.writeFileSync(file,bytes)
  let service
  t.after(async()=>{await service?.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:5})})
  return {file,db,bytes,id,dataDir,sessionDir,async open(){service=start({dataDir,sessionDir});await service.ready;return service},async stop(){await service.close();service=null}}
}
test('排空时暂缓关闭事件触发的同步，取消退出后补写遗漏的消息',async t=>{
  const f=setup(t),s=await f.open()
  t.mock.timers.enable({apis:['setTimeout']})
  s.schedule(true,300)
  s.setDraining(true)
  fs.appendFileSync(f.file,msg('b','a','退出时写入'))
  s.observe({type:'worker',closed:true})
  t.mock.timers.tick(12000)
  assert.equal(s.status().pending,0)
  s.setDraining(false)
  t.mock.timers.tick(1)
  assert.equal(s.status().pending,1)
  const {hits}=await s.searchBody({id:f.id,text:'退出时写入'})
  assert.deepEqual(hits,[{eid:'b',count:1}])
})
test('优化前拒绝活动任务、原生占用、重复请求及未同步的截断日志',async t=>{
  const f=setup(t),s=await f.open()
  await assert.rejects(s.optimize(()=>true),/等待任务结束/)
  await s.nativeStart([])
  try{await assert.rejects(s.optimize(),/退出原生会话/)}finally{await s.nativeEnd()}
  fs.writeFileSync(f.file,f.bytes.split('\n')[0]+'\n')
  try {
    const pending=s.optimize()
    await assert.rejects(s.optimize(),/正在优化/)
    await assert.rejects(pending,/未同步完成.*历史事件缺失/)
    assert.equal(s.status().events,1)
  } finally {fs.writeFileSync(f.file,f.bytes)}
})

 test('优化压实空闲页，重压后两份同内容工具日志仍可逐字节恢复',async t=>{
   const f=setup(t),dir=path.join(f.file.slice(0,-6),'local')
   const raw=Buffer.from(Array.from({length:18000},(_,i)=>`tool ${i%97}: ${i} ${i%357} output\n`).join(''))
   fs.mkdirSync(dir,{recursive:true})
   for(const name of ['1.log','2.log'])fs.writeFileSync(path.join(dir,name),raw)
   const s=await f.open()
   const db=new DatabaseSync(f.db)
   try{db.exec('CREATE TABLE scratch(x); INSERT INTO scratch VALUES(zeroblob(2097152)); DROP TABLE scratch; PRAGMA wal_checkpoint(TRUNCATE)')}
   finally{db.close()}
   const result=await s.optimize()
   assert.ok(result.reclaimedBytes>1024*1024)
   assert.ok(result.repackedBlocks>0)
   await f.stop()
   const index=new NativeIndex(f.db)
   try{
     const logs=[...index._files(f.id)].filter(file=>file.name.endsWith('.log'))
     assert.equal(logs.length,2)
     for(const log of logs)assert.deepEqual(log.bytes,raw)
     index._verifySearch()
   }finally{index.close()}
 })
test('优化经单写线程同步追加消息，返回物理字节统计并保留检索结果',async t=>{
  const f=setup(t),s=await f.open()
  fs.appendFileSync(f.file,msg('b','a','优化前追加'))
  const result=await s.optimize()
  for(const key of ['beforeBytes','afterBytes','reclaimedBytes','repackedBlocks','sharedBytes'])
    assert.ok(Number.isSafeInteger(result[key])&&result[key]>=0,key)
  assert.ok(result.afterBytes>0)
  assert.equal(result.reclaimedBytes,Math.max(0,result.beforeBytes-result.afterBytes))
  assert.equal(s.status().events,2)
  assert.deepEqual(await s.matches('优化前追加'),[f.id])
})
test('正式接入：首次导入整批校验失败回退、保留原件、修复后再启动',async t=>{
  const f=setup(t),bad=path.join(path.dirname(f.file),'broken.jsonl')
  fs.writeFileSync(bad,'{')
  const s=await f.open()
  assert.equal(s.status().mode,'jsonl');assert.ok(s.status().error)
  const index=await s.searchIndex({action:'status'})
  assert.equal(index.phase,'error');assert.equal(index.error,s.status().error)
  assert.deepEqual(await s.searchBody({text:'开始'}),{ready:false,groups:[]})
  assert.deepEqual(await s.searchBody({text:'开始',id:f.id}),{ready:false,hits:[],indexedBytes:0,lastEid:null})
  assert.equal(fs.existsSync(f.db),false)
  assert.equal(fs.readFileSync(f.file,'utf8'),f.bytes)
  fs.unlinkSync(bad);await s.checkpoint(true)
  assert.equal(s.status().chats,1,s.status().error)
  assert.equal(s.status().mode,'sqlite')
  await f.stop()
  fs.appendFileSync(f.file,msg('b','a','旧版追加'))
  const again=await f.open()
  assert.deepEqual(await again.matches('旧版追加'),[f.id])
  assert.equal(again.status().events,2)
})
test('正式接入：侧文件独立追加、归属变更、截断保护、删除意图恢复',async t=>{
  const f=setup(t),s=await f.open(),project=randomUUID()
  const dir=f.file.slice(0,-6);fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir,'__advisor.jsonl'),encode({type:'session',version:3,id:randomUUID(),cwd:dir})+msg('x',null,'顾问'))
  fs.writeFileSync(path.join(f.dataDir,'scopes.json'),JSON.stringify({members:{['sid:'+f.id]:project}}))
  await s.checkpoint(true)
  assert.equal(s.status().journals,2,s.status().error)
  assert.equal(s.record(f.file,fs.statSync(f.file)).row.id,f.id)
  fs.writeFileSync(f.file,f.bytes.split('\n')[0]+'\n');await s.checkpoint(true)
  assert.match(s.status().error,/历史事件缺失/)
  const index=await s.searchIndex({action:'build'})
  assert.equal(index.phase,'partial');assert.equal(index.failed,1);assert.equal(index.done,0)
  assert.match(index.error,/历史事件缺失/)
  assert.deepEqual(await s.searchContext({id:f.id}),[])
  assert.equal(s.record(f.file,fs.statSync(f.file)),undefined)
  const db=new NativeIndex(f.db)
  try{assert.equal(db.get(f.id).project,project);assert.equal(db.verify().events,2)}finally{db.close()}
  fs.writeFileSync(f.file,f.bytes);await s.checkpoint(true)
  assert.equal(s.status().pending,0)
  const queue=path.join(f.dataDir,'conversation-deletions');fs.mkdirSync(queue)
  fs.writeFileSync(path.join(queue,f.id+'.json'),JSON.stringify({id:f.id,file:f.file}))
  await s.checkpoint(true);assert.equal(s.status().chats,1)
  fs.unlinkSync(f.file);await f.stop()
  const next=await f.open();assert.equal(next.status().chats,0);assert.equal(next.status().blocks,0)
})

test('正文索引按消息分组，短词与带引号的字面量均只查询主日志可见文本',async t=>{
  const f=setup(t),{id,file}=f, peer=randomUUID(),task=randomUUID()
  const header=(id,forkTrigger)=>encode({type:'session',version:3,id,cwd:f.sessionDir,forkTrigger})
  const token='A"B*',secret='隐藏测试', timestamp=1690000000000
  const value=`${token} ${token.toLowerCase()} ${token} aaaaa 𠮷甲 𠮷甲`
  fs.appendFileSync(file,msg('b','a',token)+encode({type:'message',id:'c',parentId:'b',message:{role:'assistant',timestamp,content:[
    {type:'thinking',thinking:secret},{type:'text',text:secret,redacted:true},{type:'text',text:value},
    {type:'toolCall',name:'lookup',arguments:{text:secret}}, {type:'image',data:secret}
  ]}})+encode({type:'message',id:'d',parentId:'c',message:{role:'toolResult',content:secret}})+
    encode({type:'message',id:'e',parentId:'d',hidden:true,message:{role:'user',content:secret}})+
    encode({type:'message',id:'f',parentId:'e',message:{role:'user',attribution:'agent',content:secret}})+
    encode({type:'branch_summary',id:'g',parentId:'f',summary:secret})+
    encode({type:'compaction',id:'h',parentId:'g',summary:secret})+
    encode({type:'custom_message',id:'i',parentId:'h',content:secret}))
  fs.writeFileSync(path.join(path.dirname(file),peer+'.jsonl'),header(peer)+msg('b',null,token))
  const dir=file.slice(0,-6);fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir,'agent.jsonl'),header(task,'task')+msg('c',null,token+secret))
  const s=await f.open()
  for(const text of [token,'a"']) {
    const {groups,ready}=await s.searchBody({text})
    assert.equal(ready,true,s.status().error);assert.equal(groups.length,2)
    assert.deepEqual(groups.find(g=>g.id===id),{id,count:2,snippet:value,role:'assistant',eid:'c',timestamp})
    assert.deepEqual(groups.find(g=>g.id===peer),{id:peer,count:1,snippet:token,role:'user',eid:'b',timestamp:null})
    const result=await s.searchBody({text,id})
    assert.equal(result.indexedBytes,fs.statSync(file).size);assert.equal(result.lastEid,'i')
    assert.deepEqual(result.hits,[{eid:'b',count:1},{eid:'c',count:3}])
  }
  for(const text of [secret,'隐藏','隐']) {
    assert.deepEqual((await s.searchBody({text})).groups,[])
    assert.deepEqual((await s.searchBody({text,id})).hits,[])
  }
  for(const [text,count] of [['aaa',1],['aa',2],['𠮷甲',2],[' '+token+' ',1]]) {
    assert.deepEqual((await s.searchBody({text,id})).hits,[{eid:'c',count}])
  }
  assert.deepEqual(await s.searchBody({text:token,id:task}),{ready:true,hits:[],indexedBytes:0,lastEid:null})
})

test('最终正文检索在分组前排除工具和中断回答，保留旧格式与完整回答',async t=>{
  const f=setup(t),{id}=f
  const reply=(id,parentId,content,stopReason,timestamp)=>encode({type:'message',id,parentId,
    message:{role:'assistant',content,stopReason,timestamp}})
  const prefix=msg('u','a','共同词')+reply('b','u','共同词')+reply('c','b','共同词','stop')
  const fromByte=Buffer.byteLength(f.bytes+prefix)
  fs.appendFileSync(f.file,prefix+reply('d','c',[{type:'text',text:'共同词共同词'},
    {type:'text',text:'私密',private:true}],'end_turn',10)+reply('e','d','共同词中断','aborted')+
    reply('f','e','共同词调用','toolUse')+reply('g','f',[{type:'text',text:'共同词调用'},{type:'toolCall'}],'stop',20)+
    encode({type:'message',id:'h',parentId:'g',message:{role:'toolResult',content:'共同词结果'}})+msg('i','h','   '))
  const s=await f.open()
  for(const text of ['共同词','共']) {
    assert.deepEqual((await s.searchBody({text,finalOnly:true})).groups,
      [{id,count:4,snippet:'共同词共同词',role:'assistant',eid:'d',timestamp:10}])
    assert.deepEqual((await s.searchBody({text})).groups,
      [{id,count:7,snippet:'共同词调用',role:'assistant',eid:'g',timestamp:20}])
    assert.deepEqual(await s.searchBody({text,id,fromByte,finalOnly:true}),
      {ready:true,hits:[{eid:'d',count:2}],indexedBytes:fs.statSync(f.file).size,lastEid:'i'})
  }
  for(const text of ['中断','调用','结果','私密',' ']) {
    assert.deepEqual((await s.searchBody({text,finalOnly:true})).groups,[])
  }
})

test('近似正文仅取主日志活动路径的最佳索引命中，过滤未完成回答后仍可选次优结果',async t=>{
  const f=setup(t),{id,file}=f,dir=file.slice(0,-6),task=randomUUID()
  const query={text:'Lighthouse',near:true},final={...query,finalOnly:true}
  const reply=(id,parentId,content,timestamp)=>encode({type:'message',id,parentId,
    message:{role:'assistant',content,stopReason:'stop',timestamp}})
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir,'agent.jsonl'),encode({type:'session',version:3,id:task,cwd:dir,forkTrigger:'task'})+
    msg('x',null,'LightZouse'))
  fs.appendFileSync(file,msg('old','a','LightZouse')+reply('b','a','找到 LigXthouYe 了',10)+
    reply('c','b',[{type:'text',text:'LiGHTXouse'},{type:'toolCall'}],20)+msg('d','c',query.text))
  const s=await f.open()
  assert.deepEqual(await s.searchBody(query),{ready:true,groups:[{id,count:1,eid:'c',role:'assistant',timestamp:20,
    snippet:'LiGHTXouse',matchedText:'LiGHTXouse',distance:1}]})
  assert.deepEqual(await s.searchBody(final),{ready:true,groups:[{id,count:1,eid:'b',role:'assistant',timestamp:10,
    snippet:'找到 LigXthouYe 了',matchedText:'LigXthouYe',distance:2}]})
  assert.deepEqual((await s.searchBody({text:'Lig',near:true})).groups,[])
  await f.stop()
  const db=new DatabaseSync(f.db)
  try{db.exec(`DELETE FROM search WHERE rowid=(SELECT row FROM events WHERE eid='b')`)}finally{db.close()}
  const reopened=await f.open()
  assert.deepEqual(await reopened.searchBody(final),{ready:true,groups:[]})
})

test('索引保留非活动分支用于当前页面定位，全局仅计活动路径，回退和反复同步不重复',async t=>{
  const f=setup(t),{file,id}=f,s=await f.open(),text='共同词'
  const first=msg('b','a',text+'旧分支'+text), sibling=msg('c','a',text+'新分支')
  const fromByte=Buffer.byteLength(f.bytes),toByte=fromByte+Buffer.byteLength(first)
  fs.appendFileSync(file,first+sibling)
  const stale=await s.searchBody({text,id})
  assert.equal(stale.indexedBytes,fromByte);assert.equal(stale.lastEid,'a')
  await s.checkpoint(true);await s.checkpoint(true)
  assert.deepEqual((await s.searchBody({text})).groups,[{id,count:1,snippet:text+'新分支',role:'user',eid:'c',timestamp:null}])
  for(const q of [text,'共同']) {
    const selected=await s.searchBody({text:q,id,fromByte,toByte})
    assert.deepEqual(selected.hits,[{eid:'b',count:2}]);assert.equal(selected.indexedBytes,fs.statSync(file).size)
    assert.equal(selected.lastEid,'c')
    assert.deepEqual((await s.searchBody({text:q,id,fromByte:toByte})).hits,[{eid:'c',count:1}])
  }
  fs.appendFileSync(file,encode({type:'model_usage',id:'d',parentId:'c',activeLeafId:'b'}))
  await s.checkpoint(true);await s.checkpoint(true)
  assert.deepEqual((await s.searchBody({text})).groups,[{id,count:1,snippet:text+'旧分支'+text,role:'user',eid:'b',timestamp:null}])
  assert.deepEqual((await s.searchBody({text:'新分支',id})).hits,[{eid:'c',count:1}])
  const previous=fs.readFileSync(file)
  fs.writeFileSync(file,f.bytes);await s.checkpoint(true)
  assert.match(s.status().error,/历史事件缺失/)
  assert.equal((await s.searchBody({text,id})).ready,false)
  fs.writeFileSync(file,previous);await s.checkpoint(true)
  assert.deepEqual((await s.searchBody({text,id})).hits,[{eid:'b',count:2},{eid:'c',count:1}])
})

test('删除后同 UUID、同事件编号恢复仅检索新正文，多次检查点后跨重启一致',async t=>{
  const f=setup(t),{id,file}=f,s=await f.open()
  const queue=path.join(f.dataDir,'conversation-deletions');fs.mkdirSync(queue)
  fs.writeFileSync(path.join(queue,id+'.json'),JSON.stringify({id,file}));fs.unlinkSync(file)
  await s.checkpoint(true)
  assert.deepEqual((await s.searchBody({text:'开始消息'})).groups,[])
  assert.equal((await s.searchBody({id,text:'开始'})).indexedBytes,0)
  fs.writeFileSync(file,f.bytes.replace('开始消息','恢复消息'));await s.checkpoint(true);await s.checkpoint(true)
  await f.stop();const reopened=await f.open()
  for(const text of ['开始消息','开始'])assert.deepEqual((await reopened.searchBody({text,id})).hits,[])
  for(const text of ['恢复消息','恢复'])assert.deepEqual((await reopened.searchBody({text,id})).hits,[{eid:'a',count:1}])
  const db=new NativeIndex(f.db)
  try{assert.equal(db.verify().events,1)}finally{db.close()}
})

test('旧索引没有时间列也能按事件定位，新追加消息读取日志 ISO 时间',async t=>{
  const f=setup(t),{file,id}=f
  await f.open();await f.stop()
  const db=new DatabaseSync(f.db)
  try{db.exec('ALTER TABLE events DROP COLUMN timestamp')}finally{db.close()}
  const s=await f.open()
  assert.deepEqual((await s.searchBody({text:'开始消息'})).groups,[{id,count:1,snippet:'开始消息',role:'user',eid:'a',timestamp:null}])
  const timestamp='2026-01-02T03:04:05.000Z'
  fs.appendFileSync(file,encode({type:'message',id:'b',parentId:'a',timestamp,message:{role:'user',content:'新的消息'}}))
  await s.checkpoint(true)
  assert.deepEqual((await s.searchBody({text:'消息'})).groups,[{id,count:2,snippet:'新的消息',role:'user',eid:'b',timestamp:Date.parse(timestamp)}])
})

test('建立索引同步待写入的旧日志，补齐已有事件，空会话也计作完成',async t=>{
  const f=setup(t),other=randomUUID()
  fs.writeFileSync(path.join(path.dirname(f.file),other+'.jsonl'),encode({type:'session',version:3,id:other,cwd:f.sessionDir}))
  await f.open();await f.stop()
  const db=new DatabaseSync(f.db)
  try{db.exec('DROP TABLE search')}finally{db.close()}
  const s=await f.open(),initial=await s.searchIndex({action:'status'})
  assert.equal(initial.phase,'partial');assert.equal(initial.total,2);assert.equal(initial.done,1);assert.equal(initial.messages,0)
  assert.deepEqual(await s.searchIndex({action:'status'}),initial)
  fs.appendFileSync(f.file,msg('b','a','自动同步正文'))
  const built=await s.searchIndex({action:'build'})
  assert.equal(built.phase,'ready',built.error);assert.equal(built.source,'omp');assert.equal(built.enabled,true)
  assert.equal(built.total,2);assert.equal(built.done,2);assert.equal(built.failed,0);assert.equal(built.messages,2)
  assert.ok(built.bytes>0);assert.ok(Number.isSafeInteger(built.updated)&&built.updated>0&&built.updated<=Date.now())
  for(const text of ['开始消息','自动同步正文'])assert.deepEqual(await s.matches(text),[f.id])
  fs.appendFileSync(f.file,msg('c','b','再次追加正文'));await s.checkpoint()
  assert.equal((await s.searchIndex()).messages,3)
  assert.equal((await s.searchIndex({action:'build'})).messages,3)
})

test('重建从公开正文恢复活动和历史分支及任务日志，保留主库原始数据',async t=>{
  const f=setup(t),task=randomUUID(),dir=f.file.slice(0,-6)
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir,'agent.jsonl'),encode({type:'session',version:3,id:task,cwd:dir,forkTrigger:'task'})+msg('x',null,'任务文本'))
  fs.appendFileSync(f.file,msg('b','a','旧分支正文')+msg('c','a','新分支ABC\0DEF')+
    encode({type:'message',id:'d',parentId:'c',message:{role:'toolResult',content:'工具正文'}}))
  await f.open();await f.stop()
  const snapshot=db=>['chats','events','files','blocks','parts','file_state','sources'].map(table=>db.prepare(`SELECT * FROM ${table}`).all())
  const db=new DatabaseSync(f.db)
  let before
  try {
    before=snapshot(db)
    db.exec(`DELETE FROM search WHERE rowid=(SELECT row FROM events WHERE eid='x');
      DELETE FROM search WHERE rowid=(SELECT row FROM events WHERE eid='c');
      INSERT INTO search(rowid,text) SELECT row,'错误正文' FROM events WHERE eid='c'`)
  } finally {db.close()}
  const s=await f.open()
  const partial=await s.searchIndex();assert.equal(partial.done,0);assert.equal(partial.total,1)
  const working=fs.readFileSync(f.file)
  fs.appendFileSync(f.file,msg('unsynced','d','尚未归档'))
  const result=await s.searchIndex({action:'rebuild'})
  fs.writeFileSync(f.file,working)
  assert.equal(result.phase,'ready',result.error);assert.equal(result.done,1);assert.equal(result.messages,4)
  for(const text of ['工具正文','任务文本','旧分支正文'])assert.deepEqual(await s.matches(text),[])
  assert.deepEqual(await s.matches('abc\0def'),[f.id])
  assert.deepEqual((await s.searchBody({id:f.id,text:'旧分支正文'})).hits,[{eid:'b',count:1}])
  const restored=new NativeIndex(f.db)
  try {
    assert.deepEqual(snapshot(restored._db),before)
    assert.equal(restored.search('任务文本',{includeTasks:true})[0].sid,task)
    assert.equal(restored.verify().events,5)
  } finally {restored.close()}
})

test('重建中解压失败时回滚整个全文索引，仍能搜索其余消息',async t=>{
  const f=setup(t)
  fs.appendFileSync(f.file,msg('b','a','损坏消息')+msg('c','b','后续消息'))
  await f.open();await f.stop()
  const db=new DatabaseSync(f.db)
  try{db.exec(`UPDATE events SET body=x'00' WHERE eid='b'`)}finally{db.close()}
  const s=await f.open(),result=await s.searchIndex({action:'rebuild'})
  assert.equal(result.phase,'error');assert.ok(result.error)
  assert.deepEqual(await s.matches('后续消息'),[f.id])
})

test('搜索上下文限定主日志活动路径，核对命中并过滤工具、非最终回答及附件',async t=>{
  const f=setup(t),{id}=f,task=randomUUID(),dir=f.file.slice(0,-6)
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir,'agent.jsonl'),encode({type:'session',version:3,id:task,cwd:dir,forkTrigger:'task'})+msg('x',null,'任务消息'))
  const reply=(id,parentId,content,stopReason)=>encode({type:'message',id,parentId,message:{role:'assistant',content,stopReason}})
  fs.appendFileSync(f.file,msg('old','a','旧分支')+msg('b','a','前文一')+reply('c','b','前文二')+
    reply('d','c','半截回答','length')+reply('e','d',[{type:'text',text:'调用前'},{type:'toolCall',name:'test'}],'stop')+
    encode({type:'message',id:'f',parentId:'e',message:{role:'toolResult',content:'工具结果'}})+
    reply('g','f',[{type:'thinking',thinking:'隐藏思考'},{type:'image',data:'秘密附件'},{type:'text',text:'匹配ABC'},
      {type:'text',text:'隐藏正文',private:true}],'end_turn')+
    msg('h','g',[{type:'text',text:'后文一'},{type:'image',data:'附件内容'}])+reply('i','h','后文二','stop')+msg('j','i','后文三'))
  const s=await f.open(),user=text=>({role:'user',text}),assistant=text=>({role:'assistant',text})
  const expected=[user('前文一'),assistant('前文二'),assistant('匹配ABC'),user('后文一'),assistant('后文二')]
  assert.deepEqual(await s.searchContext({id,eid:'g',text:'abc'}),expected)
  assert.deepEqual(await s.searchContext({id,text:'标题'}),[...expected.slice(1),user('后文三')])
  for(const [eid,text] of [['old','旧分支'],['x','任务消息'],['d','半截回答'],['e','调用前'],['f','工具结果'],
    ['g','秘密附件'],['g','隐藏思考'],['g','隐藏正文'],['g',''],['g','失效关键词'],['gone','已删除']]) {
    assert.deepEqual(await s.searchContext({id,eid,text}),[])
  }
  assert.deepEqual(await s.searchContext({id:task,eid:'x',text:'任务消息'}),[])
  assert.deepEqual(await s.searchContext({id:randomUUID()}),[])
})
