// Offline integration check. The OpenAI completions endpoint is simulated while
// OMP and the forge worker bridge run for real in a disposable profile.
'use strict'
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const http = require('node:http'), assert = require('node:assert/strict')
const {once} = require('node:events')
const {randomUUID} = require('node:crypto')

const exe = process.env.FORGE_OMP || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'omp', 'omp.exe')
const PART = 'RECOVERY_PART_A_7351'
const TAIL = 'RECOVERY_PART_B_9146'
const FOLLOW = 'RECOVERY_FOLLOWUP_4280'
const NEW = 'RECOVERY_NEW_MESSAGE_6027'
const ERROR = {message:'krill_pr: connection lost mid-reply (unexpected EOF)',type:'server_error',code:'server_error'}
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
const textOf = content => Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text || '').join('') : typeof content === 'string' ? content : ''
const messageText = message => textOf(message?.content)

function waitFrame(events, predicate, start, timeout=60000) {
  return new Promise((resolve, reject) => {
    let timer
    const listener = item => {
      if (item.seq < start || !predicate(item)) return
      cleanup()
      resolve(item.event)
    }
    const cleanup = () => { clearTimeout(timer); events.listeners.delete(listener) }
    events.listeners.add(listener)
    timer = setTimeout(() => { cleanup(); reject(new Error('等待 OMP 事件超时 '+events.items.slice(-10).map(i=>i.event.frame?.type||i.event.error||i.event.type).join(','))) }, timeout)
    for (const item of events.items) listener(item)
  })
}

function writeChunk(res, common, delta, finish_reason=null) {
  res.write(`data: ${JSON.stringify({...common,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})}\n\n`)
}
function writeDone(res, common) {
  writeChunk(res, common, {}, 'stop')
  res.end('data: [DONE]\n\n')
}
function streamFailure(res, common) {
  res.writeHead(200, {'Content-Type':'text/event-stream'})
  writeChunk(res, common, {role:'assistant',content:PART})
  res.write(`data: ${JSON.stringify({error:ERROR})}\n\n`)
  res.end()
}
function streamSuccess(res, common, content) {
  res.writeHead(200, {'Content-Type':'text/event-stream'})
  writeChunk(res, common, {role:'assistant',content})
  writeDone(res, common)
}
async function streamUntilAbort(req, res, common) {
  res.writeHead(200, {'Content-Type':'text/event-stream'})
  writeChunk(res, common, {role:'assistant',content:PART})
  await new Promise(resolve => {
    const timer = setTimeout(() => { if (!res.writableEnded) writeDone(res, common); resolve() }, 10000)
    res.once('close', () => { clearTimeout(timer); resolve() })
  })
}

