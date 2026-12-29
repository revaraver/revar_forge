'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {randomUUID,randomBytes}=require('node:crypto')
const {DatabaseSync}=require('node:sqlite')
const {hash,uuid}=require('./conversation-bundle.cjs')
const {inspectJournal}=require('./conversation-journal.cjs')
const {sessionBucket}=require('./continue-history.cjs')
const start=require('./conversation-sync.cjs')
const title='标题 · 分支'
const encode=(...entries)=>entries.map(entry=>JSON.stringify(entry)+'\n').join('')
const side=(file,name)=>path.join(file.slice(0,-6),name)
const time=n=>Date.UTC(2026,0,1,0,0,n)
const iso=n=>new Date(time(n)).toISOString()
const text=value=>({type:'text',text:value})
const event=(parent,n,fields)=>({id:randomUUID(),parentId:parent?.id??null,timestamp:iso(n),...fields})
const message=(parent,n,role,content,extra)=>event(parent,n,{type:'message',message:{role,content,timestamp:time(n),...extra}})
const user=(parent,n,content)=>message(parent,n,'user',content,{attribution:'user'})
const reply=(parent,n,content,stopReason='stop')=>message(parent,n,'assistant',typeof content==='string'?[text(content)]:content,{
  stopReason,api:'openai-responses',provider:'openai',model:'gpt-5',
  usage:{input:10,output:2,cacheRead:0,cacheWrite:0,totalTokens:12,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}
})
function target({message:{role,timestamp,content}}) {
  return {role,timestamp,text:typeof content==='string'?content:content.filter(b=>b.type==='text').map(b=>b.text).join('\n')}
}

async function fixture(t,{duplicates=false}={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forge-fork-')),dataDir=path.join(root,'data')
  const agent=path.join(root,'agent'),legacyDir=path.join(agent,'sessions'),sessionDir=path.join(dataDir,'runtime','sessions')
  let storage
  t.after(async()=>{await storage?.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:5})})
  t.mock.property(process,'env',{...process.env,FORGE_CONFIG_ROOT:root,FORGE_PRIVATE_ROOT:root,FORGE_DATA:dataDir,
    FORGE_SQL_PRIMARY:'1',PI_CODING_AGENT_DIR:agent})
  const sid=randomUUID(),taskId=randomUUID(),bucket=await sessionBucket(root)
  const file=path.join(legacyDir,bucket,iso(0).replace(/[.:]/g,'-')+'_'+sid+'.jsonl')
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
  const digest=hash(image),clip=Buffer.from([0,255,1,3])
  fs.mkdirSync(dataDir);fs.mkdirSync(path.join(agent,'blobs'),{recursive:true})
  fs.mkdirSync(side(file,'local'),{recursive:true})
  fs.writeFileSync(path.join(agent,'blobs',digest),image)
  fs.writeFileSync(side(file,'local/clip.bin'),clip)
  const header={type:'session',version:3,cwd:root,id:sid,timestamp:iso(0),title:'初始标题'}
  const first=user(null,1,[text('检查图片和 local://clip.bin'),{type:'image',mimeType:'image/png',data:'blob:sha256:'+digest}])
  const inactive=reply(first,2,'不在当前分支的回答')
  const callId=randomUUID(),tool=reply(first,3,[text('正在检查'),{type:'toolCall',id:callId,name:'task',
    arguments:{tasks:[{name:'Scout',agent:'scout',task:'检查图片'}]}}],'toolUse')
  const result=message(tool,4,'toolResult',[text('已完成')],{toolCallId:callId,toolName:'task',isError:false,
    details:{progress:[{id:'Scout',agent:'scout',status:'done'}]}})
  const answer=reply(result,5,'第一轮已完成')
  const rename=event(answer,6,{type:'title_change',title:'旧标题'})
  const compact=event(rename,7,{type:'compaction',summary:'已检查图片和附件',firstKeptEntryId:first.id,tokensBefore:9000,tokensAfter:1200})
  const second=user(compact,8,'继续检查\n保留换行')
  const selected=reply(second,9,[text('检查完毕'),text('附件完整')])
  const last=user(selected,10,'后续问题'),aborted=reply(last,11,'中断的回答','aborted')
  const entries=[first,inactive,tool,result,answer,rename,compact,second,selected,last,aborted]
  if(duplicates) {
    const repeated=user(aborted,12,'重复提问')
    entries.push(repeated,user(repeated,12,'重复提问'))
  }
  const original=encode({type:'title',v:1,title:'标题',source:'user',updatedAt:iso(6),pad:'   '},header,...entries)
  const task=encode({type:'session',version:3,cwd:root,id:taskId,timestamp:iso(3),forkTrigger:'task',parentSession:file},user(null,3,'子代理检查图片'))
  fs.writeFileSync(file,original);fs.writeFileSync(side(file,'Scout.jsonl'),task)

  async function open() {
    storage=start({dataDir,legacyDir,sessionDir})
    await storage.ready
    assert.equal(storage.status().mode,'sqlite',storage.status().error)
    assert.equal(storage.status().error,'')
    const broadcast=()=>{},history=require('./history.cjs')({storage})
    const scopes=require('./scopes.cjs')({dataDir,storage,broadcast})
    const call=method=>{assert.equal(method,'projectRows');return history.projectRows()}
    const api=require('./omp.cjs')({dataDir,storage,broadcast,modes:new Map(),call})
    const fork=target=>api.forkConversation({id:sid,sid,target,title})
    return {storage,history,scopes,api,fork}
  }
  async function reopen() {await storage.close();storage=null;return open()}
  const initial=await open()
  const {projectId}=initial.scopes.projectEdit({action:'create',name:'独立项目',parentId:null})
  initial.scopes.projectEdit({action:'assign',id:sid,projectId})
  await storage.checkpoint(true)
  const source=storage.catalog()[0].row
  assert.equal(source.id,sid);assert(!fs.existsSync(source.file))
  fs.renameSync(agent,agent+'-offline')
  return {...initial,reopen,projectId,source,sid,original,task,clip,image,digest,first,inactive,tool,compact,second,selected,aborted,
    sessionDir,dbFile:path.join(dataDir,'conversations.sqlite')}
}

