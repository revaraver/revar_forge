'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const {NativeIndex}=require('./conversation-index.cjs')
const {createHistoryPages}=require('./history-pages.cjs')
const {prepare}=require('./history-projection.cjs')
const encode=entry=>JSON.stringify(entry)+'\r\n'
function message(i,content,parentId=i?'m'+(i-1):'effort') {
  return encode({type:'message',id:'m'+i,parentId,message:{role:i%2?'assistant':'user',timestamp:1700000000000+i,content}})
}
async function fixture(t) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-projection-')),sessionDir=path.join(dataDir,'runtime','sessions')
  const sid=randomUUID(),file=path.join(sessionDir,'bucket',sid+'.jsonl'),args={file,sid}
  fs.mkdirSync(path.dirname(file),{recursive:true})
  const env={FORGE_SQL_PRIMARY:'1',FORGE_DATA:dataDir}
  for(const [key,value] of Object.entries(env)) {
    const old=process.env[key]
    process.env[key]=value
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old})
  }
  const db=new NativeIndex(path.join(dataDir,'conversations.sqlite'))
  t.after(()=>{db.close();fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:3})})
  const sync=async()=>assert.deepEqual((await db.sync({dataDir,sessionDir,primary:true},true)).errors,[])
  const entries=[{type:'session',id:sid,version:3,cwd:dataDir},{type:'custom',id:'intent',parentId:null,customType:'tool_execution_start',data:{toolCallId:'t',intent:'打开历史'}},
    {type:'custom',id:'effort',parentId:'intent',customType:'forge-effort',data:{route:'provider/chat',level:'high'}}].map(encode)
  for(let i=0;i<1200;i++)entries.push(message(i,i===2?'查找最早消息':i===1199?[{type:'toolCall',id:'t',name:'task'}]:`消息 ${i}`))
  entries[13]=encode({type:'message',id:'m10',parentId:'m9',message:{role:'toolResult',content:'a'.repeat(1024*1024)}})
  entries.push(encode({type:'message',id:'discard',parentId:'m0',message:{role:'toolResult',content:'x'.repeat(1024*1024)}}),
    encode({type:'model_usage',id:'late',parentId:'discard',activeLeafId:'m1199'}))
  fs.writeFileSync(file,entries.join(''))
  await sync()
  const pages=createHistoryPages(sessionDir,{prepareHistory:id=>prepare(db,id),searchBody:q=>({ready:true,...db.searchBody(q)})})
  return {file,db,sid,args,sync,pages}
}
test('冷建分页索引后保留历史搜索、模型、分支和操作说明，追加及改名后更新位置',async t=>{
  const {file,db,pages,args,sync}=await fixture(t)
  const initial=await pages.offline('w',args)
  assert.equal(initial.messages.length,1200)
  assert.equal(initial.messages.at(-1).content[0].intent,'打开历史')
  assert.equal(initial.state.configuredThinkingLevel,'high')
  assert.deepEqual(initial.state.model,{provider:'provider',id:'chat'})
  assert.equal(initial.messages[2].deferred,true)
  const hits=await pages.find('w',{...initial.historyPage,text:'最早消息'})
  assert.deepEqual(hits,[{index:2,count:1}])
  assert.equal((await pages.page('w',{token:initial.historyPage.token,before:8})).messages[2].content,'查找最早消息')
  const title=encode({type:'title',title:'新标题'})
  fs.writeFileSync(file,title+fs.readFileSync(file,'utf8')+message(1200,'最新消息'))
  const unsynced=await pages.offline('w',args)
  assert.equal(unsynced.messages.at(-1).content,'最新消息')
  await sync()
  const saved=await pages.offline('w',args)
  assert.equal(saved.messages.at(-1).content,'最新消息')
  assert.equal((await pages.page('w',{token:saved.historyPage.token,before:8})).messages[2].content,'查找最早消息')
  db.remove(db.previewDelete([args.sid]))
  assert.equal(db._sql.get`SELECT count(*) n FROM history_pages`.n,0)
})
test('已归档长对话仅按需读取正文块，旧页损坏不阻塞最近页，访问损坏页时拒绝返回错误内容',async t=>{
  const {file,db,sid,args}=await fixture(t)
  await prepare(db,sid)
  fs.unlinkSync(file)
  let attempted=false
  const pages=createHistoryPages(path.dirname(path.dirname(file)),{prepareHistory:()=>{attempted=true;throw Error('写线程不可用')}})
  const row=db._sql.get`SELECT id FROM files WHERE sid=${sid}`
  db._sql.run`UPDATE blocks SET data=zeroblob(2) WHERE hash=(SELECT hash FROM parts WHERE file=${row.id} AND pos=0)`
  const snap=await pages.offline('w',args)
  assert.equal(snap.messages.at(-2).content,'消息 1198')
  assert.equal(attempted,false)
  await assert.rejects(pages.page('w',{token:snap.historyPage.token,before:8}))
})
