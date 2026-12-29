'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {randomUUID}=require('node:crypto')
const {NativeIndex}=require('./conversation-index.cjs')
const {checkout}=require('./conversation-primary.cjs')
const {hash,imageRefs,stamp}=require('./conversation-bundle.cjs')
const {repairAudio}=require('./conversation-audio.cjs')

const line=entry=>JSON.stringify(entry)+'\r\n'
const ref=name=>'blob:sha256:'+hash(name)
const audio=name=>({type:'audio',data:ref(name),mimeType:'audio/wav'})
const image=name=>({type:'image',data:ref(name),mimeType:'image/png'})
const msg=(id,parentId,content)=>line({type:'message',id,parentId,message:{role:'user',content,timestamp:123456}})
const tool=(id,parentId,content,details,toolName='forge_video_read')=>line({type:'message',id,parentId,
  message:{role:'toolResult',toolName,toolCallId:'call-'+id,content,details}})

async function fixture(t,body,{child,other}={}) {
  const dataDir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'forge-audio-'))
  const sessionDir=path.join(dataDir,'runtime','sessions'),blobDir=path.join(dataDir,'runtime','blobs')
  const options={dataDir,sessionDir,file:path.join(dataDir,'index.sqlite'),primary:true}
  const db=new NativeIndex(options.file),id=randomUUID(),task=randomUUID(),second=randomUUID(),sql=db._sql
  t.after(()=>{db.close();fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:5})})
  const main=path.join(sessionDir,'bucket',id+'.jsonl'),side=main.slice(0,-6),taskFile=path.join(side,'Reader.jsonl')
  const note=path.join(side,'note.txt'),blob=name=>path.join(blobDir,hash(name))
  fs.mkdirSync(side,{recursive:true});fs.mkdirSync(blobDir)
  fs.writeFileSync(note,'附属文件')
  for(const name of ['wav','img','child','inactive','shared','other','kept','wrapped','detail'])fs.writeFileSync(blob(name),name)
  const header=(sid,forkTrigger)=>line({type:'session',version:3,id:sid,cwd:dataDir,forkTrigger})
  const original=line({type:'title',title:'保留标题'})+header(id)+msg('a',null,'开始')+body
  fs.writeFileSync(main,original)
  if(child)fs.writeFileSync(taskFile,header(task,'task')+child)
  if(other)fs.writeFileSync(path.join(path.dirname(main),second+'.jsonl'),header(second)+other)
  const sync=async()=>(await db.sync(options,true)).errors
  assert.deepEqual(await sync(),[])
  const repair=(...names)=>repairAudio(db,options,{id,digests:names.map(hash)})
  const source=()=>sql.get`SELECT * FROM sources WHERE id=${id}`
  const mainRow=()=>sql.get`SELECT f.*,s.stamp,s.refs FROM files f JOIN file_state s ON s.file=f.id WHERE f.chat=${id} AND f.sid=${id}`
  const owns=(name,chat=id)=>!!sql.get`SELECT 1 FROM files WHERE chat=${chat} AND name=${'blobs/'+hash(name)}`
  return {db,sql,id,task,second,main,taskFile,note,original,options,blob,sync,repair,source,mainRow,owns}
}