test('离线 Fork 首条和后续用户均排除本条，助手包含本条，重开后独立恢复项目、压缩、工具和附属文件',async t=>{
  const f=await fixture(t),original=await f.history.transcript(f.source)
  const query={entryId:f.compact.id}
  const snapshot={...query,firstKeptEntryId:f.first.id,capturedAt:time(8),provider:'openai',model:'gpt-5',api:'openai-responses',
    payload:{instructions:'检查附件',input:[{role:'user',content:f.second.message.content}],tools:[{name:'task'}]}}
  assert.equal(await f.storage.saveContext(f.sid,snapshot),true)
  const empty=await f.fork(target(f.first)),later=await f.fork(target(f.second)),answer=await f.fork(target(f.selected))
  const branches=[empty,later,answer]
  assert.deepEqual(branches.map(row=>[row.lastPrompt,row.messageAt]),[[0,0],[time(1),time(5)],[time(8),time(9)]])
  assert.equal(new Set([f.sid,...branches.map(row=>uuid(row.id))]).size,4)
  assert.deepEqual(await f.api.workers(),[])
  for(const row of branches) {
    assert.equal(row.title,title);assert.equal(row.cwd,f.source.cwd);assert.equal(row.parent,f.sid)
    assert.equal(f.scopes.scopeGet({id:row.id}).projectId,f.projectId)
  }
  const {history,storage,scopes}=await f.reopen()
  const rows=await history.projectRows()
  assert.equal(rows.length,4)
  for(const row of branches) {
    const saved=rows.find(r=>r.id===row.id)
    assert.equal(saved.title,title);assert.equal(saved.file,row.file);assert(!fs.existsSync(saved.file))
    assert.deepEqual([saved.lastPrompt,saved.messageAt],[row.lastPrompt,row.messageAt])
    assert.equal(scopes.scopeGet({id:row.id}).projectId,f.projectId)
  }
  assert.deepEqual(await history.transcript(empty),[])
  assert.equal(await storage.readContext(empty.id,query),null)
  assert.deepEqual(await storage.readContext(answer.id,query),snapshot)
  assert.deepEqual(await storage.readContext(f.sid,query),snapshot)
  const before=original.findIndex(m=>m.timestamp===f.second.message.timestamp)
  assert.deepEqual(await history.transcript(later),original.slice(0,before))
  const messages=await history.transcript(answer)
  assert.deepEqual(messages,original.slice(0,before+2))
  assert.deepEqual(messages.map(m=>m.role),['user','assistant','toolResult','assistant','compactionSummary','user','assistant'])
  assert.equal(messages[0].content[1].data,f.image.toString('base64'))
  assert.equal(messages[4].firstKeptEntryId,f.first.id);assert.equal(messages[4].summary,f.compact.summary)
  assert.deepEqual(messages.at(-1),f.selected.message)
  const work=await storage.checkout(answer.id),journal=inspectJournal(fs.readFileSync(work))
  assert.equal(journal.id,answer.id);assert.equal(journal.title,title);assert.equal(journal.parentId,f.sid)
  assert(journal.events.every(e=>e.active));assert.equal(journal.events.at(-1).id,f.selected.id)
  assert.equal(fs.readFileSync(side(work,'Scout.jsonl'),'utf8'),f.task)
  assert.deepEqual(fs.readFileSync(side(work,'local/clip.bin')),f.clip)
  assert.deepEqual(fs.readFileSync(path.join(f.sessionDir,'../blobs',f.digest)),f.image)
  fs.appendFileSync(work,encode(user(f.selected,20,'分支独有的新问题')))
  fs.writeFileSync(side(work,'local/clip.bin'),'分支独有的附件')
  await storage.sweepIdle();assert.equal(storage.status().error,'')
  assert.equal((await history.transcript(answer)).at(-1).content,'分支独有的新问题')
  assert.deepEqual(await history.transcript(f.source),original)
  const source=await storage.checkout(f.sid)
  assert.equal(fs.readFileSync(source,'utf8'),f.original)
  assert.deepEqual(fs.readFileSync(side(source,'local/clip.bin')),f.clip)
  assert.equal(fs.readFileSync(side(source,'Scout.jsonl'),'utf8'),f.task)
  assert.equal(scopes.scopeGet({id:f.sid}).projectId,f.projectId)
})

