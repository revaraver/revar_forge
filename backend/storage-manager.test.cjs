'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {randomUUID}=require('node:crypto')
const {DatabaseSync}=require('node:sqlite')
const {hash}=require('./conversation-bundle.cjs')
const createManager=require('./storage-manager.cjs')

function temp(t,close){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forge-storage-'))
  t.after(async()=>{
    try {await close?.()} finally {fs.rmSync(root,{force:true,recursive:true,maxRetries:5})}
  })
  fs.mkdirSync(path.join(root,'data'))
  return root
}

test('归档分类只计一次，展开副本独立显示，检查能发现缺少文件状态而不改库',async t=>{
  let service
  const root=temp(t,()=>service?.close()),dataDir=path.join(root,'data'),legacyDir=path.join(root,'home/.omp/agent/sessions')
  const sessionDir=path.join(dataDir,'runtime/sessions'),id=randomUUID(),child=randomUUID()
  const stem=path.join(legacyDir,'bucket',`2026-12-12T00-00-00-000Z_${id}`)
  const put=(file,content)=>{
    fs.mkdirSync(path.dirname(file),{recursive:true})
    fs.writeFileSync(file,content)
    return Buffer.byteLength(content)
  }
  const encode=row=>JSON.stringify(row)+'\n'
  const header=sid=>encode({type:'session',version:3,cwd:root,id:sid,...(sid!==id&&{forkTrigger:'task'})})
  const blob=Buffer.from('image'),digest=hash(blob)
  const mainBytes=put(stem+'.jsonl',header(id)+encode({type:'message',id:'m',parentId:null,message:{role:'user',content:[{type:'image',data:'blob:sha256:'+digest}]}}))
  const childBytes=put(path.join(stem,'worker.jsonl'),header(child)+encode({type:'message',id:'c',parentId:null,message:{role:'user',content:'测试'}}))
  const blobBytes=put(path.join(legacyDir,'../blobs',digest),blob)+put(path.join(stem,'blobs/clip'),'video')
  const logBytes=put(path.join(stem,'local/1.log'),'log data')
  const otherBytes=put(path.join(stem,'local/example.jsonl'),'a plain attachment')
  const rawBytes=mainBytes+childBytes+blobBytes+logBytes+otherBytes
  require('./change-store.cjs')(dataDir).close()
  service=require('./conversation-sync.cjs')({dataDir,legacyDir,sessionDir})
  await service.ready
  assert.equal(service.status().error,'')
  service.pin(id)
  await service.checkout(id)
  const manager=createManager({root,status:async()=>service.status(),workers:async()=>[{sid:id,busy:true}]})
  const {db,runtime}=await manager.storageScan()
  assert.equal(db.rawBytes,rawBytes)
  assert.equal(db.journals,2)
  assert.deepEqual(db.largest,[{id,title:db.largest[0].title,files:6,rawBytes,mainBytes,childBytes,logBytes,blobBytes,otherBytes,packedBytes:db.compressedBytes,sharedBytes:0}])
  assert.deepEqual(runtime.map(({id,bytes,files,busy})=>({id,bytes,files,busy})),[{id,bytes:rawBytes-blob.length,files:5,busy:true}])
  assert.deepEqual(await manager.storageCheck(),{ok:true,issues:[]})
  // Two copies in another chat still reference only one shared block.
  const second=randomUUID(),other=path.join(sessionDir,'bucket',second)
  put(other+'.jsonl',encode({type:'session',version:3,id:second,cwd:root,title:'同一附件'}))
  put(path.join(other,'a.bin'),blob)
  put(path.join(other,'b.bin'),blob)
  await service.checkpoint(true)
  const updated=(await manager.storageScan()).db
  const [a,b]=updated.largest
  assert(a.sharedBytes>0)
  assert.equal(b.sharedBytes,a.sharedBytes)
  assert.equal(a.packedBytes+b.packedBytes-a.sharedBytes,updated.compressedBytes)
  const writer=new DatabaseSync(path.join(dataDir,'conversations.sqlite'))
  try {
    writer.exec('DELETE FROM file_state')
    const check=await manager.storageCheck()
    assert.equal(check.ok,false)
    assert.match(check.issues.join(' '),/文件状态/)
    assert.equal(writer.prepare('SELECT count(*) n FROM file_state').get().n,0)
  } finally {writer.close()}
})

test('主库丢失时不创建空库，备份仍可见，拒绝任意目录和扫描后被替换的目录',async t=>{
  const root=temp(t),dir=path.join(root,'backups/archive')
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,'backup.txt'),'preserved')
  const manager=createManager({root,status:async()=>({mode:'error',error:'storage offline'})})
  const scan=await manager.storageScan()
  assert.equal(scan.db,null)
  assert.match(scan.dbError,/不存在/)
  assert.equal(scan.backups[0].bytes,9)
  assert.equal((await manager.storageCheck()).ok,false)
  assert.deepEqual(fs.readdirSync(path.join(root,'data')),[])
  await assert.rejects(manager.storageReveal({type:'backup',id:'../../other'}),/重新扫描/)
  fs.renameSync(dir,dir+'-old')
  fs.symlinkSync(dir+'-old',dir,'junction')
  await assert.rejects(manager.storageReveal({type:'backup',id:scan.backups[0].id}),/目录已更改/)
})
