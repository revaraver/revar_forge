'use strict'
// Real FOMP read + Responses, in a disposable profile with a loopback endpoint.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http')
const {randomUUID}=require('node:crypto'),{once}=require('node:events'),{execFileSync}=require('node:child_process')
const assert=require('node:assert/strict')
const {profile}=require('./fuse-smoke.cjs'),make=require('./omp.cjs'),responses=require('./summary-wire-smoke.cjs')
const model='codex/gpt-6.3-astra',prompt='AUDIO_RECOVERY_4281',callId='call_audio_4281'

function readAudio(res,file) {
  const response={id:'resp_'+randomUUID(),object:'response',model,created_at:Math.floor(Date.now()/1000)}
  const item={id:'fc_audio_4281',call_id:callId,type:'function_call',name:'read',arguments:JSON.stringify({path:file,i:'读取合成音频'}),status:'completed'}
  let sequence_number=0
  const event=(type,data)=>res.write(`event: response.${type}\ndata: ${JSON.stringify({type:'response.'+type,sequence_number:sequence_number++,...data})}\n\n`)
  res.writeHead(200,{'content-type':'text/event-stream'})
  event('created',{response:{...response,status:'in_progress',output:[]}})
  event('output_item.added',{output_index:0,item:{...item,status:'in_progress',arguments:''}})
  event('function_call_arguments.delta',{output_index:0,item_id:item.id,delta:item.arguments})
  event('output_item.done',{output_index:0,item})
  event('completed',{response:{...response,status:'completed',output:[item],usage:{input_tokens:20,output_tokens:10,total_tokens:30}}})
  res.end()
}

async function test(){
  const root=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-audio-recovery-'))
  const cwd=path.join(base,'project'),dataDir=path.join(base,'data'),id=randomUUID(),file=path.join(cwd,'sample.wav')
  let bridge,failed,wav,count=0
  const settled=Promise.withResolvers(),results=[]
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST')return res.writeHead(404).end()
    try{
      req.setEncoding('utf8');let raw='';for await(const chunk of req)raw+=chunk
      const body=JSON.parse(raw)
      const finish=()=>responses.respond(res,()=>{},{deltas:responses.parts.map(()=>({promise:Promise.resolve()})),end:{promise:Promise.resolve()}})
      if(!body.tools?.length)return await finish()
      assert.equal(body.model,model)
      assert.equal(raw.split(prompt).length-1,1,'original user prompt must occur exactly once')
      const step=count++
      if(step===0)return readAudio(res,file)
      assert.equal(body.input.filter(i=>i.type==='function_call_output'&&i.call_id===callId).length,1,'missing original tool result')
      if(step===1){
        assert(raw.includes(wav),'read did not send the synthetic recording')
        return res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'Combined audio input is too large.',type:'invalid_request_error',code:'audio_too_large'}}))
      }
      assert.equal(step,2,'unexpected extra turn')
      assert(!raw.includes(wav)&&!raw.includes('data:audio/'),'audio replayed during continuation')
      return await finish()
    }catch(error){failed??=error;res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'Fixture mismatch'}}))}
  })
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');profile(base,cwd,dataDir,server.address().port,true)
    Object.assign(process.env,{OMP_DAEMON_DIR:path.join(base,'daemon'),APPDATA:base,LOCALAPPDATA:base,TEMP:base,TMP:base,
      HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
    const config=path.join(process.env.PI_CODING_AGENT_DIR,'models.yml'),catalog=JSON.parse(fs.readFileSync(config))
    const provider=catalog.providers['demo-local']
    provider.models.push({...provider.models[0],id:model,name:model,api:'openai-responses',input:['text','image']})
    fs.writeFileSync(config,JSON.stringify(catalog))
    execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','sine=frequency=880:duration=0.25','-ar','16000','-ac','1',file],{windowsHide:true,timeout:5000})
    wav=fs.readFileSync(file).toString('base64')
    bridge=make({ompPath:process.env.FORGE_OMP,dataDir,modes:new Map(),broadcast:({frame})=>{
      if(frame?.type==='message_end'&&frame.message?.role==='assistant')results.push(frame.message.stopReason)
      if(frame?.type==='session_settled'&&count)settled.resolve()
    }})
    const rpc=(type,args)=>bridge.rpc({id,cmd:{type,...args}})
    await bridge.connect({id,cwd})
    await rpc('set_model',{provider:'demo-local',modelId:model})
    const timeout=setTimeout(()=>settled.reject(Error('No session settlement')),15000)
    try{await rpc('prompt',{message:prompt});await settled.promise}finally{clearTimeout(timeout)}
    if(failed)throw failed
    const dir=path.join(base,'.omp','logs','http-400-requests')
    const dumps=fs.readdirSync(dir).filter(name=>name.endsWith('.json'))
    assert.equal(dumps.length,1)
    const dump=fs.readFileSync(path.join(dir,dumps[0]),'utf8')
    assert(!dump.includes(wav)&&!dump.includes('data:audio/'),'audio leaked into the HTTP error dump')
    assert(dump.includes(prompt)&&dump.includes('audio_too_large'),'unrelated request diagnostics lost')
    assert.equal(count,3,JSON.stringify(results))
    assert.equal(results.at(-1),'stop')
    const {messages}=await rpc('get_messages')
    assert.equal(messages.filter(m=>m.role==='user'&&m.attribution!=='agent').length,1)
    assert(!JSON.stringify(messages).includes(wav),'audio leaked into the session')
    console.log('PASS 400 audio_too_large after read, single audio-free continuation, no audio in session or rejected-request dump')
  }finally{
    try{if(bridge)for(const worker of await bridge.workers())await bridge.release({id:worker.id,interrupt:true})}
    finally{server.close();server.closeAllConnections();process.chdir(root);fs.rmSync(base,{recursive:true,force:true,maxRetries:6})}
  }
}
test().catch(e=>{console.error(String(e.stack||e).slice(0,750));process.exitCode=1})