test('工作副本尚未 checkpoint 时从新回复分叉，源仍被固定且可继续追加',async t=>{
  const f=await fixture(t),s=f.storage
  s.pin(f.sid)
  const file=await s.checkout(f.sid),prompt=user(f.aborted,12,'仅在工作副本中的问题')
  const point=reply(prompt,13,'仅在工作副本中的回复'),pending=user(point,14,'源继续运行')
  const append=encode(prompt,point,pending),clip=side(file,'local/clip.bin')
  fs.writeFileSync(clip,'工作副本中的附件')
  fs.appendFileSync(file,append)
  assert.equal(s.catalog()[0].row.size,Buffer.byteLength(f.original))
  const row=await f.fork(target(point))
  assert.equal(fs.readFileSync(file,'utf8'),f.original+append)
  await s.sweepIdle();assert(fs.existsSync(file))
  const finish=reply(pending,15,'分叉后才完成')
  fs.appendFileSync(file,encode(finish));fs.writeFileSync(clip,'分叉后更新源附件');s.unpin(f.sid)
  const {history,storage}=await f.reopen()
  const source=await history.transcript(f.source)
  assert.deepEqual(source.at(-1),finish.message)
  assert.deepEqual(source.at(-3),point.message)
  assert.deepEqual(await history.transcript(row),source.slice(0,-2))
  assert.equal(fs.readFileSync(side(await storage.checkout(row.id),'local/clip.bin'),'utf8'),'工作副本中的附件')
  assert.equal(fs.readFileSync(await storage.checkout(f.sid),'utf8'),f.original+append+encode(finish))
  assert.equal(fs.readFileSync(clip,'utf8'),'分叉后更新源附件')
})

