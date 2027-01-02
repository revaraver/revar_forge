'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { DatabaseSync } = require('node:sqlite')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const schedules = require('./schedule.cjs')
const { wakeSchedule } = require('./forge-schedule.mjs')
const now = Date.parse('2027-01-01T00:00:00Z')
const create = { action:'create', origin:'origin', callId:'call', message:'检查状态', afterSeconds:1800 }
function setup(t, deliver, notify) {
  t.mock.timers.enable({ apis:['Date','setTimeout'], now })
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'forge-schedule-unit-'))
  let service, stopping = false
  const start = () => {
    service = schedules({dataDir,deliver,notify,isShuttingDown:()=>stopping})
    service.start()
  }
  start()
  t.after(()=>{ service.close(); fs.rmSync(dataDir,{recursive:true,force:true}) })
  return {start, close:()=>service.close(), stopping:value=>{stopping=value}, pending:()=>service.pending,
    dataDir, remove:sid=>service.removeSession(sid), state:()=>service.manage({action:'list'}), manage:params=>service.manage(params),
    request:(params,sid='a')=>service.request(sid,params), list:()=>service.request('a',{action:'list'}).tasks,
    tick:async ms=>{t.mock.timers.tick(ms); await new Promise(resolve=>setImmediate(resolve))}}
}

test('半小时后只投递一次，重复回执、查询和取消按当前会话隔离',async t=>{
  const sent = []
  const s = setup(t,async (task,begin)=>{if (begin()) sent.push(task); return {accepted:true}})
  const first = s.request(create)
  assert.equal(first.at,'2027-01-01T00:30:00.000Z')
  assert.deepEqual(s.request(create),first)
  assert.deepEqual(s.list(),[first])
  assert.deepEqual(s.request({action:'list'},'b').tasks,[])
  assert.throws(()=>s.request({action:'cancel',id:first.id},'b'))
  const second = s.request({...create,callId:'other',afterSeconds:1})
  assert.equal(s.request({action:'cancel',id:second.id}).cancelled,true)
  await s.tick(1799999)
  assert.equal(sent.length,0)
  await s.tick(1)
  assert.equal(sent.length,1)
  assert.equal(sent[0].sid,'a')
  assert.equal(s.pending(),false)
  s.close(); s.start(); await s.tick(1000)
  assert.equal(sent.length,1)
  assert.deepEqual(s.list(),[])
})

test('重启后周期任务错过多次只补一次，保留原时刻，取消后不再唤醒',async t=>{
  let calls=0
  const s = setup(t,async (_task,begin)=>{assert(begin()); calls++; return {accepted:true}})
  const task = s.request({...create,afterSeconds:undefined,at:'2027-01-01T08:01:00+08:00',everySeconds:60})
  s.close(); await s.tick(275000); s.start(); await s.tick(1)
  assert.equal(calls,1)
  assert.equal(s.list()[0].at,'2027-01-01T00:05:00.000Z')
  await s.tick(24999)
  assert.equal(calls,2)
  s.request({action:'cancel',id:task.id}); await s.tick(60000)
  assert.equal(calls,2)
})

test('退出时不派发，原会话忙时顺延，恢复期间仍可撤销',async t=>{
  const gate=Promise.withResolvers()
  let count=0, fired=false
  const s=setup(t,async (_task,begin)=>{
    if (++count===1) return {busy:true}
    await gate.promise
    fired=begin()
    return {accepted:fired}
  })
  const task=s.request({...create,afterSeconds:1})
  s.stopping(true); await s.tick(1000); assert.equal(count,0)
  s.stopping(false); await s.tick(2000); assert.equal(count,1)
  await s.tick(2000); assert.equal(count,2)
  s.request({action:'cancel',id:task.id}); gate.resolve(); await s.tick(1)
  assert.equal(fired,false); assert.equal(s.pending(),false)
})

