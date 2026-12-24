'use strict'
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const {once} = require('node:events'), {randomUUID} = require('node:crypto')
const {setTimeout:delay} = require('node:timers/promises'), assert = require('node:assert/strict')
process.env.FORGE_OMP = path.resolve(__dirname, '../.forge-runtime-standalone/runtime/omp/fomp.exe')
const {profile, respond, text, tools, call} = require('./fuse-smoke.cjs')
async function run() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-child-queue-'))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data'), id = randomUUID()
  const updates = [], batches = [], gate = Promise.withResolvers()
  let bridge, started, error, dispatched, count = 0
  const server = require('node:http').createServer(async (req,res)=>{
    if(req.method !== 'POST')return res.writeHead(404).end()
    try {
      let raw = ''; for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      if (!body.tools?.length) return respond(res,body,text('Title'))
      assert(++count < 12,'request loop')
      if (!dispatched) {
        dispatched = true
        return respond(res,body,tools(call('call_child','task',{context:'Offline.',tasks:[{name:'QueueProbe',task:'CHILD_QUEUE_FIXTURE',solutionSpace:'Answer only.'}]})))
      }
      const users = body.messages.filter(m=>m.role==='user').map(m=>JSON.stringify(m.content)).join(' ')
      if (!users.includes('CHILD_QUEUE_FIXTURE')) return respond(res,body,text('Parent response'))
      batches.push(users.match(/INPUT_[A-Z]+/g) || [])
      if (!started) {
        started = true
        await gate.promise
        return respond(res,body,tools(call('list_files','glob',{pattern:'*.txt'})))
      }
      return respond(res,body,text('Child complete'))
    } catch(e) { error = e; res.writeHead(400).end() }
  })
  async function until(condition) {
    const until = Date.now()+15000
    while(!await condition()) {
      if(error) throw error
      if(Date.now()>until)throw Error('Timeout '+JSON.stringify({count,batches,updates}))
      await delay(30)
    }
  }
  function broadcast({frame}) {
    const e = frame?.payload?.event
    if (e?.type === 'queue_update') updates.push([e.steering,e.followUp])
  }
  try {
    server.listen(0,'127.0.0.1'); await once(server,'listening')
    profile(base,cwd,dataDir,server.address().port)
    Object.assign(process.env,{FORGE_PRIVATE_ROOT:base,APPDATA:base,LOCALAPPDATA:base,TEMP:base,TMP:base,HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
    const ompPath = process.env.FORGE_OMP
    bridge = require('./omp.cjs')({broadcast,ompPath,dataDir,modes:new Map()})
    await bridge.connect({id,cwd})
    const rpc = (type,params)=>bridge.rpc({id,cmd:{type,...params}})
    await rpc('set_subagent_subscription',{level:'events'})
    await rpc('prompt',{message:'Delegate this test.'})
    await until(()=>started)
    const [{id:subagentId}] = (await rpc('get_subagents')).subagents
    const queue = (action,message,which)=>rpc('forge_subagent_queue',{action,message,queue:which,subagentId})
    await assert.rejects(rpc('forge_subagent_queue',{subagentId:'Main',action:'steer',message:'INVALID'}),/不在当前会话/)
    assert.deepEqual(await queue('state'),{steering:[],followUp:[]})
    assert.deepEqual((await queue('followUp','INPUT_REMOVE')).followUp,['INPUT_REMOVE'])
    assert.equal((await queue('remove','INPUT_REMOVE','followUp')).removed,true)
    assert.equal((await queue('remove','INPUT_REMOVE','followUp')).removed,false)
    await queue('followUp','INPUT_LATER')
    await queue('followUp','INPUT_PROMOTE')
    assert.equal((await queue('promote','INPUT_PROMOTE')).promoted,true)
    await queue('steer','INPUT_NOW')
    assert.deepEqual(await queue('state'),{steering:['INPUT_PROMOTE','INPUT_NOW'],followUp:['INPUT_LATER']})
    gate.resolve()
    await until(async()=>!(await bridge.workers()).some(w=>w.busy))
    assert.ok(updates.some(([s,f])=>s.length===2&&f.length===1),'missing queue event')
    assert.deepEqual(updates.at(-1),[[],[]])
    const {messages} = await rpc('get_subagent_messages',{subagentId,fromByte:0})
    const received = messages.filter(m=>m.role==='user').flatMap(m=>JSON.stringify(m.content).match(/INPUT_[A-Z]+/g)||[])
    assert.deepEqual(received,['INPUT_PROMOTE','INPUT_NOW','INPUT_LATER'])
    assert.ok(batches.some(b=>b.includes('INPUT_NOW')&&!b.includes('INPUT_LATER')))
    await assert.rejects(queue('steer','INPUT_REJECT'),/不在当前会话|已结束/)
    assert.ifError(error)
    console.log('Child native queue OK', JSON.stringify({batches,received,events:updates.length}))
  } finally {
    gate.resolve()
    try { for(const w of bridge?.shutdownWorkers()||[])await bridge.release({id:w.id,expected:w,interrupt:true}) }
    finally {server.close();server.closeAllConnections();process.chdir(original);await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:200})}
  }
}
run().catch(e=>{console.error(e);process.exitCode=1})
