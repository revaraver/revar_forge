'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const {randomUUID}=require('node:crypto')
const {SessionLab}=require('./store.cjs')
const {withEngine}=require('./engine-fixture.cjs')

test('固定 fomp → SQLite → 独立快照 → 临时目录恢复，第二轮实际请求包含首轮问答',async()=>{
  const id=randomUUID(), project=randomUUID(), prompt=`星河记录_${randomUUID()}`
  let backup, reply, original, digest
  await withEngine(async({base,turn})=>{
    const db=new SessionLab(base)
    try {
      const lease=db.checkout(id,{create:true,project})
      const first=await turn({...lease,prompt})
      reply=first.reply
      original=fs.readFileSync(first.file)
      const result=db.checkin(lease.ticket)
      assert.equal(result.project,project)
      assert.ok(!fs.existsSync(lease.dir))
      assert.equal(db.search('星河记录')[0].id,id)
      assert.equal(db.search(reply)[0].id,id)
      digest=db.verify()
      backup=fs.readFileSync(path.join(base,db.backup()))
    } finally { db.close() }
  })
  // A fresh profile has no session list cache, profile database, cwd or prior JSONL.
  await withEngine(async({base,turn})=>{
    fs.writeFileSync(path.join(base,'conversations.sqlite'),backup,{flag:'wx'})
    const db=new SessionLab(base)
    try {
      assert.equal(db.verify().events,digest.events)
      const exact=db.checkout(id)
      assert.ok(original.equals(fs.readFileSync(path.join(exact.dir,fs.readdirSync(exact.dir)[0]))))
      db.checkin(exact.ticket)
      const lease=db.checkout(id,{overrideCwd:path.join(base,'work')})
      const next=`SECOND_${randomUUID()}`
      const second=await turn({...lease,prompt:next,onSettled(){
        db.checkpoint(lease.ticket)
        assert.equal(db.search(next)[0].id,id)
        assert.throws(()=>db.previewDelete([id]),/使用中/)
        assert.ok(fs.existsSync(lease.dir))
      }})
      assert.ok(second.query.includes(prompt) && second.query.includes(reply))
      db.checkin(lease.ticket)
      assert.equal(db.search(second.reply).length,1)
      assert.equal(db.search(reply).length,1)
      assert.equal(db.verify().chats,1)
    } finally { db.close() }
  })
})
