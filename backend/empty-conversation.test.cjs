'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {randomUUID}=require('node:crypto')
const {DatabaseSync}=require('node:sqlite')
const scopes=require('./scopes.cjs'),start=require('./conversation-sync.cjs')
const {createChat}=require('./chat.cjs')
const {createForgeConversation}=require('./continue-history.cjs')

async function environment(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forge-empty-'))
  const dataDir=path.join(root,'data'),legacyDir=path.join(root,'home','.omp','agent','sessions'),sessionDir=path.join(dataDir,'runtime','sessions')
  fs.mkdirSync(legacyDir,{recursive:true});fs.mkdirSync(dataDir)
  // The OS environment is inherited by the nested history indexing thread.
  for(const [key,value] of Object.entries({PI_CODING_AGENT_DIR:path.dirname(legacyDir),FORGE_SQL_PRIMARY:'1',FORGE_DATA:dataDir,FORGE_PRIVATE_ROOT:root,PI_PROFILE:'',OMP_PROFILE:''})) {
    const old=process.env[key]
    process.env[key]=value
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old})
  }
  let storage
  async function open(){
    if(storage)await storage.close()
    storage=start({dataDir,legacyDir,sessionDir});await storage.ready
    assert.equal(storage.status().mode,'sqlite',storage.status().error)
    const api=scopes({dataDir,storage,broadcast(){}})
    const history=require('./history.cjs')({storage})
    const source={sid:randomUUID()},owners=new Map([[source.sid,source]])
    const chat=createChat({owners,workers:owners,group:()=>null,isShuttingDown:()=>false,rows:history.projectRows})
    const read=sessionId=>chat.request(source,{action:'history',sessionId,turn:1,callId:randomUUID()},source.sid)
    return {api,storage,history,read}
  }
  t.after(async()=>{await storage?.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:6})})
  return {root,dataDir,open,legacyDir,sessionDir}
}

test('空项目重开后新建会话，立即从 SQL 读取空历史，再次重开并在原 UUID 收到首条消息',async t=>{
  const {root,open,dataDir,legacyDir}=await environment(t)
  const first=await open()
  const parent=first.api.projectEdit({action:'create',name:'多媒体',cwd:root}).projectId
  const leaf=first.api.projectEdit({action:'create',name:'计划',parentId:parent}).projectId
  first.api.scopeUpdate({scope:'project',projectId:parent,patch:{fontSize:19}})
  const second=await open()
  assert.deepEqual(second.api.projectTree().nodes.find(n=>n.id===leaf).path,['多媒体','计划'])
  assert.equal(second.storage.catalog().length,0)
  const row=await second.api.createEmptyConversation({cwd:root,projectId:leaf,template:{theme:'dark'}})
  assert.equal(row.projectId,leaf);assert(!fs.existsSync(row.file));assert.deepEqual(fs.readdirSync(legacyDir),[])
  assert.deepEqual([row.lastPrompt,row.messageAt],[0,0])
  const db=new DatabaseSync(path.join(dataDir,'conversations.sqlite'),{readOnly:true})
  try{
    const actual=db.prepare('SELECT project,cwd,raw_bytes FROM chats WHERE id=?').get(row.id)
    assert.equal(actual.project,leaf);assert.equal(actual.cwd,root);assert(actual.raw_bytes>0)
    assert.equal(db.prepare('SELECT count(*) n FROM events').get().n,0)
  }finally{db.close()}
  assert.deepEqual((await second.read(row.id)).messages,[])
  await assert.rejects(second.read(randomUUID()),/未找到/)
  await assert.rejects(second.read(leaf),/未找到/)
  const {read,storage,api,history}=await open()
  assert.deepEqual(api.scopeGet({id:row.id}).config,{fontSize:19,theme:'dark'})
  assert.deepEqual((await read(row.id)).messages,[])
  assert.equal(await storage.checkout(row.id),row.file)
  assert.equal(JSON.parse(fs.readFileSync(row.file,'utf8')).id,row.id)
  const [checked]=await history.projectRows()
  assert.deepEqual([checked.created,checked.lastPrompt,checked.messageAt],[row.created,0,0])
  fs.appendFileSync(row.file,JSON.stringify({type:'message',id:'first',parentId:null,message:{role:'user',content:'首次联系'}})+'\n')
  await storage.sweepIdle();assert(!fs.existsSync(row.file),storage.status().error)
  assert.deepEqual((await read(row.id)).messages,[{role:'user',text:'首次联系'}])
  assert.equal(storage.catalog().length,1)
})