test('拒绝无效时间，找不到原分支时可查询并取消，停止后台空转',async t=>{
  const s=setup(t,async()=>({error:'原分支已切换'}))
  for(const params of [{afterSeconds:0},{everySeconds:1},{afterSeconds:1.5},{message:''},{at:'2027-03-01T12:00'},
    {afterSeconds:undefined,at:'2027-02-29T12:00'},{afterSeconds:null,at:'2025-01-01T01:01Z'}]) assert.throws(()=>s.request({...create,...params}))
  const task=s.request({...create,afterSeconds:1})
  await s.tick(1000); assert.equal(s.pending(),false)
  assert.match(s.list()[0].error,/分支/)
  s.request({action:'cancel',id:task.id})
  assert.deepEqual(s.list(),[])
})

const manual = {action:'create',sid:'a',origin:'branch',message:'检查',due:now+10000,everySeconds:null}
const edit = ({id,revision},action,params)=>({id,revision,action,...params})

test('旧库保留去重标识和错误，原分支恢复后可重试并留下回执',async t=>{
  const sent=[]
  const s=setup(t,async(task,begin)=>{if(begin()) sent.push(task); return {accepted:true}})
  s.close()
  const db=new DatabaseSync(path.join(s.dataDir,'schedules.sqlite'))
  try {
    db.exec(`CREATE TABLE schedules (
      id TEXT PRIMARY KEY, sid TEXT NOT NULL, origin TEXT NOT NULL, callId TEXT NOT NULL,
      message TEXT NOT NULL, due INTEGER NOT NULL, everySeconds INTEGER, error TEXT,
      UNIQUE(sid,origin,callId))`)
    const add=db.prepare('INSERT INTO schedules VALUES(?,?,?,?,?,?,?,?)')
    add.run('failed','a','origin','call','失败',now-1,null,'原分支已切换')
    add.run('live','b','original','other','原任务',now+1000,null,null)
  } finally { db.close() }
  s.start(); await s.tick(1000)
  assert.deepEqual(sent.map(x=>x.id),['live'])
  assert.equal(s.request(create).id,'failed')
  const [failed]=s.state().tasks
  assert(failed.paused && failed.error)
  s.manage(edit(failed,'resume')); await s.tick(1)
  assert.deepEqual(sent.map(x=>x.origin),['original','origin'])
  s.close(); s.start()
  assert.deepEqual(s.state().tasks,[])
  assert.deepEqual(s.state().history.map(x=>x.id),['failed','live'])
})

test('手动创建和修改校验时间、内容和来源，陈旧操作不能覆盖编辑',async t=>{
  const sent=[], changes=[]
  const s=setup(t,async(task,begin)=>{if(begin()) sent.push(task); return {accepted:true}},()=>changes.push(s.state().tasks[0]?.sending))
  for (const params of [{sid:''},{origin:1},{origin:' '},{message:' '},{message:'长'.repeat(16001)},
    {due:now},{due:now+0.5},{due:Infinity},{everySeconds:59},{everySeconds:60.5}]) {
    assert.throws(()=>s.manage({...manual,...params}))
  }
  const [task]=s.manage({...manual,callId:'manual'}).tasks
  assert.equal(s.manage({...manual,callId:'manual'}).tasks[0].id,task.id)
  assert(!('origin' in task) && !('callId' in task))
  const update=edit(task,'update',{message:' 新内容 ',due:now+20000,everySeconds:120,origin:'other'})
  assert.throws(()=>s.manage({...update,sid:'b'}),/原会话/)
  const [edited]=s.manage(update).tasks
  assert.equal(edited.message,'新内容')
  assert.throws(()=>s.manage(edit(task,'cancel')),/已变更/)
  assert.throws(()=>s.manage({action:'run',id:task.id}),/已变更/)
  await s.tick(10000); assert.equal(sent.length,0)
  await s.tick(10000)
  assert.deepEqual(sent,[{id:task.id,sid:'a',origin:'branch',message:'新内容',due:now+20000,everySeconds:120,runNow:false}])
  assert.deepEqual(changes,[false,false,true,false])
  assert.throws(()=>s.manage(edit(edited,'pause')),/已变更/)
})

