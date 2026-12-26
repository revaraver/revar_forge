'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const {DatabaseSync}=require('node:sqlite')
const start=require('./conversation-sync.cjs')
const encode=value=>JSON.stringify(value)+'\n'

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forge-context-'))
  const dataDir=path.join(root,'data'),legacyDir=path.join(root,'agent','sessions'),bucket=path.join(legacyDir,'bucket')
  const file=path.join(dataDir,'conversations.sqlite')
  fs.mkdirSync(dataDir);fs.mkdirSync(bucket,{recursive:true})
  let storage
  async function close() { await storage?.close();storage=null }
  t.after(async()=>{await close();fs.rmSync(root,{recursive:true,force:true,maxRetries:5})})
  function journal() {
    const id=randomUUID()
    fs.writeFileSync(path.join(bucket,id+'.jsonl'),encode({type:'session',version:3,id,cwd:root})+
      encode({type:'message',id:'m',parentId:null,message:{role:'user',content:'开始'}}))
    return id
  }
  async function open(primary=false) {
    storage=start(primary?{dataDir,legacyDir,sessionDir:path.join(dataDir,'runtime','sessions')}:{dataDir,sessionDir:legacyDir})
    await storage.ready
    assert.equal(storage.status().mode,'sqlite',storage.status().error)
    return storage
  }
  function blocks() {
    const db=new DatabaseSync(file,{readOnly:true})
    try {return db.prepare('SELECT bytes,length(data) packed FROM context_blocks').all()}
    finally {db.close()}
  }
  return {open,close,journal,file,blocks}
}

const snapshot={entryId:'c1',firstKeptEntryId:'m',capturedAt:1750000000000,model:'model',provider:'provider',api:'responses',
  counts:{total:9000,system:4000,tools:2000,messages:[3000]},
  payload:{instructions:'系统说明'.repeat(1000),tools:[{name:'search',description:'使用方法'.repeat(500)}],
    input:[{role:'user',content:'保留这条'}],stream:true}}

test('预览重开可读，首次请求替换预览并回收旧块，迟到预览不能覆盖请求',async t=>{
  const f=fixture(t),id=f.journal(),s=await f.open()
  const preview={...snapshot,preview:true,payload:{system:'预览'.repeat(500)}}
  assert.equal(await s.saveContext(id,preview),true)
  await f.close()
  const reopened=await f.open()
  assert.deepEqual(await reopened.readContext(id,snapshot),preview)
  assert.equal(await reopened.saveContext(id,snapshot),true)
  assert.equal(await reopened.saveContext(id,preview),false)
  assert.deepEqual(await reopened.readContext(id,snapshot),snapshot)
  assert.equal(f.blocks().length,2)
})

test('首次请求先于检查点，重复写只保留第一份，缺少原生 ID 时仅按会话内唯一边界回查',async t=>{
  const f=fixture(t),a=f.journal(),s=await f.open(),b=f.journal()
  const other={...snapshot,model:'other',payload:{system:[{type:'text',text:'规则'.repeat(400)}],
    messages:[{role:'user',content:'短消息'},{role:'assistant',content:'大段说明'.repeat(500)}]}}
  assert.deepEqual(await Promise.all([s.saveContext(a,snapshot),s.saveContext(a,other)]),[true,false])
  const byEntry={entryId:'c1'},byBoundary={firstKeptEntryId:'m'}
  assert.equal(await s.readContext(b,byEntry),null)
  assert.equal(await s.saveContext(b,other),true)
  assert.deepEqual(await s.readContext(a,byBoundary),snapshot)
  assert.deepEqual(await s.readContext(b,byEntry),other)
  assert.equal(await s.readContext(a,{...byBoundary,entryId:'absent'}),null)
  assert.equal(await s.saveContext(a,{...other,entryId:'c2'}),true)
  assert.equal(await s.readContext(a,byBoundary),null)
  assert.deepEqual(await s.readContext(a,byEntry),snapshot)
  assert.deepEqual(await s.readContext(b,byBoundary),other)
  assert.equal(await s.readContext(b,{}),null)
  assert.equal(await s.saveContext(b,{...snapshot,entryId:''}),false)
})

test('旧库升级后共享压缩块，日志变更及重启保留快照，删除最后一份引用才回收',async t=>{
  const f=fixture(t),a=f.journal(),b=f.journal()
  await f.open();await f.close()
  // Recreate a v1 mirror written before snapshots existed, with real journal data.
  const old=new DatabaseSync(f.file)
  try {old.exec('DROP TABLE context_parts; DROP TABLE context_blocks; DROP TABLE compaction_contexts')}
  finally {old.close()}
  const s=await f.open(true),same={...snapshot,payload:{...snapshot.payload,input:[{role:'user',content:'另一条'}]}}
  const work=await s.checkout(a)
  assert.equal(await s.saveContext(a,snapshot),true)
  assert.equal(await s.saveContext(b,same),true)
  const shared=f.blocks()
  assert.equal(shared.length,2)
  assert.ok(shared.every(block=>block.packed<block.bytes))
  fs.appendFileSync(work,encode({type:'compaction',id:'c1',parentId:'m',firstKeptEntryId:'m',summary:'摘要'}))
  await s.checkpoint(true)
  assert.equal(s.status().pending,0,s.status().error)
  await f.close()
  const next=await f.open(true),query={entryId:'c1'}
  const row=id=>next.catalog().find(r=>r.row.id===id).row
  assert.deepEqual(await next.readContext(a,query),snapshot)
  await next.removeArchived(row(a))
  assert.equal(await next.readContext(a,query),null)
  assert.equal(await next.saveContext(a,snapshot),false)
  assert.deepEqual(await next.readContext(b,query),same)
  await next.removeArchived(row(b))
  assert.deepEqual(f.blocks(),[])
})