test('话题组可以绑定跨项目未启动对话，拒绝无效成员，移出或解散不删除对话',async t=>{
  const {root,dataDir,open}=await environment(t)
  const {api,storage,history}=await open()
  const projectId=api.projectEdit({action:'create',name:'客户端',cwd:root}).projectId
  const a=await api.createEmptyConversation({cwd:root,projectId,title:'程序'})
  const b=await api.createEmptyConversation({cwd:root,title:'美术'})
  const events=[]
  const bridge=require('./omp.cjs')({dataDir,storage,modes:new Map(),broadcast:e=>events.push(e.type),call:method=>{
    assert.equal(method,'projectRows')
    return history.projectRows()
  }})
  const create={op:'create',sid:a.id,role:'程序',name:'客户端'}
  await assert.rejects(bridge.topics({...create,members:[{sid:randomUUID(),role:'失效'}]}),/已保存/)
  assert.deepEqual(await bridge.topics({op:'list'}),{groups:[]})
  const {group}=await bridge.topics({...create,members:[{sid:b.id,role:'美术'}]})
  assert.equal(group.members.find(m=>m.sid===b.id).parentSid,a.id)
  await bridge.topics({op:'remove',groupId:group.id,sid:b.id})
  await bridge.topics({op:'disband',groupId:group.id})
  assert.deepEqual(events,['topicsChanged','topicsChanged','topicsChanged'])
  assert.deepEqual(await bridge.workers(),[])
  assert.deepEqual(new Set((await history.projectRows()).map(row=>row.id)),new Set([a.id,b.id]))
  assert.equal(api.scopeGet({id:a.id}).projectId,projectId)
  assert(!fs.existsSync(a.file)&&!fs.existsSync(b.file))
})

test('旧后台用已有工作区导入空会话，保留原时间和目录，归档回收后可读可恢复',async t=>{
  const {root,open}=await environment(t),{api,storage,read}=await open()
  const projectId=api.projectEdit({action:'create',name:'多媒体'}).projectId
  const id=randomUUID(),created=Date.now()-123000,timestamp=new Date(created).toISOString()
  api.projectEdit({action:'assign',id,projectId})
  const {file}=await createForgeConversation([{type:'session',version:3,id,cwd:root,timestamp}])
  fs.utimesSync(file,created/1000,created/1000)
  await storage.checkpoint(true)
  assert.equal(storage.catalog()[0].row.created,created)
  assert.deepEqual((await read(id)).messages,[])
  await storage.sweepIdle();assert(!fs.existsSync(file))
  assert.deepEqual((await read(id)).messages,[])
  assert.equal(await storage.checkout(id),file)
})

test('旧窗口只补登记有效空草稿，保持原身份、标题与归属，拒绝占用或待删除的对话',async t=>{
  const {root,open,dataDir}=await environment(t),{api,storage,read}=await open()
  const projectId=api.projectEdit({action:'create',name:'旧目录'}).projectId
  const id=randomUUID(),updated=Date.now()-30000
  api.projectEdit({action:'assign',projectId,id})
  const draft={id,cwd:root,updated,fresh:true,source:'omp',title:'未开始的任务'}
  await assert.rejects(api.restoreEmptyConversation({...draft,fresh:false}),/无效/)
  storage.pin(id)
  await assert.rejects(api.restoreEmptyConversation(draft),/无法登记/)
  storage.unpin(id)
  const dir=path.join(dataDir,'conversation-deletions'),marker=path.join(dir,id+'.json')
  fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(marker,'{}')
  await assert.rejects(api.restoreEmptyConversation(draft),/删除记录/)
  fs.unlinkSync(marker)
  const row=await api.restoreEmptyConversation(draft)
  assert.equal(row.id,id);assert.equal(row.projectId,projectId);assert.equal(row.created,updated)
  assert.equal((await api.restoreEmptyConversation({...draft,title:'不可替换'})).title,draft.title)
  assert.deepEqual((await read(id)).messages,[])
  assert.equal(storage.catalog().length,1)
})

test('失效项目、建库失败均不留下空归属，不影响其他文件夹或现有会话',async t=>{
  const {root,open,dataDir}=await environment(t),{api,storage}=await open()
  const projectId=api.projectEdit({action:'create',name:'多媒体'}).projectId
  await assert.rejects(api.createEmptyConversation({cwd:root,projectId:randomUUID()}),/不存在/)
  const row=await api.createEmptyConversation({cwd:root,projectId})
  const failing=scopes({dataDir,storage:{primary:true,async createEmpty(){api.projectEdit({action:'create',name:'其他'});throw Error('模拟磁盘错误')}},broadcast(){}})
  await assert.rejects(failing.createEmptyConversation({cwd:root,projectId,template:{fontSize:15}}),/模拟磁盘错误/)
  const tree=api.projectTree();assert.deepEqual(tree.members,{['sid:'+row.id]:projectId});assert.equal(tree.nodes.length,2)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir,'scopes.json'))).sessions,{})
  assert.equal(storage.catalog().length,1)
})
