'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const {hash}=require('./conversation-bundle.cjs')
const primary=require('./conversation-primary.cjs')
const start=require('./conversation-sync.cjs')
const encode=row=>JSON.stringify(row)+'\n'
const message=content=>encode({type:'message',id:'m',parentId:null,message:{role:'user',content}})

async function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forge-isolation-'))
  const dataDir=path.join(root,'data'),legacyDir=path.join(root,'agent','sessions'),sessionDir=path.join(dataDir,'runtime','sessions')
  const bucket=path.join(legacyDir,'bucket'),images=path.join(root,'agent','blobs')
  const image=Buffer.from('shared image'),digest=hash(image),blob=path.join(dataDir,'runtime','blobs',digest)
  const a=randomUUID(),b=randomUUID(),task=randomUUID()
  let storage
  t.after(async()=>{await storage?.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:5})})
  t.mock.property(process,'env',{...process.env,FORGE_PRIVATE_ROOT:root,FORGE_DATA:dataDir,FORGE_SQL_PRIMARY:'1',PI_CODING_AGENT_DIR:path.dirname(legacyDir)})
  fs.mkdirSync(path.join(bucket,a),{recursive:true});fs.mkdirSync(images,{recursive:true})
  fs.writeFileSync(path.join(images,digest),image)
  for(const [id,text] of [[a,'甲的原始消息'],[b,'乙的原始消息']]) {
    const header=encode({type:'session',version:3,cwd:root,id})
    fs.writeFileSync(path.join(bucket,id+'.jsonl'),header+message([{type:'text',text},{type:'image',data:'blob:sha256:'+digest}]))
  }
  const original=encode({type:'session',version:3,cwd:root,id:task,forkTrigger:'task'})+message('原始任务消息')
  fs.writeFileSync(path.join(bucket,a,'task.jsonl'),original)
  storage=start({dataDir,sessionDir,legacyDir});await storage.ready
  assert.equal(storage.status().mode,'sqlite',storage.status().error)
  const row=id=>storage.catalog().find(record=>record.row.id===id).row
  const side=path.join(sessionDir,'bucket',a,'task.jsonl')
  return {storage,a:row(a),b:row(b),side,original,blob,image}
}

test('甲的子日志改写只阻止甲删除，乙可归档并删除，甲的原记录、工作副本和共享图片均保留',async t=>{
  const {storage:s,a,b,side,original,blob,image}=await fixture(t)
  await s.checkout(a.id);await s.checkout(b.id)
  await s.checkpoint(true)
  const main=fs.readFileSync(a.file),changed=original.replace('原始任务消息','被改写的任务消息')
  fs.writeFileSync(side,changed)
  assert.equal(await s.removeArchived(b),true)
  assert(!fs.existsSync(b.file))
  assert.deepEqual(s.catalog().map(r=>r.row.id),[a.id])
  assert.equal(s.status().pending,1)
  await assert.rejects(s.removeArchived(a),/历史事件被替换.*task\.jsonl/)
  assert.deepEqual(fs.readFileSync(a.file),main)
  assert.equal(fs.readFileSync(side,'utf8'),changed)
  assert.deepEqual(fs.readFileSync(blob),image)
  assert.deepEqual(await s.matches('甲的原始消息'),[a.id])
  assert.deepEqual(await s.matches('乙的原始消息'),[])
  fs.writeFileSync(side,original);await s.sweepIdle()
  assert.equal(s.status().pending,0)
  assert(!fs.existsSync(a.file));assert(!fs.existsSync(blob))
  await s.checkout(a.id)
  assert.equal(fs.readFileSync(side,'utf8'),original)
  assert.deepEqual(fs.readFileSync(blob),image)
})

test('甲未同步时乙仍受固定、租约和未知占用保护，删除错误只指向乙',async t=>{
  const {storage:s,a,b,blob,image}=await fixture(t)
  await s.checkout(a.id);await s.checkout(b.id)
  const saved=fs.readFileSync(a.file)
  fs.appendFileSync(a.file,'{"type":')
  s.pin(b.id);await assert.rejects(s.removeArchived(b),/此对话仍被占用/);s.unpin(b.id)
  const held=new Set([b.id]),unknown=new Set()
  t.mock.method(primary,'leases',async()=>({held,unknown}))
  await assert.rejects(s.removeArchived(b),/此对话仍被占用/)
  assert(fs.existsSync(b.file))
  held.clear();unknown.add(b.id)
  await s.sweepIdle();assert(fs.existsSync(b.file))
  unknown.clear();await s.sweepIdle();assert(!fs.existsSync(b.file))
  unknown.add(b.id);await assert.rejects(s.removeArchived(b),/无法确认会话空闲/)
  assert.deepEqual(fs.readFileSync(blob),image)
  assert.equal(fs.readFileSync(a.file,'utf8'),saved.toString()+'{"type":')
  unknown.clear();fs.writeFileSync(a.file,saved)
})

test('无法归属的新增坏日志阻止回收、共享图片清理和已归档对话删除',async t=>{
  const {storage:s,a,b,blob,image}=await fixture(t)
  await s.checkout(a.id)
  const bad=path.join(path.dirname(a.file),'unknown.jsonl')
  fs.writeFileSync(bad,'{')
  await assert.rejects(s.removeArchived(b),/无法确认归属/)
  assert(fs.existsSync(a.file));assert.equal(fs.readFileSync(bad,'utf8'),'{')
  assert.deepEqual(fs.readFileSync(blob),image)
  assert.deepEqual(await s.matches('乙的原始消息'),[b.id])
  fs.unlinkSync(bad)
  assert.equal(await s.removeArchived(b),true)
})

test('租约查询期间有新写入时保留未同步副本，同批其他会话仍可回收',async t=>{
  const {storage:s,a,b,blob,image}=await fixture(t)
  await s.checkout(a.id);await s.checkout(b.id)
  const saved=fs.readFileSync(a.file,'utf8')
  t.mock.method(primary,'leases',async()=>{
    fs.appendFileSync(a.file,'{"type":')
    return {held:new Set(),unknown:new Set()}
  },{times:1})
  await assert.rejects(s.removeArchived(a),/归档后工作文件已变化/)
  assert.equal(fs.readFileSync(a.file,'utf8'),saved+'{"type":')
  assert(!fs.existsSync(b.file))
  assert.deepEqual(fs.readFileSync(blob),image)
  fs.writeFileSync(a.file,saved)
})
