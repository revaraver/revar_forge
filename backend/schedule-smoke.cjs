// node backend/schedule-smoke.cjs [--installed] — private daemon + FOMP, loopback model only.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), {once} = require('node:events')
const {randomUUID} = require('node:crypto'), {setTimeout:delay} = require('node:timers/promises')
const {privateProfile,openDaemon,until} = require('./empty-chat-smoke.cjs')
const {respond,text,tools,call:toolCall} = require('./fuse-smoke.cjs')

async function main() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-schedule-'))
  const cwd = path.join(base,'project'), data = path.join(base,'data'), sid = randomUUID()
  const followUp = `继续聊 ${randomUUID()}`, answer = `CONTINUED_${randomUUID()}`
  const personal = 'SCHEDULE_PERSONAL_RULE', scoped = 'SCHEDULE_GLOBAL_RULE'
  const contains = (m,value)=>JSON.stringify(m.content ?? '').includes(value)
  const replied = (m,value)=>m.role==='assistant' && contains(m,value)
  let daemon, round, step, modelError, deadline

  async function model(body,res) {
    assert.equal(body.model,'demo-root')
    const last = body.messages.at(-1)
    if (step==='create') {
      assert.equal(last.role,'user')
      assert(contains(last,round.prompt))
      assert(body.tools?.some(t=>t.function?.name==='forge_schedule'),'Missing native forge_schedule tool')
      step = 'receipt'
      round.earliest = Date.now()+round.afterSeconds*1000
      return tools(toolCall(round.name,'forge_schedule',{action:'create',message:round.message,afterSeconds:round.afterSeconds}))
    }
    if (step==='receipt') {
      assert.equal(last.role,'tool')
      assert.equal(last.tool_call_id,round.name)
      const receipt = JSON.parse(last.content)
      assert(!receipt.error && receipt.id,`Invalid create receipt: ${last.content}`)
      if (round.name==='restart') step = 'restart'
      else {
        step = 'holding final reply'
        await delay(2500)
        assert(!res.destroyed,'Timer interrupted the in-flight model request')
        step = 'wake'
      }
      return text(round.ack)
    }
    if (step==='manage') {
      step='manage-created'
      return tools(toolCall('temporary','forge_schedule',{action:'create',message:'不应再次唤醒',afterSeconds:1800,everySeconds:3600}))
    }
    if (step==='manage-created') {
      round.id=JSON.parse(last.content).id
      assert(round.id)
      step='list'
      return tools(toolCall('query','forge_schedule',{action:'list'}))
    }
    if (step==='list') {
      const {tasks}=JSON.parse(last.content)
      assert.equal(tasks.length,1)
      assert.equal(tasks[0].id,round.id)
      assert.equal(tasks[0].everySeconds,3600)
      step='cancel'
      return tools(toolCall('remove','forge_schedule',{action:'cancel',id:round.id}))
    }
    if (step==='cancel') {
      assert.deepEqual(JSON.parse(last.content),{id:round.id,cancelled:true})
      step='cancelled'
      return text('CANCELLED_OK')
    }
    if (step==='follow-up') {
      assert.equal(last.role,'user')
      assert(contains(last,followUp) && body.messages.some(m=>replied(m,round.reply)))
      step = 'done'
      return text(answer)
    }
    assert.equal(step,'wake',`Unexpected model request during ${step}`)
    assert(Date.now()>=round.earliest,'Timer fired early')
    assert(contains(last,round.message),'Missing task in latest model input')
    const system = body.messages.filter(m=>m.role==='system' || m.role==='developer')
      .flatMap(m=>typeof m.content==='string' ? m.content : m.content.map(c=>c.text)).join('\n')
    const history = JSON.stringify(body.messages.filter(m=>m.role!=='system' && m.role!=='developer'))
    for (const rule of [personal,scoped,'匹配技能先用 read 读取','先确认对象正确并实际查阅或试听','<forge-environment>']) {
      assert.equal(system.split(rule).length-1,1,`${round.name} wake: system count for ${rule}`)
      assert(!history.includes(rule),`${round.name} wake: ${rule} leaked into conversation`)
    }
    for (const name of ['forge_schedule','forge_chat']) assert(body.tools.some(t=>t.function?.name===name),`Wake missing ${name}`)
    assert(body.messages.some(m=>replied(m,round.ack)),'Wake preceded the original final reply')
    step = 'answered'
    return text(round.reply)
  }

  const server = http.createServer(async(req,res)=>{
    if (req.method!=='POST') return res.writeHead(404).end()
    try {
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      respond(res,body,await model(body,res))
    } catch (error) {
      modelError ??= error
      res.writeHead(400).end()
    }
  })
  async function start() {
    daemon = await openDaemon(data,()=>{})
    await daemon.call('titleSettings',{enabled:false,model:'demo-local/demo-root'})
  }
  // Bound individual requests too, since a stalled RPC would block the polling loop.
  async function call(method,params) {
    let timer
    const timeout = new Promise((_,reject)=>{
      timer = setTimeout(()=>reject(Error(`Timed out during ${round.name}: ${step} (${method})`)),deadline-Date.now())
    })
    try { return await Promise.race([daemon.call(method,params),timeout]) }
    finally { clearTimeout(timer) }
  }
  const rpc = (type,fields)=>call('rpc',{id:sid,cmd:{type,...fields}})
  async function settled(expected,reply) {
    let log
    await until(`${round.name}: ${expected}`,async()=>{
      if (modelError) throw modelError
      // After restart, wait for the unsolicited model request before querying the session.
      if (step!==expected) return false
      const worker = (await call('workers')).find(w=>w.sid===sid)
      if (!worker || worker.busy) return false
      assert.equal(worker.id,sid)
      const state = await rpc('get_state')
      assert.equal(state.sessionId,sid)
      if (!state.isSettled) return false
      log = (await rpc('get_messages')).messages
      return log.some(m=>replied(m,reply))
    },deadline-Date.now())
    return log
  }
  async function schedule(name,afterSeconds) {
    round = {name,afterSeconds,prompt:`设置定时 ${name}`,message:`核对任务 ${randomUUID()}`,
      ack:`CREATED_${name}`,reply:`AWAKE_${name}`}
    step = 'create'
    await rpc('prompt',{message:round.prompt})
    if (name==='restart') {
      await settled('restart',round.ack)
      const pipe = daemon.pipe
      await daemon.closeAndReclaim()
      step = 'wake'
      await start()
      assert.notEqual(daemon.pipe,pipe)
    }
    const log = await settled('answered',round.reply)
    const wakes = log.filter(m=>m.customType==='forge-schedule')
    assert.equal(wakes.length,name==='restart' ? 1 : 2,'Missing or duplicate schedule wake')
    const wake = wakes.at(-1), ack = log.findIndex(m=>replied(m,round.ack))
    assert(contains(wake,round.message),'Wrong task in forge-schedule content')
    assert.equal(log[ack]?.stopReason,'stop','Original turn did not finish normally')
    assert(ack<log.indexOf(wake) && log.indexOf(wake)<log.findIndex(m=>replied(m,round.reply)),
      'Expected final reply, scheduled message, then wake reply')
  }

  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    Object.assign(process.env,{APPDATA:base,LOCALAPPDATA:base,TMPDIR:base})
    privateProfile(base,cwd,data,server.address().port)
    fs.writeFileSync(path.join(base,'home','.omp','agent','APPEND_SYSTEM.md'),personal)
    fs.writeFileSync(path.join(data,'scopes.json'),JSON.stringify({global:{instructions:scoped},projects:{},sessions:{},templates:[]}))
    await start()
    assert.equal((await daemon.call('connect',{id:sid,cwd})).sid,sid)
    deadline = Date.now()+35000
    await schedule('restart',6)
    step = 'follow-up'
    await rpc('prompt',{message:followUp})
    await settled('done',answer)
    await schedule('busy',1)
    step='manage'
    await rpc('prompt',{message:'设置每小时执行，查询后取消'})
    await settled('cancelled','CANCELLED_OK')
    if (modelError) throw modelError
  } catch (error) { throw modelError || error }
  finally {
    try { await daemon?.close() }
    finally {
      server.close()
      server.closeAllConnections()
      process.chdir(original)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:200})
    }
  }
}
main().then(()=>console.log('Schedule smoke passed: archived restart wake, deferred busy wake, user follow-up, list and cancel'))
  .catch(error=>{console.error(error);process.exitCode=1})