async function test() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-recovery-'))
  const dataDir = path.join(base, 'data'), agent = path.join(base, '.omp', 'agent'), cwd = path.join(base, 'project')
  for (const dir of [dataDir, agent, cwd]) fs.mkdirSync(dir, {recursive:true})
  let scenario = null
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(404); res.end(); return }
    try {
      let input = ''
      for await (const chunk of req) input += chunk
      const body = JSON.parse(input)
      const record = {body, number: scenario.requests.length + 1}
      scenario.requests.push(record)
      const common = {id:`chatcmpl-recovery-${record.number}`,model:'demo',created:Math.floor(Date.now()/1000)}
      if (scenario.kind === 'success') {
        if (record.number === 1) { scenario.errors.push({...ERROR}); streamFailure(res, common); return }
        if (JSON.stringify(body.messages).includes('RECOVERY_FOLLOWUP')) { streamSuccess(res, common, FOLLOW); return }
        streamSuccess(res, common, TAIL)
        return
      }
      if (scenario.kind === 'persistent') { scenario.errors.push({...ERROR}); streamFailure(res, common); return }
      if (scenario.kind === 'abort') { await streamUntilAbort(req, res, common); return }
      if (scenario.kind === 'new-message') {
        if (record.number === 1) { scenario.errors.push({...ERROR}); streamFailure(res, common); return }
        streamSuccess(res, common, NEW)
        return
      }
      throw new Error('unknown recovery smoke scenario')
    } catch (error) {
      scenario.failure ||= error
      if (!res.headersSent) res.writeHead(500, {'Content-Type':'application/json'})
      res.end(JSON.stringify({error:{message:error.message}}))
    }
  })
  const env = {...process.env,HOME:base,USERPROFILE:base,PI_CONFIG_DIR:'.omp',PI_CODING_AGENT_DIR:agent,
    ANTIGRAVITY_GEMINI_DIR:path.join(base,'.gemini'),FORGE_NODE:process.execPath,FORGE_DATA:dataDir,FORGE_OMP:exe,NODE_OPTIONS:'',NO_PROXY:'127.0.0.1,localhost'}
  for (const key of ['ELECTRON_RUN_AS_NODE','PI_TERMINAL_OWNER_PID','WT_SESSION','WT_PROFILE_ID','FORGE_JOB_PIPE','FORGE_CHANGES_PIPE']) delete env[key]
  Object.assign(process.env, env)
  fs.writeFileSync(path.join(agent, 'config.yml'), JSON.stringify({modelRoles:{default:'demo-local/demo'},compaction:{enabled:false,idleEnabled:false,asyncEnabled:false},retry:{enabled:false}}))
  const events = {items:[],listeners:new Set(),seq:0}
  const bridge = require('./omp.cjs')({ompPath:exe,dataDir,modes:new Map(),broadcast:event => {
    const item = {seq:events.seq++,event}
    events.items.push(item)
    for (const listener of events.listeners) listener(item)
  }})
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    fs.writeFileSync(path.join(agent, 'models.yml'), JSON.stringify({providers:{'demo-local':{api:'openai-completions',apiKey:'offline',
      baseUrl:`http://127.0.0.1:${server.address().port}/v1`,models:[{id:'demo',name:'Demo',contextWindow:128000,maxTokens:32768,input:['text'],reasoning:false}]}}}))
    const defaults = bridge.recoverySettings({})
    assert.equal(defaults.enabled, true)
    assert.equal(defaults.attempts, 3)
    bridge.recoverySettings({save:{...defaults,delaySec:1}})

    async function worker(kind, run) {
      scenario = {kind,requests:[],errors:[],failure:null}
      const id = randomUUID()
      const start = events.seq
      await bridge.connect({id,cwd})
      await bridge.rpc({id,cmd:{type:'set_session_name',name:'离线恢复测试'}})
      try { await run(id, start) } finally { await bridge.release({id}) }
      if (scenario.failure) throw scenario.failure
      assert.deepEqual(scenario.errors, kind === 'abort' ? [] : scenario.errors.map(() => ERROR))
      return scenario
    }
    const prompt = (id, message) => bridge.rpc({id,cmd:{type:'prompt',message}})
    const settled = (start, minimumRequests) => waitFrame(events, item => item.event.frame?.type === 'session_settled' && scenario.requests.length >= minimumRequests, start)

    await worker('success', async (id, start) => {
      const accepted = prompt(id, '开始恢复测试')
      await accepted
      await waitFrame(events, item => item.event.frame?.type === 'forge_recovery' && item.event.frame.state?.message?.includes('连接中断'), start)
      await waitFrame(events, item => item.event.frame?.type === 'message_end' && item.event.frame.message?.role === 'assistant' && item.event.frame.message.stopReason === 'stop' && scenario.requests.length >= 2, start)
      await settled(start, 2)
      assert.equal(scenario.requests.length, 2)
      assert.equal(JSON.stringify(scenario.requests[1].body.messages).split(PART).length-1,1)
      const messages = (await bridge.rpc({id,cmd:{type:'get_messages'}})).messages
      const recovered = messages.filter(message => message.role === 'assistant').map(messageText).join('')
      assert.equal(recovered.split(PART).length - 1, 1)
      assert.equal(recovered.split(TAIL).length - 1, 1)
      const followStart = events.seq
      await prompt(id, 'RECOVERY_FOLLOWUP')
      await waitFrame(events, item => item.event.frame?.type === 'message_end' && item.event.frame.message?.role === 'assistant' && item.event.frame.message.stopReason === 'stop' && scenario.requests.length >= 3, followStart)
      await settled(followStart, 3)
      const follow = scenario.requests.at(-1).body.messages
      const assistantContext = follow.filter(message => message.role === 'assistant').map(messageText).join('')
      assert.equal(assistantContext.split(PART).length - 1, 1)
      assert.equal(assistantContext.split(TAIL).length - 1, 1)
      assert.equal(assistantContext.split(FOLLOW).length - 1, 0)
      assert.equal((await bridge.rpc({id,cmd:{type:'get_messages'}})).messages.filter(message => message.role === 'assistant').map(messageText).join('').split(PART).length - 1, 1)
    })

    await worker('persistent', async (id, start) => {
      await prompt(id, '持续断流测试')
      await waitFrame(events, item => item.event.frame?.type === 'forge_recovery' && item.event.frame.state?.message?.includes('用尽'), start, 45000)
      assert(scenario.requests.length >= 2 && scenario.requests.length <= 4, `recovery made ${scenario.requests.length} requests`)
      assert.equal(scenario.errors.length, scenario.requests.length)
    })

    await worker('abort', async (id, start) => {
      await prompt(id, '主动停止测试')
      await waitFrame(events, item => item.event.frame?.type === 'message_update' && item.event.frame.message?.role === 'assistant', start)
      await bridge.rpc({id,cmd:{type:'abort'}})
      await waitFrame(events, item => item.event.frame?.type === 'message_end' && item.event.frame.message?.role === 'assistant' && item.event.frame.message.stopReason === 'aborted', start)
      await settled(start, 1)
      assert.equal(scenario.requests.length, 1)
      assert(!events.items.some(item => item.seq >= start && item.event.frame?.type === 'forge_recovery' && item.event.frame.state))
    })

    await worker('new-message', async (id, start) => {
      await prompt(id, '新消息取消恢复测试')
      await waitFrame(events, item => item.event.frame?.type === 'forge_recovery' && item.event.frame.state?.message?.includes('连接中断'), start)
      const newStart = events.seq
      await prompt(id, 'RECOVERY_NEW_MESSAGE_6027')
      await waitFrame(events, item => item.event.frame?.type === 'message_end' && item.event.frame.message?.role === 'assistant' && item.event.frame.message.stopReason === 'stop' && scenario.requests.length >= 2, newStart)
      await settled(newStart, 2)
      await wait(2500)
      assert.equal(scenario.requests.length, 2)
      assert(!scenario.requests.slice(1).some(request => JSON.stringify(request.body.messages).includes('[forge-resume:v1:')))
    })
    console.log('recovery OK: resumed partial SSE output, bounded failures, abort, and new-message cancellation')
  } finally {
    for (const worker of await bridge.workers()) await bridge.release({id:worker.id}).catch(() => {})
    await new Promise(resolve => server.close(resolve))
    await fs.promises.rm(base, {recursive:true,force:true,maxRetries:8,retryDelay:200})
  }
}
test().catch(error => { console.error(error); process.exitCode = 1 })
