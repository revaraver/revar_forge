'use strict'
// Real FOMP, synthetic media and a loopback Magpie catalog + Responses endpoint.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http')
const {randomUUID}=require('node:crypto'),{once}=require('node:events'),{execFileSync}=require('node:child_process')
const assert=require('node:assert/strict')
const ompPath=process.env.FORGE_OMP ||= path.resolve(__dirname,'../.forge-runtime-standalone/runtime/omp/fomp.exe')
const {profile,respond,text}=require('./fuse-smoke.cjs'),{until,privateProfile,openDaemon}=require('./empty-chat-smoke.cjs')
const installed=process.argv.includes('--installed')
const deny=process.argv.includes('--deny-read')
const responses=require('./summary-wire-smoke.cjs'),{checkAudioStorage}=require('./attachment-wire-smoke.cjs')
const model='group/worker-6.3-astra-pay',tool='forge_audio_read'

function call(res,step,args){
  const response={id:'resp_'+randomUUID(),object:'response',model,created_at:Math.floor(Date.now()/1000)}
  const item={type:'function_call',id:'fc_'+step,call_id:'call_'+step,name:tool,arguments:JSON.stringify(args),status:'completed'}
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

function clip(url,seconds){
  assert(url?.startsWith('data:audio/wav;base64,'),'Expected an inline WAV')
  const wav=Buffer.from(url.split(',')[1],'base64')
  assert.equal(wav.toString('ascii',0,4),'RIFF')
  assert.equal(wav.toString('ascii',8,16),'WAVEfmt ')
  assert.equal(wav.readUInt16LE(22),1)
  assert.equal(wav.readUInt32LE(24),24000)
  const data=wav.indexOf('data',36),bytesPerSecond=wav.readUInt32LE(28)
  assert(data>=36)
  const pcm=wav.subarray(data+8)
  assert.equal(pcm.length,seconds*bytesPerSecond)
  assert(pcm.subarray(0,bytesPerSecond/10).some(b=>b!==0),'Clip starts with silence')
  return wav
}

async function test(){
  const root=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-astra-audio-'))
  const cwd=path.join(base,'project'),dataDir=path.join(base,'data'),id=randomUUID()
  const ogg=path.join(cwd,'音效 1.ogg'),video=path.join(cwd,'视频 2.mp4'),clips=[]
  let bridge,daemon,failed,discovered=false,phase=0
  const server=http.createServer(async(req,res)=>{
    if(req.method==='GET'&&req.url==='/v1/models'){
      discovered=true
      return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({data:[{id:model,modalities:{input:['text','image','audio']}}]}))
    }
    if(req.method!=='POST')return res.writeHead(404).end()
    try{
      req.setEncoding('utf8');let raw='';for await(const chunk of req)raw+=chunk
      const body=JSON.parse(raw),done={promise:Promise.resolve()}
      const finish=()=>responses.respond(res,()=>{},{deltas:responses.parts.map(()=>done),end:done})
      if(!body.tools?.length){
        assert(!raw.includes('data:audio/'),'Audio leaked into a background request')
        if(req.url==='/v1/chat/completions')return respond(res,body,text('Offline title'))
        return await finish()
      }
      assert.equal(req.url,'/v1/responses')
      assert.equal(body.model,model)
      assert(discovered&&body.tools.some(t=>t.name===tool),'Missing dynamic audio support')
      const step=phase++,input=JSON.stringify(body.input)
      const parts=body.input.flatMap(m=>m.content||m.output||[])
      const audio=parts.filter(p=>p.type==='input_audio')
      const expected=!deny && (step===2||step===3)?1:0
      assert.equal(audio.length,expected,`Unexpected input_audio count at step ${step}`)
      assert.equal(input.split('data:audio/').length-1,expected)
      assert(!/"type":"input_(image|video|video_reference)"|data:(image|video)\//.test(input),'Unexpected visual input')
      if(step===0)return call(res,step,{action:'metadata',path:ogg})
      if(step===4)return await finish()
      const output=body.input.find(m=>m.type==='function_call_output'&&m.call_id==='call_'+(step-1))?.output
      assert(output,'Missing audio tool result')
      if(deny){
        assert.match(JSON.stringify(output),/blocked by user policy|tools\.approval\.read|拒绝/)
        if(step===1)return call(res,step,{action:'read',path:ogg,start_seconds:0,end_seconds:1})
        assert.equal(step,2)
        return await finish()
      }
      if(step===1){
        assert(typeof output==='string'||(Array.isArray(output)&&output.every(p=>p.type==='input_text')))
        assert.match(JSON.stringify(output),/duration_seconds/)
        return call(res,step,{action:'read',path:ogg,start_seconds:1,end_seconds:2})
      }
      if(step===2){
        clips.push(clip(audio[0].audio_url,1))
        return call(res,step,{action:'read',path:video,start_seconds:0.5,end_seconds:1.25})
      }
      assert.equal(step,3)
      clips.push(clip(audio[0].audio_url,0.75))
      await finish()
    }catch(error){failed??=error;res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'Fixture mismatch'}}))}
  })
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening')
    Object.assign(process.env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base})
    if(installed)privateProfile(base,cwd,dataDir,server.address().port)
    else profile(base,cwd,dataDir,server.address().port,true)
    Object.assign(process.env,{OMP_DAEMON_DIR:path.join(base,'daemon'),APPDATA:base,LOCALAPPDATA:base,TEMP:base,TMP:base,
      HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
    const agent=installed?path.join(base,'home','.omp','agent'):process.env.PI_CODING_AGENT_DIR
    if(deny){
      const file=path.join(agent,'config.yml'),settings=JSON.parse(fs.readFileSync(file))
      settings.tools.approval={read:'deny'}
      fs.writeFileSync(file,JSON.stringify(settings))
    }
    const config=path.join(agent,'models.yml'),catalog=JSON.parse(fs.readFileSync(config))
    const provider=catalog.providers['demo-local']
    catalog.providers.magpie={...provider,models:[{...provider.models[0],id:model,name:model,api:'openai-responses',input:['text','image']}]}
    fs.writeFileSync(config,JSON.stringify(catalog))
    // A decoder ignoring start_seconds would return silence at the start of either clip.
    execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','sine=frequency=440:duration=2:sample_rate=48000,adelay=1000',
      '-f','lavfi','-i','testsrc2=size=128x96:duration=3:rate=6','-f','lavfi','-i','sine=frequency=880:duration=2.5,adelay=500',
      '-map','0:a','-ac','2','-c:a','libvorbis',ogg,'-map','1:v','-map','2:a','-c:v','libx264','-c:a','aac',video],{windowsHide:true,timeout:8000})
    if(installed)daemon=await openDaemon(dataDir,()=>{})
    else bridge=require('./omp.cjs')({broadcast(){},ompPath,dataDir,modes:new Map()})
    const invoke=(method,params)=>daemon?daemon.call(method,params):bridge[method](params)
    const rpc=(type,args)=>invoke('rpc',{id,cmd:{type,...args}})
    async function ask(message,expected){
      await rpc('prompt',{message})
      await until('audio tool continuation and settlement',async()=>{
        if(failed)throw failed
        return (await rpc('get_state')).isSettled
      },20000)
      if(failed)throw failed
      assert.equal(phase,expected)
    }
    await invoke('connect',{id,cwd})
    await rpc('set_model',{provider:'magpie',modelId:model})
    if(deny){
      await ask('Check read policy.',3)
      console.log('PASS read denial inherited by metadata and audio selection')
      return
    }
    await ask('Listen to both clips.',4)
    await ask('Summarize from memory.',5)
    await invoke('release',{id});bridge=null
    if(failed)throw failed
    const media=[...clips,fs.readFileSync(ogg),fs.readFileSync(video)]
    if(installed){
      const status=await daemon.call('refreshConversationStorage')
      assert.equal(status.pending,0,status.error)
      assert.equal(status.file,path.join(dataDir,'conversations.sqlite'))
      const db=new (require('node:sqlite').DatabaseSync)(status.file,{readOnly:true})
      try{
        db.exec('BEGIN')
        const read=require('./conversation-store.cjs').rangeReader(db)
        let found=false
        for(const row of db.prepare('SELECT id,name,size FROM files WHERE chat=?').iterate(id)){
          const bytes=read(row.id,0,row.size)
          if(bytes.includes('forgeAudioRefs'))found=true
          for(const recording of media)assert(!bytes.includes(recording)&&!bytes.includes(recording.toString('base64')),row.name)
        }
        assert(found,'No audio references in SQLite')
      }finally{db.close()}
    }
    for(const bytes of media)checkAudioStorage(bytes,installed?path.join(dataDir,'runtime'):agent)
    console.log(model,'PASS text metadata, OGG and video to single 24 kHz mono WAV, no frames, replay or stored audio')
  }finally{
    try{
      await daemon?.close()
      for(const worker of bridge?.shutdownWorkers()||[])await bridge.release({id:worker.id,expected:worker,interrupt:true})
    }
    finally{server.close();server.closeAllConnections();process.chdir(root);fs.rmSync(base,{recursive:true,force:true,maxRetries:6})}
  }
}
test().catch(e=>{console.error(String(e.stack||e).slice(0,750));process.exitCode=1})
