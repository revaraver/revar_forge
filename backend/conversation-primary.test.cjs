'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {randomUUID,randomBytes}=require('node:crypto')
const {hash}=require('./conversation-bundle.cjs')
const {DatabaseSync}=require('node:sqlite')
const start=require('./conversation-sync.cjs')
const primary=require('./conversation-primary.cjs')
const encode=row=>JSON.stringify(row)+'\n'
const message=(id,parentId,content)=>encode({type:'message',id,parentId,message:{role:'user',content}})
async function fixture(t,extra='') {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forge-primary-'))
  const dataDir=path.join(root,'data'),legacyDir=path.join(root,'agent','sessions'),sessionDir=path.join(dataDir,'runtime','sessions')
  const opts={dataDir,legacyDir,sessionDir}
  const id=randomUUID(),task=randomUUID(),file=path.join(legacyDir,'bucket',id+'.jsonl')
  const image=randomBytes(390000),digest=hash(image),stem=file.slice(0,-6),blob=path.join(root,'agent','blobs',digest)
  for(const dir of [dataDir,stem,path.dirname(blob)])fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(blob,image)
  fs.writeFileSync(file,encode({type:'session',version:3,cwd:root,id})+message('m',null,[{type:'text',text:'数据库原始消息'},{type:'image',data:'blob:sha256:'+digest}])+extra)
  fs.writeFileSync(path.join(stem,'agent.jsonl'),encode({type:'session',version:3,cwd:root,id:task,forkTrigger:'task'})+message('m',null,'子代理'))
  fs.mkdirSync(path.join(stem,'local'));fs.writeFileSync(path.join(stem,'local','clip.bin'),image)
  const frozen=hash(fs.readFileSync(file))
  // History workers inherit native environment variables, not a replacement process.env object.
  const env={FORGE_PRIVATE_ROOT:root,FORGE_DATA:dataDir,FORGE_SQL_PRIMARY:'1',PI_CODING_AGENT_DIR:path.join(root,'agent')}
  for(const [key,value] of Object.entries(env)) {
    const old=process.env[key]
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old})
    process.env[key]=value
  }
  let db
  async function open(){db=start(opts);await db.ready;return db}
  async function close(){await db.close();db=null}
  t.after(async()=>{await db?.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:5})})
  const mirror=start({dataDir,sessionDir:legacyDir});await mirror.ready;assert.equal(mirror.status().journals,2);await mirror.close()
  async function direct(){
    const options={...opts,primary:true,file:path.join(dataDir,'conversations.sqlite')}
    db=await primary.openPrimary(options)
    return {db,options}
  }
  return {root,opts,id,file,frozen,digest,image,open,close,direct}
}
test('旧归档、活动副本与回收重启统一按当前分支的真实消息计时',async t=>{
  const entry=(id,parentId,role,timestamp,content,extra)=>encode({type:'message',id,parentId,
    timestamp:'2030-01-01T00:00:00Z',message:{role,timestamp,content,...extra}})
  const f=await fixture(t,entry('q','m','user',100,'提问')+entry('a','q','assistant',200,'答复',{stopReason:'stop'})+
    entry('tool','a','assistant',300,[{type:'text',text:'查询中'},{type:'toolCall'}],{stopReason:'stop'})+
    entry('output','tool','toolResult',400,'长结果'.repeat(24000))+
    entry('comment','output','assistant',500,[{type:'text',text:'进度',textSignature:'{"phase":"commentary"}'}])+
    entry('notice','comment','user',600,'<system-notice>后台通知</system-notice>')+
    entry('aborted','notice','assistant',700,'未完成',{stopReason:'aborted'})+
    entry('other','aborted','user',800,'别的分支')+encode({type:'model_usage',id:'usage',parentId:'other',activeLeafId:'aborted'}))
  const initial=await f.open(), work=initial.catalog()[0].row.file
  const times=row=>[row.lastPrompt,row.messageAt]
  assert.deepEqual(times(initial.catalog()[0].row),[100,200])
  await f.close()
  // Simulate the older metadata-only catalog. Only SQLite has the journal.
  const db=new DatabaseSync(path.join(f.opts.dataDir,'conversations.sqlite'))
  try {db.exec(`UPDATE sources SET row_json=json_remove(row_json,'$.clock','$.row.messageAt','$.row.lastPrompt')`)}
  finally {db.close()}
  const storage=await f.open(),api=require('./history.cjs')({storage})
  const current=async()=>times((await api.projectRows())[0])
  assert.deepEqual(await current(),[100,200])
  assert(!fs.existsSync(work))
  await storage.checkout(f.id)
  assert.deepEqual(await current(),[100,200])
  fs.appendFileSync(work,entry('image','aborted','user',900,[{type:'image',data:'photo'}]))
  assert.deepEqual(await current(),[900,900])
  fs.appendFileSync(work,entry('late','image','assistant',850,'稍早开始的答复',{stopReason:'stop'}))
  assert.deepEqual(await current(),[900,900])
  fs.appendFileSync(work,entry('reply','late','assistant',1000,[{type:'thinking',thinking:'推理'},{type:'text',text:'完成'}],{stopReason:'end_turn'}))
  assert.deepEqual(await current(),[900,1000])
  fs.appendFileSync(work,entry('agent','reply','user',1100,'代发',{attribution:'agent'})+
    entry('progress','agent','assistant',1200,'工作中',{phase:'commentary'})+
    encode({type:'title_change',id:'rename',parentId:'progress',title:'改名'}))
  assert.deepEqual(await current(),[900,1000])
  await storage.sweepIdle()
  assert(!fs.existsSync(work),storage.status().error)
  await f.close()
  const reopened=await f.open()
  assert.deepEqual(times(reopened.catalog()[0].row),[900,1000])
})
test('镜像一次切换到主库，离线无原件，恢复子代理、图片及附件，显式回收后可重新签出',async t=>{
  const f=await fixture(t),s=await f.open()
  assert.equal(s.status().mode,'sqlite',s.status().error)
  const work=s.catalog()[0].row.file
  const frozen=JSON.parse(fs.readFileSync(path.join(f.opts.dataDir,'conversation-originals.json')))
  assert.equal(frozen.files.length,4)
  for(const item of frozen.files)assert.equal(hash(fs.readFileSync(path.join(frozen.root,item.path))),item.sha256)
  assert(!fs.existsSync(work));assert.notEqual(work,f.file)
  const api=require('./history.cjs')({storage:s})
  assert.deepEqual(await api.search({text:'原始消息'}),[f.id])
  assert.equal((await api.transcript({file:work}))[0].content[1].data,f.image.toString('base64'))
  s.pin(f.id);assert.equal(await s.checkout(f.id),work)
  assert.equal(hash(fs.readFileSync(work)),f.frozen)
  assert.equal(hash(fs.readFileSync(path.join(work.slice(0,-6),'local/clip.bin'))),f.digest)
  assert.match(fs.readFileSync(path.join(work.slice(0,-6),'agent.jsonl'),'utf8'),/子代理/)
  fs.appendFileSync(work,message('next','m','再追加一次'))
  await s.sweepIdle();assert(fs.existsSync(work))
  s.unpin(f.id);await s.sweepIdle();assert.equal(s.status().error,'');assert(!fs.existsSync(work))
  assert(!fs.existsSync(path.join(f.opts.dataDir,'runtime','blobs',f.digest)))
  assert.equal(hash(fs.readFileSync(f.file)),f.frozen)
  await f.close();fs.renameSync(f.opts.legacyDir,f.opts.legacyDir+'-offline')
  const next=await f.open();assert.deepEqual(await next.matches('再追加一次'),[f.id])
  const file=await next.checkout(f.id);assert.match(fs.readFileSync(file,'utf8'),/再追加一次/)
  await f.close();assert(fs.existsSync(file))
})
test('退出中止租约检查并跳过排队回收，最后写入的主日志、子日志都已进入 SQL',async t=>{
  const f=await fixture(t),s=await f.open(),work=await s.checkout(f.id)
  const task=path.join(work.slice(0,-6),'agent.jsonl'),started=Promise.withResolvers(),release=Promise.withResolvers()
  const leases=t.mock.method(primary,'leases',async(_path,_ids,_legacy,signal)=>{
    started.resolve(signal)
    await release.promise
    return {held:new Set(),unknown:new Set()}
  })
  const first=s.sweepIdle(),queued=s.sweepIdle(),signal=await started.promise
  fs.appendFileSync(work,message('last','m','退出前追加'))
  fs.appendFileSync(task,message('child','m','子代理退出前追加'))
  try {await Promise.all([s.close(),f.close()])} finally {release.resolve()}
  await Promise.all([first,queued])
  assert.equal(signal.aborted,true)
  assert.equal(leases.mock.callCount(),1)
  assert(fs.existsSync(work));assert(fs.existsSync(task))
  assert.deepEqual(fs.readFileSync(path.join(f.opts.dataDir,'runtime','blobs',f.digest)),f.image)
  const {db}=await f.direct()
  assert.equal(db.verify().events,4)
  assert.match(db.rawEvent(f.id,'last').toString(),/退出前追加/)
  assert.equal(db.search('子代理退出前追加',{includeTasks:true}).length,1)
})
test('启动后定时清理保留继承和刚刚释放的副本及共享图片，空闲后仍会回收',async t=>{
  const f=await fixture(t),initial=await f.open(),work=await initial.checkout(f.id)
  const blob=path.join(f.opts.dataDir,'runtime','blobs',f.digest)
  fs.utimesSync(work,1,1)
  await f.close()
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  const s=await f.open()
  t.mock.timers.tick(60000)
  await s.sweepIdle(true)
  assert(fs.existsSync(work));assert(fs.existsSync(blob))
  s.pin(f.id);t.mock.timers.tick(3600000);s.unpin(f.id)
  await s.sweepIdle(true)
  assert(fs.existsSync(work));assert(fs.existsSync(blob))
  t.mock.timers.tick(3600000);await s.sweepIdle(true)
  assert(!fs.existsSync(work));assert(!fs.existsSync(blob))
})
test('退出发现仅子日志损坏时保留 SQL 和工作副本，重启后修复才可继续',async t=>{
  const f=await fixture(t),s=await f.open(),work=await s.checkout(f.id)
  const task=path.join(work.slice(0,-6),'agent.jsonl'),saved=fs.readFileSync(task,'utf8')
  await s.checkpoint(true)
  const broken=saved.replace('子代理','坏数据')
  fs.writeFileSync(task,broken)
  await f.close()
  const {db}=await f.direct()
  assert.equal(db.verify().events,2)
  assert.equal(db.search('子代理',{includeTasks:true}).length,1)
  await f.close()
  const next=await f.open()
  await assert.rejects(next.checkout(f.id),/未同步.*历史事件被替换/)
  assert.equal(fs.readFileSync(task,'utf8'),broken)
  assert.equal(hash(fs.readFileSync(work)),f.frozen)
  fs.writeFileSync(task,saved)
  assert.equal(await next.checkout(f.id),work)
  assert.equal(next.status().pending,0)
})
test('NTFS 大日志签出继承压缩，追加不影响原件，回收后可重新恢复', {skip:process.platform!=='win32'},async t=>{
  const {execFileSync}=require('node:child_process')
  const text='构建完成，结果已记录。\n'.repeat(480)
  const noise=Buffer.alloc(4096)
  let seed=42
  const extra=Array.from({length:256},(_,i)=>{
    for(let j=0;j<noise.length;j+=4)noise.writeUInt32LE(seed=(Math.imul(seed,1664525)+1013904223)>>>0,j)
    return message('n'+i,i?'n'+(i-1):'m',text+noise.toString('base64'))
  }).join('')
  const f=await fixture(t,extra),{db,options}=await f.direct()
  const probe=path.join(f.root,'probe')
  fs.writeFileSync(probe,'')
  try {execFileSync(path.join(process.env.SystemRoot,'System32','compact.exe'),['/C','/Q',probe],{windowsHide:true})}
  catch{return t.skip('此卷无法启用 NTFS 压缩')}
  const work=await primary.checkout(db,options,f.id)
  assert.equal(hash(fs.readFileSync(work)),f.frozen)
  assert.equal(fs.statSync(work).nlink,1)
  const measure=`
    Add-Type -Name Disk -Namespace Test -MemberDefinition '[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, SetLastError=true)] public static extern uint GetCompressedFileSizeW(string file, System.IntPtr high);'
    foreach ($file in @($env:PROBE,$env:WORK)) {
      [int]([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::Compressed)
    }
    [Test.Disk]::GetCompressedFileSizeW($env:WORK,[IntPtr]::Zero)`
  const [supported,compressed,bytes]=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',measure],{
    env:{...process.env,PROBE:probe,WORK:work},windowsHide:true,encoding:'utf8'
  }).trim().split(/\s+/).map(Number)
  if(supported===0)return t.skip('此卷无法启用 NTFS 压缩')
  assert(supported>0)
  assert.equal(compressed,supported)
  const logical=fs.statSync(work).size
  t.diagnostic(`JSONL logical=${logical} allocated=${bytes}`)
  assert(bytes>0&&bytes<logical)
  const delta=message('last','n255','追加消息')
  fs.appendFileSync(work,delta)
  assert.equal(hash(fs.readFileSync(f.file)),f.frozen)
  assert.deepEqual((await db.sync(options,true)).errors,[])
  primary.retire(db,options,f.id,true)
  assert.equal(fs.readFileSync(await primary.checkout(db,options,f.id),'utf8'),fs.readFileSync(f.file,'utf8')+delta)
})
test('回收大日志时可在分块之间中止，重试必须重新验证数据库尾块',async t=>{
  const f=await fixture(t,message('large','m','large').trimEnd()+' '.repeat(9*1024*1024)+'\n')
  const {db,options}=await f.direct()
  const file=await primary.checkout(db,options,f.id)
  const main=db._sql.get`SELECT id FROM files WHERE chat=${f.id} AND sid=${f.id}`.id
  let interrupted=false
  const read=db._range.bind(db)
  const hook=t.mock.method(db,'_range',(id,pos,len)=>{
    if(id===main){assert.equal(pos,0);interrupted=true}
    return read(id,pos,len)
  })
  primary.retire(db,options,f.id,false,()=>interrupted)
  hook.mock.restore()
  assert(interrupted)
  assert.equal(hash(fs.readFileSync(file)),f.frozen)
  const last=db._sql.get`SELECT hash FROM parts WHERE file=${main} ORDER BY pos DESC LIMIT 1`
  db._sql.run`UPDATE blocks SET bytes=bytes+1 WHERE hash=${last.hash}`
  assert.throws(()=>primary.retire(db,options,f.id),/数据块校验失败/)
  assert.equal(hash(fs.readFileSync(file)),f.frozen)
  db._sql.run`UPDATE blocks SET bytes=bytes-1 WHERE hash=${last.hash}`
  primary.retire(db,options,f.id)
  assert(!fs.existsSync(file))
})
test('中断遗留的更长日志可恢复，损坏工作副本不覆盖 SQL，也不清理',async t=>{
  const f=await fixture(t),s=await f.open(),work=await s.checkout(f.id)
  fs.appendFileSync(work,message('more','m','断电前保存'))
  await s.checkpoint(true);assert.deepEqual(await s.matches('断电前保存'),[f.id])
  const saved=fs.readFileSync(work);fs.appendFileSync(work,'{"type":')
  await s.sweepIdle();assert(s.status().error);assert(fs.existsSync(work))
  await assert.rejects(s.checkout(f.id),/未同步/)
  fs.writeFileSync(work,saved);await s.sweepIdle();assert(!fs.existsSync(work))
  await f.close();fs.renameSync(path.join(f.opts.dataDir,'conversations.sqlite'),path.join(f.opts.dataDir,'unavailable.sqlite'))
  const next=await f.open();assert.equal(next.status().mode,'error');await assert.rejects(next.checkout(f.id),/主数据库缺失/)
})
test('进程未执行收尾，重启从工作副本找回追加与分支，孤立旧目录不被重扫',async t=>{
  const f=await fixture(t),{db,options}=await f.direct()
  const work=await primary.checkout(db,options,f.id)
  fs.appendFileSync(work,message('b','m','旧分支')+message('c','m','重启后的活动分支'))
  await f.close()
  fs.appendFileSync(f.file,message('legacy','m','旧目录后来增加的消息'))
  const service=await f.open()
  assert.equal(service.status().events,4,service.status().error)
  await service.sweepIdle();assert(!fs.existsSync(work))
  const transcript=await require('./history.cjs')({storage:service}).transcript({file:work})
  assert.equal(transcript.at(-1).content,'重启后的活动分支')
  assert(!JSON.stringify(transcript).includes('旧分支'))
  const restored=fs.readFileSync(await service.checkout(f.id),'utf8')
  assert.match(restored,/旧分支/);assert.doesNotMatch(restored,/旧目录后来增加/)
})
test('恢复后仅时间戳变化，复用所有分支和附件索引，仍核对引用图片和子代理更改',async t=>{
  const f=await fixture(t,message('b','m','旧的分支')+message('c','m','当前分支'))
  const {db,options}=await f.direct(),work=await primary.checkout(db,options,f.id)
  const task=path.join(work.slice(0,-6),'agent.jsonl'),blob=path.join(options.dataDir,'runtime','blobs',f.digest)
  const save=t.mock.method(db,'_saveFile'),collect=t.mock.method(db,'_collect')
  fs.utimesSync(work,1,1)
  fs.writeFileSync(blob,Buffer.alloc(f.image.length))
  assert.match((await db.sync(options,true)).errors[0],/图片摘要不匹配/)
  fs.writeFileSync(blob,f.image)
  assert.deepEqual((await db.sync(options,true)).errors,[])
  assert.equal(save.mock.callCount(),0)
  assert.equal(collect.mock.callCount(),0)
  assert.equal(await primary.checkout(db,options,f.id),work)
  assert.deepEqual(db.page(f.id).map(e=>e.eid),['m','c'])
  assert.deepEqual(db.page(f.id,{allBranches:true}).map(e=>e.eid),['m','b','c'])
  fs.appendFileSync(task,message('n','m','独立追加'))
  assert.deepEqual((await db.sync(options,true)).errors,[])
  assert.equal(save.mock.callCount(),1)
  assert.equal(db.verify().events,5)
  primary.retire(db,options,f.id,true)
  assert.equal(hash(fs.readFileSync(await primary.checkout(db,options,f.id))),f.frozen)
  assert.match(fs.readFileSync(task,'utf8'),/独立追加/)
  assert.equal(hash(fs.readFileSync(f.file)),f.frozen)
})
test('命名时只允许 OMP 给原助手消息补 errorId 0，保留完整内容、长度与检索',async t=>{
  const assistant={type:'message',id:'a',parentId:'m',message:{role:'assistant',content:'原始回答'}}
  const f=await fixture(t,encode(assistant)),{db,options}=await f.direct()
  const work=await primary.checkout(db,options,f.id),original=fs.readFileSync(work,'utf8')
  const change=patch=>fs.writeFileSync(work,original.replace(encode(assistant),encode({...assistant,message:{...assistant.message,...patch}})))
  for(const patch of [{errorId:1},{errorId:0,content:'改写回答'},{errorId:0,role:'user'},{errorId:0,hidden:true}]){
    change(patch)
    assert.match((await db.sync(options,true)).errors[0],/历史事件被替换/)
    assert.deepEqual(JSON.parse(db.rawEvent(f.id,'a')),assistant)
  }
  change({errorId:0})
  assert.deepEqual((await db.sync(options,true)).errors,[])
  assert.deepEqual(JSON.parse(db.rawEvent(f.id,'a')).message,{...assistant.message,errorId:0})
  assert.equal(db.search('原始回答').length,1)
  assert.equal(db.verify().events,3)
})
const retry={kind:'auto-retry',status:'recovered',attempt:1,recovery:'plain',note:'重试成功',
  recoveredAt:'2026-12-16T16:43:55.128Z',supersededBy:{timestamp:1797439425893,provider:'test',model:'test',responseId:'ok'}}
