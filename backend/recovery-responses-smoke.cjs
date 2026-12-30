// node backend/recovery-responses-smoke.cjs — real FOMP and bridge, loopback Responses SSE only.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), {once} = require('node:events'), {randomUUID} = require('node:crypto')
const ompPath = process.env.FORGE_OMP ||= path.resolve(__dirname,'../revar_forge/runtime/omp/fomp.exe')
const {profile} = require('./fuse-smoke.cjs')
const model = 'codex/gpt-6.3-astra', marker = '[forge-resume:v1:'
const first = 'RESPONSES_TEXT_6192', second = 'RESPONSES_TOOLS_5248', follow = 'RESPONSES_FOLLOW_1837'
const prefix = '正文断点_5826', suffix = '接续正文_7491', done = '工具完成_3518'
const before = 'call_before', partial = 'call_unfinished', retry = 'call_regenerated'
const probes = ['BEFORE_RESULT_8261','AFTER_RESULT_7152']

function setup(base,cwd,dataDir,port) {
  for(const key of Object.keys(process.env)) {
    if(!/^(SystemRoot|SystemDrive|WINDIR|ComSpec|PATH|PATHEXT|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA)$/i.test(key)) delete process.env[key]
  }
  profile(base,cwd,dataDir,port,true)
  Object.assign(process.env,{FORGE_PRIVATE_ROOT:base,APPDATA:base,LOCALAPPDATA:base,TEMP:base,TMP:base,TMPDIR:base,
    XDG_CONFIG_HOME:base,XDG_CACHE_HOME:base,XDG_DATA_HOME:base,XDG_STATE_HOME:base,
    OMP_DAEMON_DIR:path.join(base,'daemon'),OMP_DAEMON_IDLE_GRACE_MS:'1000',
    HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
  const agent = process.env.PI_CODING_AGENT_DIR, file = path.join(agent,'config.yml')
  const config = JSON.parse(fs.readFileSync(file,'utf8'))
  for(const role of Object.keys(config.modelRoles)) config.modelRoles[role] = `demo-local/${model}`
  config.models = {offline:true}
  config.startup.checkUpdate = false
  config.update = {auto:false}
  config.marketplace = {autoUpdate:'off'}
  fs.writeFileSync(file,JSON.stringify(config))
  fs.writeFileSync(path.join(agent,'models.yml'),JSON.stringify({providers:{'demo-local':{
    api:'openai-responses',apiKey:'offline',baseUrl:`http://127.0.0.1:${port}/v1`,
    models:[{id:model,name:model,contextWindow:128000,maxTokens:32768,input:['text'],reasoning:false}]}}}))
}

function respond(res,{text,call,path:file,interrupt=false}) {
  const key = randomUUID(), response = {id:`resp_${key}`,object:'response',model,created_at:Math.floor(Date.now()/1000)}
  const item = call ? {id:`fc_${key}`,type:'function_call',call_id:call,name:'read',arguments:''}
    : {id:`msg_${key}`,type:'message',role:'assistant',content:[]}
  const index = {item_id:item.id,output_index:0}
  let sequence_number = 0
  function send(type,data) {
    res.write(`event: ${type}\ndata: ${JSON.stringify({type,sequence_number:sequence_number++,...data})}\n\n`)
  }
  res.writeHead(200,{'Content-Type':'text/event-stream','x-request-id':key})
  send('response.created',{response:{...response,status:'in_progress',output:[]}})
  send('response.output_item.added',{output_index:0,item:{...item,status:'in_progress'}})
  if(call) {
    item.arguments = JSON.stringify({path:file,i:'读取测试样本'})
    // The path is already usable if a partial JSON parser closes the unfinished string.
    send('response.function_call_arguments.delta',{...index,delta:interrupt?item.arguments.slice(0,-2):item.arguments})
    if(!interrupt) send('response.function_call_arguments.done',{...index,name:item.name,arguments:item.arguments})
  } else {
    const part = {type:'output_text',text,annotations:[]}
    index.content_index = 0
    send('response.content_part.added',{...index,part:{...part,text:''}})
    send('response.output_text.delta',{...index,delta:text})
    if(!interrupt) {
      send('response.output_text.done',{...index,text})
      send('response.content_part.done',{...index,part})
      item.content.push(part)
    }
  }
  if(interrupt) {
    send('error',{response_id:response.id,error:{type:'server_error',code:'server_error',param:null,message:`An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID ${key} in your message.`}})
    return res.end()
  }
  item.status = 'completed'
  send('response.output_item.done',{output_index:0,item})
  send('response.completed',{response:{...response,status:'completed',output:[item],usage:{input_tokens:20,output_tokens:10,total_tokens:30}}})
  res.end()
}

const content = m => typeof m.content==='string' ? m.content : m.content.map(part=>part.text || '').join('')
const assistantText = messages => messages.filter(m=>m.role==='assistant').map(content).join('')
function checkAutoAnswer(assistant,where) {
  for(const value of [prefix,suffix]) {
    assert.equal(assistant.split(value).length-1,1,`${where}: missing or duplicate assistant text ${value}`)
  }
  assert(assistant.indexOf(prefix)<assistant.indexOf(suffix),`${where}: continuation precedes interrupted text`)
}
function checkHistory(input,step) {
  const wire = JSON.stringify(input)
  const assistant = assistantText(input)
  const onceIn = (s,value) => assert.equal(s.split(value).length-1,1,`request ${step}: missing or duplicate ${value}`)
  onceIn(wire,first)
  if(step>=1) onceIn(wire,prefix)
  if(step>=2) {
    onceIn(wire,second)
    checkAutoAnswer(assistant,`request ${step}`)
  }
  if(step===6) {
    onceIn(wire,follow)
    onceIn(assistant,done)
  }
  assert(!wire.includes(partial),'unfinished call or synthetic result leaked into context')
  const expected = step>=5 ? [before,retry] : step>=3 ? [before] : []
  const outputs = input.filter(m=>m.type==='function_call_output')
  assert.deepEqual(input.filter(m=>m.type==='function_call').map(m=>m.call_id),expected)
  assert.deepEqual(outputs.map(m=>m.call_id),expected)
  outputs.forEach((m,i)=>assert(JSON.stringify(m.output).includes(probes[i]),`missing read result ${m.call_id}`))
}

async function run() {
  const root = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-recovery-responses-'))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data'), id = randomUUID()
  const files = probes.map((_,i)=>path.join(cwd,`probe-${i}.txt`))
  const replies = [{text:prefix,interrupt:true},{text:suffix},{call:before,path:files[0]},
    {call:partial,path:files[1],interrupt:true},{call:retry,path:files[1]},{text:done},{text:'OK'},
    {text:'可保留的回答_8302',interrupt:true},{text:'后续问题已收到'}]
  let bridge, turn, failure, step = 0
  const starts = [], errors = []
  const server = http.createServer(async(req,res)=>{
    if(req.method!=='POST') return res.writeHead(404).end()
    try {
      assert.equal(req.url,'/v1/responses')
      req.setEncoding('utf8')
      let raw = ''; for await(const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      assert.equal(body.model,model)
      if(!body.tools?.length) return respond(res,{text:'Offline'})
      assert.equal(body.stream,true)
      assert(step<replies.length,'unexpected extra request')
      if(step<7) checkHistory(body.input,step)
      if(step===8) {
        const answers = assistantText(body.input)
        checkAutoAnswer(answers,`request ${step}`)
        assert.equal(answers.split('可保留的回答_8302').length,2,'kept answer missing or repeated after reconnect')
        assert(!JSON.stringify(body.input).includes('server_error'))
      }
      respond(res,replies[step++])
    } catch(error) {
      failure ??= error
      if(!res.headersSent) res.writeHead(400,{'Content-Type':'application/json'})
      res.end(JSON.stringify({error:{message:'Unexpected recovery request'}}))
      turn?.resolve()
    }
  })
  function broadcast(event) {
    if(event.id!==id || event.type!=='rpc' || !turn) return
    const {type,message,toolCallId} = event.frame
    if(type==='tool_execution_start') starts.push(toolCallId)
    if(type==='message_end' && message?.role==='assistant') {
      if(message.stopReason==='error') errors.push(message.errorMessage)
      if(message.stopReason==='stop') turn.finished = true
    }
    // The failing attempt can settle before the bridge schedules its continuation.
    if(type==='session_settled' && (turn.finished || step===8)) turn.resolve()
  }
  const rpc = (type,args)=>bridge.rpc({id,cmd:{type,...args}})
  async function prompt(message,expected) {
    turn = Promise.withResolvers()
    const timer = setTimeout(()=>turn.resolve(),20000)
    try {
      await rpc('prompt',{message})
      await turn.promise
      if(failure) throw failure
      assert(turn.finished,`no final response at step ${step}: ${JSON.stringify(errors)}`)
      assert.equal(step,expected)
    } finally { clearTimeout(timer) }
  }
  try {
    server.listen(0,'127.0.0.1'); await once(server,'listening')
    setup(base,cwd,dataDir,server.address().port)
    files.forEach((file,i)=>fs.writeFileSync(file,probes[i]))
    bridge = require('./omp.cjs')({ompPath,dataDir,modes:new Map(),broadcast})
    bridge.recoverySettings({save:{...bridge.recoverySettings({}),delaySec:1}})
    await bridge.connect({id,cwd})
    await rpc('set_session_name',{name:'Responses 离线恢复'})
    await prompt(first,2)
    await prompt(second,6)
    await prompt(follow,7)
    assert.equal(errors.length,2)
    assert.deepEqual(starts.map(id=>id.split('|')[0]),[before,retry])
    const {messages} = await rpc('get_messages')
    const users = messages.filter(m=>m.role==='user')
    assert.equal(users.filter(m=>m.attribution==='agent' && content(m).startsWith(marker)).length,2)
    assert.equal(users.filter(m=>m.attribution!=='agent').length,3)
    bridge.recoverySettings({save:{...bridge.recoverySettings({}),enabled:false}})
    turn=Promise.withResolvers()
    const deadline=setTimeout(()=>turn.reject(Error('等待服务端中断超时')),20000)
    try {
      await rpc('prompt',{message:'保留上次中断的回答'})
      await turn.promise
      if(failure) throw failure
    } finally { clearTimeout(deadline) }
    assert.equal(step,8)
    const reconnect=async()=>{
      await bridge.release({id})
      return bridge.connect({id,cwd,sid:id})
    }
    await reconnect()
    const commands=await rpc('get_available_commands')
    assert((commands.commands || commands).some(c=>c.name==='forge-keep-answer'))
    const entries=(await rpc('get_entries')).entries
    const last=entries.findLast(e=>e.message?.role==='assistant')
    assert.equal(last.message.stopReason,'error')
    for(const expected of ['stale',last.id,last.id]) {
      const ack=await rpc('prompt',{message:'/forge-keep-answer '+expected})
      assert.equal(ack.agentInvoked,false)
      const saved=(await rpc('get_entries')).entries.filter(e=>e.customType==='forge-kept-answer')
      assert.equal(saved.length,expected==='stale'?0:1)
      if(saved.length) assert.equal(saved[0].details.sourceTimestamp,last.message.timestamp)
    }
    assert.equal(step,8,'keep-answer must not request a model')
    const reopened=await reconnect()
    checkAutoAnswer(assistantText(reopened.messages),'reopened messages')
    const [source,notice]=reopened.messages.slice(-2)
    assert.equal(source.role,'assistant')
    assert.equal(content(source),'可保留的回答_8302')
    assert.equal(notice.customType,'forge-kept-answer')
    assert.equal(notice.details.sourceTimestamp,source.timestamp)
    await prompt('已保留的内容还在吗',9)
    console.log('PASS retained failure across reopen, no new model call, no duplicate, stale target refused')
    console.log('PASS Responses server_error: text retained across turns, prior read preserved, interrupted read discarded, regenerated read executed once')
  } catch(error) {
    console.error('Responses recovery failed at step',step,error)
    throw error
  } finally {
    try { if(bridge) for(const worker of await bridge.workers()) await bridge.release({id:worker.id,expected:worker,interrupt:true}) }
    finally {
      server.close(); server.closeAllConnections(); process.chdir(root)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:200})
    }
  }
}
run().catch(error=>{console.error(error);process.exitCode=1})