test('大日志复用跨块路径两侧及未归档增量，追加、再分叉和双向删除后可独立读取',async t=>{
  const f=await fixture(t),s=f.storage,db=new DatabaseSync(f.dbFile)
  const {openSqlHistoryFile}=require('./sql-history-reader.cjs')
  const {ConversationStore}=require('./conversation-store.cjs')
  const size=()=>db.prepare('SELECT sum(bytes) raw,sum(length(data)) packed FROM blocks').get()
  const fork=(row,point)=>s.createFork({id:randomUUID(),sid:row.id,file:row.file,cwd:row.cwd,projectId:f.projectId,title,target:target(point)})
  const payload=()=>randomBytes(480*1024).toString('base64')
  try {
    const file=await s.checkout(f.sid)
    const large=message(f.aborted,20,'toolResult',payload(),{path:side(file,'local/clip.bin'),details:payload()})
    const point=reply(large,22,'归档位置')
    fs.appendFileSync(file,encode(large,reply(large,21,'被过滤的旁支'),point))
    await s.sweepIdle()
    assert(!fs.existsSync(file))
    const before=size(),child=await fork(f.source,point),after=size()
    t.diagnostic(`分支主日志 ${child.size} B，新增块原文 ${after.raw-before.raw} B，新增块压缩后 ${after.packed-before.packed} B`)
    assert(after.raw-before.raw<2048)
    const expected=Buffer.from(encode({...large,message:{...large.message,path:side(child.file,'local/clip.bin')}}).trimEnd())
    const handle=await openSqlHistoryFile(child.file)
    try {
      const ranges=db.prepare('SELECT pos FROM parts JOIN files ON files.id=parts.file WHERE sid=? ORDER BY pos DESC').all(child.id)
      const buffer=Buffer.alloc(79),offset=db.prepare('SELECT start FROM events e JOIN files f ON e.file=f.id WHERE f.sid=? AND eid=?').get(child.id,large.id).start
      for(const {pos} of ranges)if(pos>=offset+17&&pos+62<=offset+expected.length) {
        assert.equal((await handle.read(buffer,0,79,pos-17)).bytesRead,79)
        assert.deepEqual(buffer,expected.subarray(pos-offset-17,pos-offset+62))
      }
      const chunks=[]
      for await(const chunk of handle.createReadStream())chunks.push(chunk)
      assert.deepEqual(Buffer.concat(chunks).subarray(offset,offset+expected.length),expected)
    } finally {handle.close()}
    const work=await s.checkout(child.id)
    const next=user(point,23,'分叉后独有的问题'),live=message(next,24,'toolResult',payload()+payload()),end=reply(live,25,'新位置')
    fs.appendFileSync(work,encode(next,live,end))
    const nested=await fork(child,end),pending=size()
    await s.sweepIdle()
    const checked=size()
    t.diagnostic(`未归档尾部 ${Buffer.byteLength(encode(next,live,end))} B，父会话 checkpoint 额外块 ${checked.raw-pending.raw} B`)
    assert(checked.raw-pending.raw<256*1024)
    await s.removeArchived(f.source)
    await s.removeArchived(nested)
    const keep=await fork(child,end)
    await s.removeArchived(child)
    const {storage}=await f.reopen()
    const restored=await storage.checkout(keep.id)
    assert.equal(fs.readFileSync(side(restored,'Scout.jsonl'),'utf8'),f.task)
    assert(fs.readFileSync(restored,'utf8').endsWith(encode(next,live,end)))
    const store=new ConversationStore(f.dbFile)
    try {
      assert.equal(store.verify().chats,1)
      assert.equal(JSON.parse(store.rawEvent(keep.id,large.id)).message.path,side(keep.file,'local/clip.bin'))
      assert.equal(store.search('子代理检查图片',{includeTasks:true}).length,1)
    } finally {store.close()}
  } finally {db.close()}
})