const failed={type:'message',id:'failed',parentId:'m',message:{role:'assistant',content:'原始错误内容',stopReason:'error',errorId:135168}}
test('子代理重试后同步主会话，真实冲突定位到子日志，修复后可再次恢复',async t=>{
  const f=await fixture(t),s=await f.open(),work=await s.checkout(f.id)
  const file=path.join(work.slice(0,-6),'agent.jsonl'),prefix=fs.readFileSync(file,'utf8')
  fs.appendFileSync(file,encode(failed));await s.checkpoint(true);assert.equal(s.status().error,'')
  fs.appendFileSync(work,message('more','m','未同步的后续消息'))
  const rewrite=patch=>fs.writeFileSync(file,prefix+encode({...failed,message:{...failed.message,retryRecovery:retry,...patch}})+message('next','failed','后续记录'))
  rewrite({content:'修改了内容'})
  await assert.rejects(s.checkout(f.id),/未同步.*历史事件被替换.*agent\.jsonl.*第 2 条/)
  assert.deepEqual(await s.matches('未同步的后续消息'),[])
  rewrite({});assert.equal(await s.checkout(f.id),work);assert.equal(s.status().error,'')
  assert.deepEqual(await s.matches('未同步的后续消息'),[f.id])
  const saved=[work,file].map(p=>hash(fs.readFileSync(p)))
  await s.sweepIdle();assert(!fs.existsSync(work));await f.close()
  const reopened=await f.open();await reopened.checkout(f.id)
  assert.deepEqual([work,file].map(p=>hash(fs.readFileSync(p))),saved)
})
test('只允许新增合法重试标记，兼容同时补 errorId，拒绝替换已有标记或其他内容',async t=>{
  const entry={...failed,message:{...failed.message}};delete entry.message.errorId
  const f=await fixture(t,encode(entry)+message('later','failed','后续内容')),{db,options}=await f.direct()
  const work=await primary.checkout(db,options,f.id),original=fs.readFileSync(work,'utf8')
  const change=async patch=>{
    fs.writeFileSync(work,original.replace(encode(entry),encode({...entry,message:{...entry.message,...patch}})))
    return (await db.sync(options,true)).errors
  }
  for(const invalid of [{status:'other'},{kind:'other'},{attempt:0},{recovery:'other'},{note:4},{extra:true},
    {recoveredAt:'bad'},{supersededBy:null},{supersededBy:{...retry.supersededBy,extra:true}},{status:'superseded'}]){
    assert.match((await change({retryRecovery:{...retry,...invalid}}))[0],/历史事件被替换/)
  }
  for(const patch of [{errorId:1},{hidden:true},{content:'新内容'},{stopReason:'stop'},{role:'user'}]){
    assert.match((await change({retryRecovery:retry,...patch}))[0],/历史事件被替换/)
  }
  const meta={kind:'auto-retry',status:'superseded',attempt:2,recovery:'wait',note:'重试结束'}
  assert.deepEqual(await change({errorId:0,retryRecovery:meta}),[])
  assert.match((await change({errorId:0,retryRecovery:retry}))[0],/历史事件被替换/)
  assert.match((await change({errorId:0}))[0],/历史事件被替换/)
  assert.deepEqual(JSON.parse(db.rawEvent(f.id,'failed')).message.retryRecovery,meta)
  assert.equal(JSON.parse(db.rawEvent(f.id,'later')).message.content,'后续内容')
  assert.equal(db.search('原始错误内容').length,1);db.verify()
})
test('恢复后助手只可补完整全零 usage，保留已有用量、正文和其他字段',async t=>{
  const usage={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}
  const answer={type:'message',id:'a',parentId:'m',message:{role:'assistant',content:'恢复的回答'}}
  const recorded={...failed,parentId:'a',message:{...failed.message,usage:{...usage,input:1,totalTokens:1}}}
  const error={...failed,id:'e',parentId:'failed',message:{role:'assistant',content:'等待重试',stopReason:'error'}}
  const rows=[answer,recorded,error],original=rows.map(encode).join('')
  const f=await fixture(t,original),{db,options}=await f.direct()
  const work=await primary.checkout(db,options,f.id),source=fs.readFileSync(work,'utf8')
  const change=async (...patches)=>{
    const updated=rows.map((row,i)=>encode({...row,message:{...row.message,...patches[i]}})).join('')
    fs.writeFileSync(work,source.replace(original,updated))
    return (await db.sync(options,true)).errors
  }
  for(const invalid of [null,[],{},{...usage,totalTokens:undefined},{...usage,output:'0'},
    {...usage,cacheRead:1},{...usage,extra:0},{...usage,cost:null},{...usage,cost:{...usage.cost,total:1}},
    {...usage,cost:{...usage.cost,input:undefined}},{...usage,cost:{...usage.cost,extra:0}}]){
    assert.match((await change({usage:invalid,errorId:0}))[0],/历史事件被替换/)
  }
  for(const patch of [{content:'改写回答'},{hidden:true},{role:'user'},{errorId:1},{retryRecovery:retry}]){
    assert.match((await change({usage,...patch}))[0],/历史事件被替换/)
  }
  assert.match((await change({usage},{usage,retryRecovery:retry}))[0],/历史事件被替换/)
  assert.deepEqual(JSON.parse(db.rawEvent(f.id,'a')),answer)
  assert.deepEqual(JSON.parse(db.rawEvent(f.id,'failed')),recorded)
  const combined={usage,errorId:0,retryRecovery:retry}
  assert.deepEqual(await change({usage},{retryRecovery:retry},combined),[])
  assert.deepEqual(await change({usage,errorId:0},{retryRecovery:retry},combined),[])
  assert.deepEqual(JSON.parse(db.rawEvent(f.id,'a')).message,{...answer.message,usage,errorId:0})
  assert.deepEqual(JSON.parse(db.rawEvent(f.id,'e')).message,{...error.message,...combined})
  assert.equal(db.search('恢复的回答').length,1);db.verify()
})
test('等长改写非活动分支不能通过首次 checkpoint，归档与工作副本都保留',async t=>{
  const f=await fixture(t,message('b','m','旧的分支')+message('c','m','当前分支'))
  const {db,options}=await f.direct(),work=await primary.checkout(db,options,f.id)
  const changed=fs.readFileSync(work,'utf8').replace('旧的分支','改写分支')
  assert.equal(Buffer.byteLength(changed),fs.statSync(work).size)
  fs.writeFileSync(work,changed)
  fs.utimesSync(work,1,1)
  assert.match((await db.sync(options,true)).errors[0],/历史事件被替换/)
  await assert.rejects(primary.checkout(db,options,f.id),/未同步/)
  assert.equal(fs.readFileSync(work,'utf8'),changed)
  assert.match(db.rawEvent(f.id,'b').toString(),/旧的分支/)
  assert.equal(db.verify().events,4)
  assert.equal(hash(fs.readFileSync(f.file)),f.frozen)
})
test('大日志后段块或整文件摘要损坏时不发布，重试核对原有附件，完整恢复后可回收',async t=>{
  const extra=encode({type:'message',id:'large',parentId:'m',message:{role:'toolResult',content:'x'.repeat(5*1024*1024)}})
  const f=await fixture(t,extra),{db,options}=await f.direct(),sql=db._sql
  const work=db.sources()[0].file,task=path.join(work.slice(0,-6),'agent.jsonl')
  const last=sql.get`SELECT p.hash,b.bytes FROM parts p JOIN blocks b USING(hash) JOIN files f ON f.id=p.file WHERE f.sid=${f.id} ORDER BY p.pos DESC LIMIT 1`
  sql.run`UPDATE blocks SET bytes=bytes+1 WHERE hash=${last.hash}`
  await assert.rejects(primary.checkout(db,options,f.id),/数据块校验失败/)
  assert(!fs.existsSync(work));assert(fs.existsSync(task))
  sql.run`UPDATE blocks SET bytes=${last.bytes} WHERE hash=${last.hash}`
  const saved=fs.readFileSync(task)
  fs.appendFileSync(task,message('n','m','未归档'))
  await assert.rejects(primary.checkout(db,options,f.id),/未归档更改/)
  assert.match(fs.readFileSync(task,'utf8'),/未归档/)
  fs.writeFileSync(task,saved)
  sql.run`UPDATE files SET digest=${'0'.repeat(64)} WHERE sid=${f.id}`
  await assert.rejects(primary.checkout(db,options,f.id),/恢复文件校验失败/)
  assert(!fs.existsSync(work))
  assert(!fs.readdirSync(path.join(options.dataDir,'runtime')).some(name=>name.endsWith('.partial')))
  sql.run`UPDATE files SET digest=${f.frozen} WHERE sid=${f.id}`
  assert.equal(hash(fs.readFileSync(await primary.checkout(db,options,f.id))),f.frozen)
  assert.deepEqual((await db.sync(options,true)).errors,[])
  primary.retire(db,options,f.id,true)
  assert(!fs.existsSync(work));assert.equal(db.verify().events,3)
  assert.equal(hash(fs.readFileSync(f.file)),f.frozen)
})
async function manySidecars(t) {
  const f=await fixture(t),dir=path.join(f.file.slice(0,-6),'local')
  // Mix empty, single-buffer and streamed attachments in one checkout.
  for(let i=0;i<128;i++)fs.writeFileSync(path.join(dir,i+'.log'),Buffer.alloc(i===127?4*1024*1024+1:i,i))
  const {db,options}=await f.direct(),work=db.sources()[0].file
  const rows=db._sql.all`SELECT id,name,digest FROM files WHERE chat=${f.id}`
  assert.equal(rows.length,132)
  const dest=row=>primary.location(options,work,row.name)
  function unpublished() {
    assert(!fs.existsSync(work))
    assert.deepEqual(fs.readdirSync(path.join(options.dataDir,'runtime')).filter(n=>n.endsWith('.partial')||n.startsWith('checkout-')),[])
  }
  return {f,db,options,work,rows,dest,unpublished}
}
test('并行恢复拒绝损坏的附件摘要，重试时所有附属文件校验发布后才链接主日志',async t=>{
  const {f,db,options,work,rows,dest,unpublished}=await manySidecars(t)
  const bad=rows.find(r=>r.name.endsWith('/10.log'))
  db._sql.run`UPDATE files SET digest=${'0'.repeat(64)} WHERE id=${bad.id}`
  await assert.rejects(primary.checkout(db,options,f.id),/恢复文件校验失败/)
  unpublished();assert(!fs.existsSync(dest(bad)))
  db._sql.run`UPDATE files SET digest=${bad.digest} WHERE id=${bad.id}`
  const link=fs.promises.link
  let verified=0
  t.mock.method(fs.promises,'link',async (from,to)=>{
    if(to===work) {
      for(const row of rows)if(dest(row)!==work) {
        assert.equal(hash(fs.readFileSync(dest(row))),row.digest,row.name)
        verified++
      }
    }
    return link(from,to)
  })
  assert.equal(await primary.checkout(db,options,f.id),work)
  assert.equal(verified,rows.length-1)
  assert.equal(hash(fs.readFileSync(work)),f.frozen)
  assert.deepEqual((await db.sync(options,true)).errors,[])
  primary.retire(db,options,f.id,true)
  unpublished();for(const row of rows)assert(!fs.existsSync(dest(row)))
})
test('并行恢复逐次检查祖先目录链接，发布竞争不覆盖新文件，失败后已收尾',async t=>{
  const {f,db,options,work,rows,dest,unpublished}=await manySidecars(t)
  const outside=path.join(f.root,'outside'),bucket=path.dirname(work)
  const nested=path.join(outside,f.id,'local')
  fs.mkdirSync(nested,{recursive:true})
  fs.symlinkSync(outside,bucket,'junction')
  await assert.rejects(primary.checkout(db,options,f.id),/临时目录不可使用链接/)
  unpublished();assert.deepEqual(fs.readdirSync(nested),[])
  fs.unlinkSync(bucket)
  const row=rows.find(r=>r.name.endsWith('/1.log')),target=dest(row)
  const range=db._range.bind(db)
  t.mock.method(db,'_range',(...args)=>{
    if(args[0]===row.id) {
      fs.mkdirSync(path.dirname(target),{recursive:true})
      fs.writeFileSync(target,'未归档',{flag:'wx'})
    }
    return range(...args)
  })
  await assert.rejects(primary.checkout(db,options,f.id),/EEXIST|临时目录已存在，拒绝覆盖/)
  unpublished()
  await assert.rejects(primary.checkout(db,options,f.id),/未归档更改/)
  unpublished();assert.equal(fs.readFileSync(target,'utf8'),'未归档')
})
test('删除已归档对话无需重新展开，保护活动会话，重启不会从冻结原件复活',async t=>{
  const f=await fixture(t),s=await f.open(),row=s.catalog()[0].row
  s.pin(f.id);await assert.rejects(s.removeArchived(row),/占用/);s.unpin(f.id)
  await assert.rejects(s.removeArchived({...row,cwd:path.dirname(row.cwd)}),/位置已变化/)
  assert.equal(await s.removeArchived(row),true)
  assert.equal(s.status().files,0);assert.equal(s.status().blocks,0)
  assert(!fs.existsSync(path.dirname(row.file)))
  await f.close();const next=await f.open()
  assert.equal(next.status().chats,0)
  assert.equal(hash(fs.readFileSync(f.file)),f.frozen)
})
test('原编号恢复主日志后，正文索引、活动分支和远处消息定位一致，归档后仍可只读查找',async t=>{
  const f=await fixture(t),s=await f.open(),row=s.catalog()[0].row
  const api=require('./history.cjs')({storage:s})
  const text='恢复定位词',sid=f.id
  assert.equal(await s.removeArchived(row),true)
  assert.deepEqual((await api.searchBody({text:'数据库原始消息'})).groups,[])
  const stage=path.join(f.root,'stage.jsonl')
  let journal=encode({type:'session',id:sid,cwd:f.root,version:3})+message('m',null,text)+message('abandoned','m',text+'旧分支')
  for(let i=1;i<=300;i++)journal+=message('n'+i,i===1?'m':'n'+(i-1),i===12?text+'新的分支':'消息'+i)
  fs.writeFileSync(stage,journal)
  fs.mkdirSync(path.dirname(row.file),{recursive:true})
  fs.renameSync(stage,row.file)
  await s.sweepIdle()
  assert.equal(s.status().error,'')
  assert(!fs.existsSync(row.file))
  const db=new (require('node:sqlite').DatabaseSync)(s.status().file,{readOnly:true})
  try {
    const totals=db.prepare(`SELECT count(e.body) AS bodies,count(d.id) AS indexed FROM files f JOIN events e ON e.file=f.id
      LEFT JOIN search_docsize d ON d.id=e.row WHERE f.chat=? AND f.sid=f.chat AND e.active=1 AND e.body IS NOT NULL`).get(sid)
    assert.equal(totals.bodies,301);assert.equal(totals.indexed,totals.bodies)
    const hits=db.prepare(`SELECT e.eid FROM search JOIN events e ON e.row=search.rowid JOIN files f ON f.id=e.file
      WHERE search MATCH ? AND f.chat=? AND f.sid=f.chat AND e.active=1 ORDER BY e.row`).all('"'+text+'"',sid)
    assert.deepEqual(hits.map(r=>r.eid),['m','n12'])
  }finally{db.close()}
  const {groups}=await api.searchBody({text})
  assert.deepEqual(groups.map(g=>[g.id,g.count,g.eid]),[[sid,2,'n12']])
  const pages=require('./history-pages.cjs').createHistoryPages(f.opts.sessionDir,api)
  const {historyPage,bodyIds}=await pages.offline('owner',{file:row.file,sid})
  assert.equal(bodyIds[groups[0].eid],12)
  assert.deepEqual(await pages.find('owner',{...historyPage,text}),[{index:0,count:1},{index:12,count:1}])
  const page=await pages.page('owner',{token:historyPage.token,before:60})
  assert.equal(page.messages[12-page.from].content,text+'新的分支')
  assert(!fs.existsSync(row.file))
})
test('旧库 sid 全局唯一约束自动迁移，带子代理侧边日志的分支对话可正常归档并永久删除',async t=>{
  const f=await fixture(t)
  // Downgrade `files` back to legacy `sid TEXT UNIQUE` before opening primary to verify live auto-migration.
  const {DatabaseSync}=require('node:sqlite')
  const rawDb=new DatabaseSync(path.join(f.opts.dataDir,'conversations.sqlite'))
  rawDb.exec(`PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON;
    CREATE TABLE files_old(id INTEGER PRIMARY KEY, chat TEXT NOT NULL REFERENCES chats ON DELETE CASCADE,
      name TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL, sid TEXT UNIQUE, parent TEXT, UNIQUE(chat,name)) STRICT;
    INSERT INTO files_old SELECT id,chat,name,size,digest,sid,parent FROM files;
    DROP TABLE files; ALTER TABLE files_old RENAME TO files;
    PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON;`)
  rawDb.close()

  const s=await f.open()
  const parentWork=await s.checkout(f.id)
  const branchId=randomUUID()
  const branchFile=path.join(path.dirname(parentWork),'2026-12-17T17-04-07-301Z_'+branchId+'.jsonl')
  fs.writeFileSync(branchFile,encode({type:'title',v:1,title:'原对话 · 分支',source:'user',updatedAt:'2026-12-17T17:04:07.612Z',pad:'   '})+
    encode({type:'session',version:3,cwd:f.root,id:branchId,parentSession:parentWork,forkTrigger:'fork'})+
    message('m',null,'分支消息'))
  // OMP copies the parent's subagent sidecar directory verbatim (preserving the subagent's UUID).
  fs.cpSync(parentWork.slice(0,-6),branchFile.slice(0,-6),{recursive:true})

  await s.sweepIdle()
  assert.equal(s.status().error,'')
  const branchRow=s.catalog().find(r=>r.row.id===branchId)?.row
  assert.ok(branchRow,'expected forked session with copied subagent sidecars to sync into primary store')
  assert(!fs.existsSync(branchFile),'expected idle forked working file to be retired after sync')
  assert.equal(await s.removeArchived(branchRow),true)
  assert.equal(s.catalog().some(r=>r.row.id===branchId),false)
  assert.equal(s.catalog().some(r=>r.row.id===f.id),true)
})
