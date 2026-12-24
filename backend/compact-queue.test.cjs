'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const CompactQueue = require('./compact-queue.cjs')
const tick = () => new Promise(resolve=>setImmediate(resolve))
function setup() {
  const sent=[],events=[]
  const worker = {sid:'here',compacting:true,encode(){},recovery:{observe(){}},notify(){},emit:e=>events.push(e),send:async cmd=>sent.push(cmd)}
  const queue = new CompactQueue(worker)
  queue.state({sessionId:'here',queuedMessages:{steering:[],followUp:[]}})
  const prompt = (message,streamingBehavior='followUp',images)=>queue.intercept({type:'prompt',message,streamingBehavior,images})
  return {queue,worker,sent,prompt,events}
}
test('压缩队列保留图片、原生消息与顺序，重复结束事件不重发',async()=>{
  const {queue,worker,sent,prompt}=setup()
  const images=[{type:'image',data:'test'}]
  queue.native.followUp.push('old')
  prompt('later');prompt('promote','followUp',images);prompt('first','steer');prompt('edit','followUp',images)
  assert.deepEqual(queue.intercept({type:'remove_queued_message',queue:'followUp',message:'edit'}),{removed:true,images})
  assert.throws(()=>queue.intercept({type:'promote_queued_message',message:'old'}),/已经交给 OMP/)
  assert.throws(()=>queue.intercept({type:'remove_queued_message',queue:'followUp',message:'old'}),/已经交给 OMP/)
  assert.deepEqual(queue.intercept({type:'promote_queued_message',message:'gone'}),{promoted:false})
  assert(queue.intercept({type:'promote_queued_message',message:'promote'}).promoted)
  assert.deepEqual(queue.current().queuedMessages,{steering:['first','promote'],followUp:['old','later']})
  queue.flush();await tick();assert.equal(sent.length,0)
  worker.compacting=false;queue.flush();queue.flush();await tick()
  assert.deepEqual(sent.map(p=>p.message),['first','promote','later'])
  assert.equal(sent[1].streamingBehavior,'steer');assert.deepEqual(sent[1].images,images)
  assert.equal(queue.busy,false)
})
test('停止压缩仅撤回停止前的消息，不误投递或清除新输入',async()=>{
  const {queue,worker,sent,prompt}=setup()
  prompt('before');prompt('guide','steer')
  const gate=Promise.withResolvers(), stopped=queue.abort(()=>gate.promise)
  worker.compacting=false;queue.flush();prompt('after')
  gate.resolve({steering:[],followUp:[]})
  const restored=await stopped
  assert.equal(restored.steering[0].text,'guide');assert.equal(restored.followUp[0].text,'before')
  await tick();assert.deepEqual(sent.map(p=>p.message),['after'])
})
test('Fuse 指令不混入用户草稿，停止二级后不启动排队任务',async()=>{
  const {queue,worker,sent,prompt}=setup()
  assert.throws(()=>queue.intercept({type:'prompt',message:'internal'},'fuse'),/二级正在压缩/)
  assert.equal(queue.pending.length,0)
  prompt('stop')
  await queue.abort(async()=>undefined,false)
  worker.compacting=false;queue.flush();await tick()
  assert.deepEqual(sent,[]);assert.equal(queue.busy,false)
})
test('停止早于压缩准备事件时，仅中断这次手动压缩',async()=>{
  const {queue,worker}=setup(), stopped=[]
  worker.jobs={stopCompaction:async id=>stopped.push(id)}
  queue.manual++
  await queue.abort(async()=>{
    queue.interruptManual()
    queue.operation=1
    queue.operation=1
    return {steering:[],followUp:[]}
  })
  queue.operation=2
  assert.deepEqual(stopped,[1])
})
test('投递结果不明时保留消息供核对，不自动重放',async()=>{
  const {queue,worker,events,prompt}=setup()
  prompt('check');let attempts=0
  worker.send=async()=>{attempts++;throw Error('timeout')}
  worker.compacting=false;queue.flush();await tick();queue.flush();await tick()
  assert.equal(attempts,1);assert(events.some(e=>e.type==='notice'));assert.deepEqual(queue.snapshot().followUp,['check'])
  assert(queue.intercept({type:'remove_queued_message',queue:'followUp',message:'check'}).removed)
  assert.equal(queue.busy,false)
})
