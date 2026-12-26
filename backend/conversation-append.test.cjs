'use strict'
const test=require('node:test'), assert=require('node:assert/strict')
const fs=require('node:fs'), os=require('node:os'), path=require('node:path')
const {DatabaseSync}=require('node:sqlite')
const {randomUUID}=require('node:crypto')
const {NativeIndex}=require('./conversation-index.cjs')
const {rangeReader}=require('./conversation-store.cjs')
const {hash}=require('./conversation-bundle.cjs')
const line=entry=>JSON.stringify(entry)+'\r\n'
const msg=(id,parentId,content,role='user')=>line({type:'message',id,parentId,message:{role,content}})
const usage=(id,parentId,activeLeafId)=>line({type:'model_usage',id,parentId,activeLeafId})

async function fixture(t,initial) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forge-append-')), id=randomUUID()
  const sessionDir=path.join(root,'sessions'), file=path.join(sessionDir,'bucket',id+'.jsonl')
  const database=path.join(root,'index.sqlite'), blobs=path.join(root,'blobs')
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.mkdirSync(blobs)
  const bytes=line({type:'session',version:3,id,cwd:root})+initial
  fs.writeFileSync(file,bytes)
  const db=new NativeIndex(database)
  t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:5})})
  const sync=async()=>(await db.sync({dataDir:root,sessionDir},true)).errors
  assert.deepEqual(await sync(),[])
  return {id,file,db,database,blobs,bytes,sync}
}

test('跨块追加保留原分支、图片和偏移，迟到的用量记录能恢复旧路径或清空活动路径',async t=>{
  const start=msg('a',null,'开头')+msg('tool','a','x'.repeat(1024*1024),'toolResult')+
    msg('b','tool','较早分支')+msg('c','a','当前路径')
  const {id,file,db,database,blobs,sync}=await fixture(t,start)
  const img=Buffer.from('attachment'), ref=hash(img)
  const next=msg('d','b',[{type:'image',data:'blob:sha256:'+ref},{type:'text',text:'多字节尾部'}])
  fs.appendFileSync(file,next)
  assert.match((await sync())[0],/ENOENT/)
  assert.equal(db.rawEvent(id,'d'),undefined)
  fs.writeFileSync(path.join(blobs,ref),img)
  assert.deepEqual(await sync(),[])
  assert.equal(db.rawEvent(id,'d').toString(),next.trimEnd())
  const active=()=>db.page(id).map(e=>e.eid)
  assert.deepEqual(active(),['a','b','d'])
  assert.deepEqual(db.matches('多字节尾部'),[id])
  for(const [delta,expected] of [
    [usage('u','d',null),[]],
    [usage('v','u','c'),['a','c']],
    [line({type:'title_change',title:'更新标题'}),['a','c']],
    [usage('w','v','missing'),['a','b','d']]
  ]) {
    fs.appendFileSync(file,delta)
    assert.deepEqual(await sync(),[])
    assert.deepEqual(active(),expected)
  }
  assert.equal(db.verify().files,2)
  const reader=new DatabaseSync(database,{readOnly:true})
  try {
    const {id:key,size}=reader.prepare('SELECT id,size FROM files WHERE sid=?').get(id)
    const offset=1024*1024-10
    assert.deepEqual(rangeReader(reader)(key,offset,size-offset),fs.readFileSync(file).subarray(offset))
  } finally { reader.close() }
  fs.unlinkSync(path.join(blobs,ref))
  fs.appendFileSync(file,msg('e','w','再追加'))
  assert.match((await sync())[0],/ENOENT/)
})

test('增长同时篡改旧分支、重复旧编号或引用错误父节点，均不发布部分索引',async t=>{
  const {id,file,db,bytes,sync}=await fixture(t,msg('a',null,'开头')+msg('b','a','旧分支')+msg('c','a','新分支'))
  const revision=db.get(id).revision, delta=msg('d','c','新事件')
  for(const [candidate,error] of [
    [bytes.replace('旧分支','伪分支')+delta,/历史事件被替换/],
    [bytes+delta+msg('a','d','重复编号'),/line 6: missing or duplicate event id/],
    [bytes+msg('e','d','缺少父节点')+delta,/line 5: missing or invalid parentId/],
    [bytes+line({type:'title',title:'不能在中间插入'}),/unexpected header/]
  ]) {
    fs.writeFileSync(file,candidate)
    assert.match((await sync())[0],error)
    assert.equal(db.get(id).revision,revision)
    assert.deepEqual(db.matches('新事件'),[])
    assert.equal(db.journals(id)[0].digest,hash(bytes))
  }
  fs.writeFileSync(file,bytes+delta)
  assert.deepEqual(await sync(),[])
  assert.deepEqual(db.matches('新事件'),[id])
})

test('旧文件末行无换行，补齐分隔符后按真实字节位置恢复下一条消息',async t=>{
  const {id,file,db,sync}=await fixture(t,msg('a',null,'尾行').trimEnd())
  const next=msg('b','a','接续')
  fs.appendFileSync(file,'\r\n'+next)
  assert.deepEqual(await sync(),[])
  assert.equal(db.rawEvent(id,'b').toString(),next.trimEnd())
  assert.equal(db.verify().events,2)
})