test('实时光标优先于磁盘尾行，原生分支重定位私有附件并保留外部路径',async t=>{
  const {source,storage,sid,first,sessionDir}=await fixture(t)
  const file=await storage.checkout(sid)
  const outside=path.join(source.cwd,'original.png'),local=side(file,'local/clip.bin')
  const attachment=message(first,14,'fileMention',[],{files:[{path:outside,video:{sourcePath:local}}]})
  const point=reply(attachment,15,'独立回答')
  fs.appendFileSync(file,encode(attachment,point,user(first,16,'被放弃的其他分支')))
  const id=randomUUID(),params={id,sid,file,cwd:source.cwd,leafId:point.id,title,target:target(point)}
  const {nativeFork}=require('./fork-conversation.cjs')
  await assert.rejects(nativeFork(sessionDir,{...params,leafId:null}),/当前分支/)
  const branch=await nativeFork(sessionDir,params)
  const rows=fs.readFileSync(branch.file,'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.slice(1).map(e=>e.id),[first.id,attachment.id,point.id])
  assert.deepEqual(rows[2].message.files,[{path:outside,video:{sourcePath:side(branch.file,'local/clip.bin')}}])
  fs.writeFileSync(side(branch.file,'local/clip.bin'),'独立改动')
  assert.notEqual(fs.readFileSync(local,'utf8'),'独立改动')
})

async function assertNoOrphans(f) {
  const {storage,history,scopes}=await f.reopen()
  assert.deepEqual((await history.projectRows()).map(row=>row.id),[f.sid])
  assert.deepEqual(scopes.projectTree().members,{['sid:'+f.sid]:f.projectId})
  const status=storage.status()
  assert.equal(status.chats,1);assert.equal(status.files,4);assert.equal(status.journals,2)
  assert.deepEqual(fs.readdirSync(f.sessionDir,{recursive:true,withFileTypes:true}).filter(entry=>!entry.isDirectory()),[])
  assert.equal(fs.readFileSync(await storage.checkout(f.sid),'utf8'),f.original)
}

test('非活跃旁支、工具中间回复、中断回复、伪造原文和活动路径上的重复匹配均拒绝且不遗留分支',async t=>{
  const f=await fixture(t,{duplicates:true})
  for(const point of [target(f.inactive),target(f.tool),target(f.aborted),{...target(f.selected),text:'伪造'},
    {role:'user',timestamp:time(12),text:'重复提问'}]) {
    await assert.rejects(f.fork(point),point.text)
  }
  await assertNoOrphans(f)
})

test('通过正式分叉接口继承备忘，子分支修改不改变源备忘',async t=>{
  const f=await fixture(t)
  const memo=require('./memo.cjs')({dataDir:path.dirname(f.dbFile)})
  const saved=await memo.memoSave({id:f.sid,item:{type:'todo',title:'核对版本'}})
  const branch=await f.fork(target(f.selected))
  const inherited=await memo.memoRead({id:branch.id})
  assert.equal(inherited.memo.conversationId,branch.id)
  assert.deepEqual(inherited.memo.items,saved.memo.items)
  await memo.memoSave({id:branch.id,item:{id:inherited.memo.items[0].id,done:true}})
  assert.equal((await memo.memoRead({id:f.sid})).memo.items[0].done,false)
  assert.equal((await memo.memoRead({id:branch.id})).memo.items[0].done,true)
})

test('分支附件入库失败回滚项目、备忘与日志，重开后只保留原会话',async t=>{
  const f=await fixture(t),db=new DatabaseSync(f.dbFile)
  const dataDir=path.dirname(f.dbFile),root=path.join(dataDir,'conversation-memo')
  const memo=require('./memo.cjs')({dataDir})
  const original=await memo.memoSave({id:f.sid,item:{content:'原始记录'}})
  const before=fs.readdirSync(root)
  try {
    db.exec(`CREATE TRIGGER fail_attachment AFTER INSERT ON files WHEN NEW.name LIKE '%/local/clip.bin'
      BEGIN SELECT RAISE(ABORT,'分支附件写入失败'); END`)
    await assert.rejects(f.fork(target(f.selected)),/分支附件写入失败/)
    assert.deepEqual(fs.readdirSync(root),before)
    assert.deepEqual(await memo.memoRead({id:f.sid}),original)
    db.exec('DROP TRIGGER fail_attachment')
  } finally {db.close()}
  await assertNoOrphans(f)
})