test('已检出主日志只移除指定音频，保留原事件、图片、细节和字节偏移，支持检出后追加',async t=>{
  const details={videoId:'原视频',action:'read',frameCount:1,hasAudio:true,start:12.5}
  const text={type:'text',text:'原音轨 0–2 秒'}
  const first=tool('x','a',[text,audio('wav'),image('img'),audio('wav'),audio('other')],details)
    .replace('12.5','9007199254740993')
  const next=msg('b','x','保留中文消息')
  const tail=tool('y','b',[audio('wav')])+msg('c','y','结尾')
  const {db,sql,id,main,note,original,options,blob,sync,repair,source,mainRow,owns}=await fixture(t,first+next+tail)
  const before=db.get(id),file=mainRow().id
  const identities=()=>sql.all`SELECT row,eid,parent,role,active,timestamp FROM events WHERE file=${file} ORDER BY row`
  const events=identities()
  assert.deepEqual(repair('wav','wav'),{changed:3})
  assert.equal(fs.existsSync(main),false)
  assert.equal(fs.readFileSync(note,'utf8'),'附属文件')
  assert.equal(fs.readFileSync(blob('wav'),'utf8'),'wav')
  assert.equal(mainRow().id,file)
  assert.deepEqual(identities(),events)
  const result=db.rawEvent(id,'x').toString(),{content}=JSON.parse(result).message
  assert.match(result,/"start":9007199254740993/)
  assert.equal(content[1].type,'text');assert.match(content[1].text,/音频/)
  assert.deepEqual(content,[text,content[1],image('img'),content[1],audio('other')])
  assert.equal(JSON.parse(db.rawEvent(id,'y')).message.content[0].type,'text')
  const expected=original.replace(first,result+'\r\n').replace(tool('y','b',[audio('wav')]),db.rawEvent(id,'y')+'\r\n')
  const bytes=Buffer.from(expected),record=JSON.parse(source().row_json),current=mainRow()
  assert.equal(current.digest,hash(bytes));assert.equal(current.size,bytes.length)
  assert.equal(current.stamp,source().stamp);assert.equal(JSON.parse(current.stamp)[0],bytes.length)
  assert.equal(record.size,bytes.length);assert.equal(record.row.size,bytes.length);assert.equal(record.clock.size,bytes.length)
  assert.deepEqual(JSON.parse(current.refs),imageRefs(bytes))
  assert.equal(owns('wav'),false);assert.equal(owns('img'),true);assert.equal(owns('other'),true)
  assert.equal(sql.get`SELECT 1 FROM blocks WHERE hash=${hash('wav')}`,undefined)
  assert.equal(db.get(id).raw_bytes,before.raw_bytes-Buffer.byteLength(original)+bytes.length-3)
  assert.notEqual(db.get(id).revision,before.revision);assert.equal(db.get(id).updated,before.updated)
  for(const event of sql.all`SELECT * FROM events WHERE file=${file}`) {
    const raw=bytes.subarray(event.start,event.start+event.len)
    assert.equal(hash(raw),event.digest);assert.equal(JSON.parse(raw).id,event.eid)
  }
  assert.deepEqual(db.matches('保留中文'),[id])
  const repaired=db.get(id)
  assert.deepEqual(repair('wav'),{changed:0});assert.deepEqual(db.get(id),repaired)
  assert.equal(await checkout(db,options,id),main)
  assert.deepEqual(fs.readFileSync(main),bytes)
  assert.deepEqual(repair('wav'),{changed:0});assert.deepEqual(fs.readFileSync(main),bytes)
  fs.unlinkSync(blob('wav'))
  fs.appendFileSync(main,msg('d','c','续接成功'))
  assert.deepEqual(await sync(),[])
  assert.deepEqual(db.page(id).map(e=>e.eid),['a','b','c','d'])
  assert.equal(db.rawEvent(id,'b').toString(),next.trimEnd())
  fs.writeFileSync(main,expected.replace('保留中文','改写中文')+msg('d','c','续接成功'))
  assert.match((await sync())[0],/历史事件被替换/)
  assert.equal(db.rawEvent(id,'b').toString(),next.trimEnd())
  db.verify()
})

test('冷库跨块修复保留非活动分支、子代理、其他工具、其他会话及共享数据块',async t=>{
  const inactive=tool('old','a',[audio('inactive')]),child=tool('task',null,[audio('child')])
  const other=tool('second',null,[audio('shared')])
  const keep=tool('read','a',[audio('kept')],{},'read')
  const wrapped={type:'audio',data:'data:audio/wav;base64,'+ref('wrapped')}
  const target=tool('x','read',[...['shared','inactive','child','kept','wrapped','detail','img'].map(audio),wrapped,image('img')],{data:ref('detail')})
  const end=msg('b','x','长尾'.repeat(50000)).trimEnd()
  const {db,sql,id,task,second,main,taskFile,options,blob,sync,repair,owns}=await fixture(t,inactive+keep+target+end,{child,other})
  const untouched=db.get(second),side=fs.readFileSync(taskFile)
  fs.unlinkSync(main)
  assert.deepEqual(repair('shared','inactive','child','kept','wrapped','detail','img'),{changed:7})
  assert.equal(fs.existsSync(main),false);assert.deepEqual(fs.readFileSync(taskFile),side)
  assert.equal(db.rawEvent(id,'old').toString(),inactive.trimEnd())
  assert.equal(db.rawEvent(id,'read').toString(),keep.trimEnd())
  assert.equal(db.rawEvent(id,'task',task).toString(),child.trimEnd())
  assert.equal(db.rawEvent(second,'second').toString(),other.trimEnd())
  assert.equal(db.rawEvent(id,'b').toString(),end)
  assert.deepEqual(JSON.parse(db.rawEvent(id,'x')).message.content.slice(-2),[wrapped,image('img')])
  for(const name of ['inactive','child','kept','wrapped','detail','img'])assert.equal(owns(name),true,name)
  assert.equal(owns('shared'),false);assert.equal(owns('shared',second),true)
  assert.deepEqual(db.get(second),untouched)
  assert.ok(sql.get`SELECT 1 FROM blocks WHERE hash=${hash('shared')}`)
  fs.unlinkSync(blob('shared'))
  await checkout(db,options,id)
  assert.equal(fs.existsSync(blob('shared')),false)
  fs.appendFileSync(main,'\r\n'+msg('switch','old','切回旧分支'))
  fs.writeFileSync(blob('shared'),'shared')
  assert.deepEqual(await sync(),[])
  assert.equal(db.rawEvent(id,'old').toString(),inactive.trimEnd())
  assert.deepEqual(db.page(id).map(e=>e.eid),['a','switch'])
  db.verify()
})

