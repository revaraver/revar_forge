// node backend/summary-wire-smoke.cjs — real OMP rpc-ui, disposable profiles, loopback SSE.
'use strict'
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const http = require('node:http'), assert = require('node:assert/strict')
const {spawn,execFileSync} = require('node:child_process')
const {randomUUID} = require('node:crypto')
const {once} = require('node:events')
const {createInterface} = require('node:readline')

const exe = process.env.FORGE_OMP || path.join(process.env.LOCALAPPDATA,'omp','omp.exe')
const model = 'demo-summary', provider = 'demo-local'
const parts = ['Public ', 'summary.'], answer = 'Offline reply.'
const syntheticChunks = ['fixture-A','fixture-B']

function profile(base,port,api) {
  const cwd = path.join(base,'project'), agent = path.join(base,'.omp','agent')
  const env = {HOME:base,USERPROFILE:base,PI_CONFIG_DIR:'.omp',PI_CODING_AGENT_DIR:agent,
    APPDATA:path.join(base,'Roaming'),LOCALAPPDATA:path.join(base,'Local'),TEMP:base,TMP:base,
    NODE_OPTIONS:'',NO_PROXY:'127.0.0.1,localhost'}
  for(const key of ['SystemRoot','WINDIR','ComSpec','PATH','PATHEXT']) if(process.env[key]) env[key]=process.env[key]
  for(const dir of [cwd,agent,env.APPDATA,env.LOCALAPPDATA]) fs.mkdirSync(dir,{recursive:true})
  const ref = `${provider}/${model}`
  fs.writeFileSync(path.join(agent,'config.yml'),JSON.stringify({setupVersion:3,startup:{setupWizard:false},
    modelRoles:{default:ref,fast:ref,tiny:ref,task:ref},retry:{enabled:false},
    compaction:{enabled:false,idleEnabled:false,asyncEnabled:false}}))
  fs.writeFileSync(path.join(agent,'models.yml'),JSON.stringify({providers:{[provider]:{
    api,apiKey:'offline',baseUrl:`http://127.0.0.1:${port}/v1`,
    models:[{id:model,name:model,contextWindow:128000,maxTokens:32768,input:['text'],reasoning:true}]}}}))
  return {cwd,env,windowsHide:true}
}

// Hold back each next SSE chunk until OMP has actually forwarded the previous
// update. A buffered reply cannot pass by replaying all deltas at message_end.
async function waitFor(gate,event) {
  const timer = setTimeout(()=>gate.reject(new Error(`Missing streamed ${event}`)),5000)
  try { await gate.promise } finally { clearTimeout(timer) }
}

