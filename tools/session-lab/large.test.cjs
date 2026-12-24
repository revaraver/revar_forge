'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {randomUUID,randomBytes}=require('node:crypto')
const {SessionLab}=require('./store.cjs')

test('百 MiB 合成日志：跨块分页、追加写放大、搜索、清理及快照校验',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forge-session-lab-'))
  const db=new SessionLab(root), id=randomUUID()
  t.after(()=>{db.close();fs.rmSync(root,{force:true,recursive:true,maxRetries:5})})
  const lease=db.checkout(id,{create:true}), name=`${id}.jsonl`, source=path.join(lease.dir,name)
  const fd=fs.openSync(source,'wx')
  function line(n,role,text){
    return JSON.stringify({type:'message',id:`m${n}`,parentId:n?`m${n-1}`:null,message:{role,content:text}})+'\n'
  }
  const count=8192
  try {
    fs.writeFileSync(fd,JSON.stringify({type:'session',version:3,id,cwd:root})+'\n')
    for(let i=0;i<count;i++){
      const role=['user','assistant','toolResult','toolResult'][i%4]
      const text=role==='toolResult' ? ('执行结果 '+i+' '+randomBytes(6600).toString('base64')+' build finished\n'.repeat(970)) : `实验会话第${i}条 `+'测试内容 '.repeat(140)
      fs.writeFileSync(fd,line(i,role,text))
    }
  } finally {fs.closeSync(fd)}
  const start=performance.now(),first=db.checkin(lease.ticket)
  const imported=performance.now()
  assert.ok(first.raw_bytes>=100*1024*1024)
  const entry=db.search('实验会话第8189条')[0]
  assert.equal(entry.eid,'m8189')
  assert.equal(db.page(id,{limit:1})[0].eid,entry.eid)
  const searchMs=performance.now()-imported
  const before=db.compact()
  const next=db.checkout(id)
  fs.appendFileSync(path.join(next.dir,name),line(count,'user','追加标记轻量写入'))
  const tick=performance.now()
  db.checkpoint(next.ticket)
  const appendMs=performance.now()-tick
  const logSize=fs.statSync(path.join(root,'conversations.sqlite-wal')).size
  assert.ok(logSize<first.raw_bytes/4)
  assert.equal(db.search('实验会话第8189条')[0].row,entry.row)
  assert.equal(db.search('追加标记轻量写入')[0].id,id)
  db.checkin(next.ticket)
  assert.equal(db.verify().events,count+1)
  const copy=new SessionLab(root,db.backup())
  try {assert.equal(copy.verify().events,count+1)}finally{copy.close()}
  db.remove(db.previewDelete([id]))
  const empty=db.compact()
  assert.equal(empty.events,0)
  console.log(JSON.stringify({raw:first.raw_bytes,db:before.databaseBytes,walForOneAppend:logSize,empty:empty.databaseBytes,initialMs:Math.round(imported-start),singleSearchMs:+searchMs.toFixed(1),checkpointMs:Math.round(appendMs)}))
})