test('仅出现于用户内容、非目标工具、内联音频或非活动分支的摘要不触发修复',async t=>{
  const body=tool('old','a',[audio('wav')])+msg('b','a',[audio('wav')])+
    tool('read','b',[audio('wav')],{},'read')+
    tool('x','read',[image('wav'),{...audio('wav'),mimeType:'audio/mpeg'},{type:'audio',data:'data:audio/wav;base64,'+ref('wav')},audio('other')])
  const {db,id,main,original,repair,source,owns}=await fixture(t,body)
  const before=db.get(id),saved=source()
  assert.deepEqual(repair('wav'),{changed:0})
  assert.deepEqual(db.get(id),before);assert.deepEqual(source(),saved)
  assert.equal(fs.readFileSync(main,'utf8'),original);assert.ok(owns('wav'))
})

test('校验白名单和已归档工作副本，拒绝相同大小和时间戳下的不同内容',async t=>{
  const {db,sql,id,main,options,original,repair,mainRow}=await fixture(t,tool('x','a',[audio('wav')]))
  const before=db.get(id),file=mainRow().id
  assert.deepEqual(repair(),{changed:0})
  assert.throws(()=>repairAudio(db,options,{id,digests:[hash('wav'),'*']}),/摘要/)
  const modified=original.replace('开始','不同')
  fs.writeFileSync(main,modified)
  const current=stamp(fs.lstatSync(main))
  sql.run`UPDATE sources SET stamp=${current} WHERE id=${id}`
  sql.run`UPDATE file_state SET stamp=${current} WHERE file=${file}`
  assert.throws(()=>repair('wav'),/工作副本与归档不一致/)
  assert.equal(fs.readFileSync(main,'utf8'),modified)
  assert.deepEqual(db.get(id),before);assert.equal(mainRow().digest,hash(original))
  sql.run`UPDATE files SET digest=${hash(modified)} WHERE id=${file}`
  assert.throws(()=>repair('wav'),/归档校验失败/)
  assert.equal(fs.readFileSync(main,'utf8'),modified)
})

for(const cold of [false,true])test(`修复期间${cold?'出现新工作副本':'追加工作日志'}时保留现场并回滚`,async t=>{
  const {db,id,main,original,repair,mainRow,owns}=await fixture(t,tool('x','a',[audio('wav')]))
  const before=db.get(id),addition=msg('new','x','并发写入'),save=db._saveFile.bind(db)
  if(cold)fs.unlinkSync(main)
  t.mock.method(db,'_saveFile',(...args)=>{
    save(...args)
    fs.appendFileSync(main,addition)
  })
  assert.throws(()=>repair('wav'),/工作副本/)
  assert.equal(fs.readFileSync(main,'utf8'),(cold?'':original)+addition)
  assert.deepEqual(db.get(id),before);assert.equal(mainRow().digest,hash(original));assert.equal(owns('wav'),true)
  db.verify()
})

test('撤下主文件后事务提交失败，可以从原库完整检出',async t=>{
  const {db,id,main,options,original,repair,source,owns}=await fixture(t,tool('x','a',[audio('wav')]))
  const before=source()
  db._db.exec(`CREATE TABLE fault(id TEXT REFERENCES chats(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER reject_revision AFTER UPDATE OF revision ON chats BEGIN INSERT INTO fault VALUES('missing'); END;`)
  assert.throws(()=>repair('wav'),/FOREIGN KEY/)
  assert.equal(fs.existsSync(main),false);assert.deepEqual(source(),before);assert.ok(owns('wav'))
  assert.equal(await checkout(db,options,id),main)
  assert.equal(fs.readFileSync(main,'utf8'),original)
  db.verify()
})
