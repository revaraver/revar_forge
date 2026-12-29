// node backend/attachment-child-smoke.cjs — real FOMP task and read, loopback models only.
'use strict'
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http')
const {randomUUID}=require('node:crypto'),{once}=require('node:events'),{execFileSync}=require('node:child_process')
const assert=require('node:assert/strict'),{fileMention}=require('../src/attachmentPaths.mjs')
const ompPath=process.env.FORGE_OMP ||= path.resolve(__dirname,'../.forge-runtime-standalone/runtime/omp/fomp.exe')
const {profile,respond,text}=require('./fuse-smoke.cjs'),{until}=require('./empty-chat-smoke.cjs')
const responses=require('./summary-wire-smoke.cjs')

function call(res,name,args){
  const response={id:'resp_'+name,object:'response',model:responses.model,created_at:Math.floor(Date.now()/1000)}
  const item={type:'function_call',id:'fc_'+name,call_id:'call_'+name,name,status:'completed',arguments:JSON.stringify(args)}
  let sequence_number=0
  const send=(type,data)=>res.write(`event: response.${type}\ndata: ${JSON.stringify({type:'response.'+type,sequence_number:sequence_number++,...data})}\n\n`)
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  send('created',{response:{...response,status:'in_progress',output:[]}})
  send('output_item.added',{output_index:0,item:{...item,status:'in_progress',arguments:''}})
  send('function_call_arguments.delta',{output_index:0,item_id:item.id,delta:item.arguments})
  send('output_item.done',{output_index:0,item})
  send('completed',{response:{...response,status:'completed',output:[item],usage:{input_tokens:20,output_tokens:10,total_tokens:30}}})
  res.end()
}

async function test(){
  const root=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-child-audio-'))
  const cwd=path.join(base,'project'),dataDir=path.join(base,'data'),id=randomUUID()
  const file=path.join(cwd,'child audio.wav'),probe=randomUUID(),marker='CHILD_'+randomUUID()
  let bridge,error,dispatched=false,child=0,wav,requests=0
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST')return res.writeHead(404).end()
    try{
      req.setEncoding('utf8');let raw='';for await(const chunk of req)raw+=chunk
      const body=JSON.parse(raw)
      assert(++requests<=12,'Unexpected request loop')
      const worker=body.tools?.length && body.input?.some(m=>m.role==='user'&&JSON.stringify(m.content).includes(marker))
      if(!worker||child)assert(!raw.includes('data:audio/')&&!raw.includes(wav),'Recording replayed or leaked outside the first child request')
      if(req.url==='/v1/chat/completions'&&!body.tools?.length)return respond(res,body,text('Offline title'))
      assert.equal(req.url,'/v1/responses')
      if(body.tools?.length&&!dispatched){
        assert(body.tools.some(t=>t.name==='task'))
        dispatched=true
        return call(res,'task',{context:'Offline test. No edits.',tasks:[{
          name:'AudioProbe',task:`${marker}\n${fileMention(file)}`,solutionSpace:'Answer only.'}]})
      }
      if(worker){
        const parts=body.input.flatMap(m=>m.content||[]),audio=parts.filter(p=>p.type==='input_audio')
        if(++child===1){
          assert(parts.some(p=>p.text?.includes(marker)),'Missing child assignment')
          assert(body.tools.some(tool=>tool.name==='forge_audio_read'),'Missing audio reader in ordinary task')
          assert.equal(audio.length,1,'Expected one child audio attachment')
          assert(audio[0].audio_url==='data:audio/wav;base64,'+wav,'Child did not receive the original WAV')
          return call(res,'read',{path:'probe.txt',i:'读取测试文件'})
        }
        assert.equal(child,2,'Unexpected child request')
        assert.equal(audio.length,0,'Historical audio was replayed')
        assert(body.input.some(m=>m.type==='function_call_output'&&m.call_id==='call_read'&&JSON.stringify(m.output).includes(probe)), 'Missing child read result')
      }
      const done={promise:Promise.resolve()}
      await responses.respond(res,()=>{},{deltas:responses.parts.map(()=>done),end:done})
    }catch(e){error??=e;res.writeHead(400).end()}
  })
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening')
    for(const key of Object.keys(process.env))if(!/^(SystemRoot|WINDIR|COMSPEC|PATH|PATHEXT)$/i.test(key))delete process.env[key]
    profile(base,cwd,dataDir,server.address().port,true)
    Object.assign(process.env,{APPDATA:base,LOCALAPPDATA:base,FORGE_PRIVATE_ROOT:base,TEMP:base,TMP:base,OMP_DAEMON_DIR:path.join(base,'daemon'),HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
    const agent=process.env.PI_CODING_AGENT_DIR,catalog=path.join(agent,'models.yml'),config=path.join(agent,'config.yml')
    const models=JSON.parse(fs.readFileSync(catalog)),settings=JSON.parse(fs.readFileSync(config)),provider=models.providers['demo-local']
    models.providers['demo-audio']={...provider,api:'openai-responses',models:[{...provider.models[0],id:responses.model,name:responses.model,input:['text','image','audio']}]}
    settings.models={offline:true};settings.advisor={enabled:false}
    fs.writeFileSync(catalog,JSON.stringify(models));fs.writeFileSync(config,JSON.stringify(settings))
    fs.writeFileSync(path.join(cwd,'probe.txt'),probe)
    execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','sine=frequency=440:duration=1',file],{windowsHide:true,timeout:5000})
    const original=fs.readFileSync(file);wav=original.toString('base64')
    const {checkAudioStorage}=require('./attachment-wire-smoke.cjs')
    bridge=require('./omp.cjs')({broadcast(){},ompPath,dataDir,modes:new Map()})
    const scopes=require('./scopes.cjs')({dataDir,broadcast(){}})
    scopes.scopeUpdate({scope:'global',patch:{approvalMode:'yolo'}})
    await bridge.connect({id,cwd})
    await bridge.rpc({id,cmd:{type:'set_model',provider:'demo-audio',modelId:responses.model}})
    await bridge.rpc({id,cmd:{type:'prompt',message:'Delegate the audio probe.'}})
    await until('child tool continuation and settlement',async()=>{
      if(error)throw error
      const state=await bridge.rpc({id,cmd:{type:'get_state'}})
      return dispatched && state.isSettled && !state.hasPendingAsyncWork
    },20000)
    assert.ifError(error);assert.equal(child,2)
    await bridge.release({id});bridge=null
    checkAudioStorage(original)
    console.log('Task @WAV delivered once, no replay after read, no recording in journals or blobs')
  }finally{
    try{if(bridge)await bridge.release({id,interrupt:true})}
    finally{server.close();server.closeAllConnections();process.chdir(root);await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:150})}
  }
}
test().catch(e=>{console.error(e);process.exitCode=1})