test('跨重启全部暂停保留单项暂停，期间新增任务在恢复后补投',async t=>{
  const sent=[]
  const s=setup(t,async(task,begin)=>{if(begin()) sent.push(task.id); return {accepted:true}})
  const [first]=s.manage(manual).tasks
  const [paused]=s.manage(edit(first,'pause')).tasks
  assert.throws(()=>s.manage(edit(paused,'run')),/恢复/)
  s.manage({action:'pauseAll'})
  const second=s.request({...create,afterSeconds:1})
  assert.equal(second.paused,true)
  assert.deepEqual(s.manage({action:'upcoming'}).tasks,[])
  s.close(); await s.tick(20000); s.start()
  assert(s.state().paused); assert(!s.pending())
  assert.throws(()=>s.manage(edit(s.state().tasks[0],'run')),/恢复/)
  s.manage({action:'resumeAll'}); await s.tick(1)
  assert.deepEqual(sent,[second.id]); assert(!s.pending())
  s.manage(edit(paused,'resume')); await s.tick(1)
  assert.deepEqual(sent,[second.id,first.id])
})

test('提前执行遇忙和重启仍只投原周期一次，下一期沿用原时刻',async t=>{
  const sent=[]
  let oldBegin
  const s=setup(t,async(task,begin)=>{
    if (!oldBegin) {oldBegin=begin; return {busy:true}}
    if (begin()) sent.push(task)
    return {accepted:true}
  })
  const [task]=s.manage({...manual,everySeconds:60}).tasks
  const [early]=s.manage(edit(task,'run')).tasks
  assert(early.runNow)
  assert.deepEqual(s.manage({action:'upcoming'}).tasks,[{sid:task.sid,due:task.due,runNow:true}])
  assert.throws(()=>s.manage(edit(early,'run')),/本期/)
  await s.tick(1); assert(!oldBegin())
  s.close(); s.start(); await s.tick(1)
  assert.deepEqual(sent.map(x=>[x.due,x.runNow]),[[manual.due,true]])
  const [next]=s.state().tasks
  assert.equal(next.due,manual.due+60000); assert.equal(next.runNow,false)
  assert.deepEqual(s.manage({action:'upcoming'}).tasks,[{sid:task.sid,due:next.due,runNow:false}])
  await s.tick(9998); assert.equal(sent.length,1)
  await s.tick(60000)
  assert.deepEqual(sent.map(x=>x.due),[manual.due,next.due])
})

test('临时回执丢失会记录失败，重试沿用本期去重标识',async t=>{
  const sent=[]
  const s=setup(t,async(task,begin)=>{
    if (begin()) sent.push([task.id,task.due])
    if (sent.length===1) throw Error('连接断开')
    return {accepted:true}
  })
  s.manage(manual); await s.tick(10000)
  const {tasks,history}=s.state()
  assert(!tasks[0].paused && !tasks[0].sending)
  assert.match(history[0].error,/连接断开/)
  await s.tick(30000)
  assert.deepEqual(sent,[ [tasks[0].id,manual.due], [tasks[0].id,manual.due] ])
  assert.deepEqual(s.state().history.map(x=>x.status),['delivered','error'])
  assert(!s.pending())
})