async function completions(res,trace,gates,modelId=model,field='reasoning_content') {
  const common = {id:'chatcmpl-demo',model:modelId,created:Math.floor(Date.now()/1000),object:'chat.completion.chunk'}
  function send(delta,finish_reason=null) {
    res.write('data: '+JSON.stringify({...common,choices:[{index:0,delta,finish_reason}]})+'\n\n')
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  send({role:'assistant'})
  for(const [i,fragment] of syntheticChunks.entries()) {
    trace(`SSE ${field}`)
    send({[field]:fragment})
    await waitFor(gates.deltas[i],`thinking_delta ${i+1}`)
  }
  trace('SSE content')
  send({content:answer})
  send({},'stop')
  res.end('data: [DONE]\n\n')
}

async function respond(res,trace,gates) {
  const response = {id:'resp_demo',object:'response',model,created_at:Math.floor(Date.now()/1000)}
  const reasoning = {id:'rs_demo',type:'reasoning',summary:[]}
  const message = {id:'msg_demo',type:'message',role:'assistant',status:'in_progress',content:[]}
  const summary = {type:'summary_text',text:''}, text = {type:'output_text',text:'',annotations:[]}
  const rs = {item_id:reasoning.id,output_index:0,summary_index:0}
  const msg = {item_id:message.id,output_index:1,content_index:0}
  let sequence_number = 0
  function send(type,data) {
    type = 'response.'+type
    res.write(`event: ${type}\ndata: ${JSON.stringify({type,sequence_number:sequence_number++,...data})}\n\n`)
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  send('created',{response:{...response,status:'in_progress',output:[]}})
  send('output_item.added',{output_index:0,item:reasoning})
  send('reasoning_summary_part.added',{...rs,part:summary})
  for(const [i,delta] of parts.entries()) {
    trace('SSE reasoning_summary_text.delta')
    send('reasoning_summary_text.delta',{...rs,delta})
    summary.text += delta
    await waitFor(gates.deltas[i],`thinking_delta ${i+1}`)
  }
  trace('SSE reasoning_summary_text.done')
  send('reasoning_summary_text.done',{...rs,text:summary.text})
  send('reasoning_summary_part.done',{...rs,part:summary})
  reasoning.summary.push(summary)
  send('output_item.done',{output_index:0,item:reasoning})
  await waitFor(gates.end,'thinking_end')
  trace('SSE output_text.delta')
  send('output_item.added',{output_index:1,item:message})
  send('content_part.added',{...msg,part:text})
  send('output_text.delta',{...msg,delta:answer})
  text.text = answer
  send('output_text.done',{...msg,text:answer})
  send('content_part.done',{...msg,part:text})
  message.status = 'completed'
  message.content.push(text)
  send('output_item.done',{output_index:1,item:message})
  send('completed',{response:{...response,status:'completed',output:[reasoning,message],
    usage:{input_tokens:20,output_tokens:10,total_tokens:30}}})
  res.end()
}

async function test(api) {
  const isSummary = api==='openai-responses'
  const endpoint = isSummary?'/v1/responses':'/v1/chat/completions'
  const stream = isSummary?respond:completions
  const chunks = isSummary?parts:syntheticChunks
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-summary-'))
  const gates = {deltas:chunks.map(()=>Promise.withResolvers()),end:Promise.withResolvers()}
  let child,closed,error,requests=0,started
  function trace(event,...metadata) {
    console.log(`+${Math.round(performance.now()-started)}ms`,event,...metadata)
  }
  const server = http.createServer(async(req,res)=>{
    if(req.method!=='POST' || req.url!==endpoint) return res.writeHead(404).end()
    try {
      req.setEncoding('utf8')
      let input = ''
      for await(const chunk of req) input += chunk
      const body = JSON.parse(input)
      assert.equal(body.model,model)
      assert.equal(body.stream,true)
      if(!isSummary && !body.tools?.length) {
        // OMP also sends tool-free requests before the actual chat completion.
        res.writeHead(200,{'Content-Type':'text/event-stream'})
        res.end('data: '+JSON.stringify({id:'chatcmpl-title',model,object:'chat.completion.chunk',
          choices:[{index:0,delta:{role:'assistant',content:'Offline title'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n')
        return
      }
      trace('POST',endpoint)
      assert.equal(++requests,1)
      await stream(res,trace,gates)
    } catch(e) {
      error ??= e
      if(!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const options = profile(base,server.address().port,api)
    console.log(api,execFileSync(exe,['--version'],{...options,encoding:'utf8',timeout:10000}).trim())
    child = spawn(exe,['--offline','--no-title','--no-lsp','--no-context-files','--no-skills','--no-rules',
      '--mode','rpc-ui','--session-id',randomUUID(),'--model',`${provider}/${model}`,'--thinking','medium'],
      {...options,timeout:30000})
    closed = once(child,'close')
    child.stderr.resume()
    const events = []
    let received = 0
    for await(const line of createInterface({input:child.stdout,crlfDelay:Infinity})) {
      const frame = JSON.parse(line)
      if(frame.type==='ready') {
        started = performance.now()
        child.stdin.write(JSON.stringify({id:'probe',type:'prompt',message:'Offline summary probe.'})+'\n')
      }
      if(frame.type==='response') assert(frame.success,'OMP rejected prompt')
      if(!frame.type.startsWith('message_') || frame.message?.role!=='assistant') continue
      const e = frame.assistantMessageEvent, blocks = frame.message.content
      const content = blocks.map(b=>({type:b.type,summary:typeof b.summary==='boolean'?b.summary:'absent',
        nonempty:!!(b.thinking??b.text)?.trim()}))
      const delta = e?.delta==null?'absent':!e.delta?'empty':e.delta.trim()?'nonempty':'whitespace'
      trace(frame.type,e?.type??'',JSON.stringify({index:e?.contentIndex,delta,content}))
      events.push(e?.type??frame.type)
      if(error) throw error
      if(e?.type==='thinking_delta') {
        assert.equal(frame.type,'message_update')
        assert.equal(e.contentIndex,0)
        assert.equal(content[0]?.type,'thinking')
        assert.equal(content[0].summary,isSummary)
        if(delta==='nonempty') {
          assert(received<chunks.length,'unexpected extra fragment')
          if(isSummary) {
            assert(e.delta===parts[received],'unexpected public summary fragment')
            assert(blocks[0].thinking.trim()===parts.slice(0,received+1).join('').trim(),'incorrect summary snapshot')
          }
          gates.deltas[received++].resolve()
        }
      }
      if(e?.type==='thinking_end') {
        assert.equal(received,chunks.length)
        gates.end.resolve()
      }
      if(frame.type==='message_end') {
        assert.equal(frame.message.stopReason,'stop')
        assert.equal(content[0]?.type,'thinking')
        assert.equal(content[0].summary,isSummary)
        if(isSummary) {
          assert(blocks[0].thinking.trim()===parts.join(''),'incomplete final public summary')
          assert(blocks.some(b=>b.type==='text' && b.text===answer))
        }
        break
      }
    }
    if(error) throw error
    assert.equal(requests,1)
    assert.equal(received,chunks.length)
    const expected = ['message_start','thinking_start','thinking_delta','thinking_end','text_start','text_delta','text_end','message_end']
    assert.deepEqual(events.filter((type,i)=>i===0 || type!==events[i-1]),expected)
    trace(`${api} wire OK`)
  } finally {
    server.close()
    server.closeAllConnections()
    try {
      if(child) {
        child.stdin.end()
        const [code] = await closed
        assert.equal(code,0,'OMP did not shut down normally')
      }
    } finally {
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:200})
    }
  }
}
module.exports = {respond,parts,answer,model,completions,syntheticChunks}
if(require.main===module) test('openai-responses').then(()=>test('openai-completions')).catch(error=>{console.error(error);process.exitCode=1})