test('准备中编辑使迟到的投递无效，发送中全部暂停与恢复不会重入',async t=>{
  const preparing=Promise.withResolvers(), admitted=Promise.withResolvers()
  let calls=0, stale
  const s=setup(t,async(_task,begin)=>{
    if (++calls===1) {await preparing.promise; stale=begin(); return {error:'迟到的错误'}}
    if (begin()) await admitted.promise
    return {accepted:true}
  })
  const [task]=s.manage(manual).tasks
  await s.tick(10000)
  const [edited]=s.manage(edit(task,'update',{message:'改后',due:now+11000,everySeconds:60})).tasks
  preparing.resolve(); await s.tick(1000)
  assert.equal(stale,false); assert(s.state().tasks[0].sending)
  for (const action of ['pause','run','cancel']) assert.throws(()=>s.manage(edit(edited,action)),/正在投递/)
  s.manage({action:'pauseAll'}); s.manage({action:'resumeAll'}); await s.tick(1)
  assert.equal(calls,2)
  s.manage({action:'pauseAll'}); admitted.resolve(); await s.tick(1)
  assert(!s.pending()); assert(!s.state().tasks[0].sending)
  assert.deepEqual(s.state().history.map(x=>x.message),['改后'])
  await s.tick(60000); assert.equal(calls,2)
  s.manage({action:'resumeAll'}); await s.tick(1)
  assert.equal(calls,3)
})

test('失败暂停并记入历史，编辑保留暂停，删除会话使在途回执失效并清除历史',async t=>{
  const gate=Promise.withResolvers()
  let calls=0
  const s=setup(t,async(_task,begin)=>{
    if (++calls===1) return {error:'原分支已切换'}
    if (begin()) await gate.promise
    return {accepted:true}
  })
  s.manage(manual); await s.tick(10000)
  const [failed]=s.state().tasks
  assert(failed.paused); assert.equal(s.state().history[0].error,failed.error)
  assert.equal(s.state().history[0].status,'error')
  const [fixed]=s.manage(edit(failed,'update',{message:'修复',due:now+12000,everySeconds:null})).tasks
  assert(fixed.paused && !fixed.error); assert(!s.pending())
  s.manage(edit(fixed,'resume')); await s.tick(2000)
  assert(s.state().tasks[0].sending)
  const other=s.request(create,'b')
  s.remove('a'); gate.resolve(); await s.tick(1)
  s.close(); s.start()
  assert.deepEqual(s.state().history,[])
  assert.deepEqual(s.state().tasks.map(x=>x.id),[other.id])
  const result=s.manage(edit(s.state().tasks[0],'cancel'))
  assert.deepEqual(result.history.map(x=>[x.sid,x.status]),[['b','cancelled']])
  s.remove('b'); assert.deepEqual(s.state().history,[])
})

test('同毫秒批量取消只保留最近一百条摘要',t=>{
  const s=setup(t)
  for (let n=0;n<102;n++) {
    const {id}=s.request({...create,message:`${n} ${'字'.repeat(300)}`})
    s.request({action:'cancel',id})
  }
  const {history}=s.state()
  assert.deepEqual(history.map(x=>parseInt(x.message)),Array.from({length:100},(_,i)=>101-i))
  assert(history.every(x=>x.message.length<300))
})

test('只在原分支唤醒，同次投递回执遗失也不会重播，下一期正常投递',async()=>{
  const branch=[{id:'original'}], deliveries=[]
  const pi={async sendMessage(message,opts){branch.push({message}); deliveries.push(opts)}}
  const ctx={isIdle:()=>true,hasPendingMessages:()=>false,sessionManager:{getBranch:()=>branch}}
  const task={origin:'original',id:'abc',due:now,message:'检查',everySeconds:60}
  const wake=(params={})=>wakeSchedule(pi,ctx,{...task,...params})
  assert((await wake({origin:'old'})).error)
  ctx.isIdle=()=>false
  assert((await wake()).busy)
  ctx.isIdle=()=>true
  ctx.hasPendingMessages=()=>true
  assert((await wake()).busy)
  ctx.hasPendingMessages=()=>false
  await wake(); await wake(); assert.equal(deliveries.length,1)
  assert.deepEqual(deliveries[0],{deliverAs:'followUp',triggerTurn:true})
  assert.equal(branch[1].message.attribution,'agent')
  await wake({due:now+60000});assert.equal(deliveries.length,2)
})
