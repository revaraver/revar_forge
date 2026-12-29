'use strict'
// Real OMP, synthetic A/V, loopback Responses server. No accounts or external model calls.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http')
const {randomUUID}=require('node:crypto'),{once}=require('node:events'),{execFileSync}=require('node:child_process')
const {setTimeout:delay}=require('node:timers/promises'),assert=require('node:assert/strict')
const {profile}=require('./fuse-smoke.cjs'),make=require('./omp.cjs'),responses=require('./summary-wire-smoke.cjs')
const {videoHeader}=require('../src/attachmentPaths.mjs')
const capture=process.env.FORGE_VIDEO_CAPTURE
function call(res,model,item){
  let sequence_number=0
  const response={id:'resp_'+randomUUID(),object:'response',model,created_at:Math.floor(Date.now()/1000)}
  const event=(type,data)=>res.write(`event: response.${type}\ndata: ${JSON.stringify({type:'response.'+type,sequence_number:sequence_number++,...data})}\n\n`)
  res.writeHead(200,{'content-type':'text/event-stream'})
  event('created',{response:{...response,status:'in_progress',output:[]}})
  event('output_item.added',{output_index:0,item:{...item,status:'in_progress',...(item.arguments?{arguments:''}:{})}})
  if(item.arguments)event('function_call_arguments.delta',{output_index:0,item_id:item.id,delta:item.arguments})
  event('output_item.done',{output_index:0,item})
  event('completed',{response:{...response,status:'completed',output:[item],usage:{input_tokens:20,output_tokens:10,total_tokens:30}}})
  res.end()
}
function probe(url){
  const data=Buffer.from(url.split(',')[1],'base64')
  return JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=width,height,sample_rate,codec_name','-of','json','pipe:0'],{input:data,windowsHide:true,timeout:4000})).streams[0]
}
async function test(native){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-astra-')),cwd=path.join(base,'project'),dataDir=path.join(base,'data'),id=randomUUID()
  const group=process.argv.includes('--group'),silent=process.argv.includes('--no-audio'),alias=process.argv.includes('--alias')
  const contact=process.argv.includes('--contact')
  const relay=process.argv.includes('--relay')||(silent&&!contact)||alias, gateway=relay||group||contact
  const model=native?'gpt-6.3-astra':group?'group/worker-6.3-astra-pay':alias?'relay/turbo':relay?'relay/gpt-6.3-astra':'codex/gpt-6.3-astra'
  const root=process.cwd(),video=path.join(cwd,'测试 1.mp4')
  const second=path.join(cwd,'second.mp4')
  const mp3=path.join(cwd,'音效.mp3')
  let bridge,failed,video_id,phase=0,target,round=0
  // Only the source receives a normal prompt. A newly hired worker and a cold
  // reopen must both receive the media tools and actual bytes on their own.
  async function contactTurn(res,body,parts,names,finish){
    const send=(step,name,args)=>call(res,model,{id:`fc_${round}_${step}`,call_id:`call_${round}_${step}`,
      type:'function_call',name,arguments:JSON.stringify(args),status:'completed'})
    const output=step=>body.input.find(m=>m.call_id===`call_${round}_${step}`&&m.type==='function_call_output')?.output
    const message=parts.findLast(p=>p.text?.includes('CHECK_MEDIA_'))?.text
    assert(names.includes('forge_chat'))
    if(message?.includes('SOURCE_CHECK_MEDIA_')){
      const receipt=output('send')
      if(!receipt)return send('send','forge_chat',{action:target?'send':'create',sessionId:target,title:'媒体岗位',
        message:`TARGET_CHECK_MEDIA_${round}`,readHistory:false,waitSeconds:15})
      const result=JSON.parse(receipt)
      assert.equal(result.status,'completed',receipt)
      assert.equal(result.reply,responses.answer)
      if(target)assert.equal(result.sessionId,target)
      target=result.sessionId
      phase++
      return finish()
    }
    assert(message?.includes(`TARGET_CHECK_MEDIA_${round}`),'Missing cross-conversation task')
    assert(names.includes('forge_video_read'),'No video tool on contact')
    assert.equal(names.includes('forge_audio_read'),!silent,'Unexpected audio tool capability on contact')
    const audio=parts.filter(p=>p.type==='input_audio')
    const step=phase%5
    phase++
    if(step===0)return send('mp3','read',{path:mp3,i:'读取音效'})
    if(step===1){
      if(silent){
        assert.match(JSON.stringify(output('mp3')),/does not support native audio input/)
        assert.equal(audio.length,0)
      }else{
        const data=audio.at(-1)?.audio_url
        assert(data?.startsWith('data:audio/mpeg;base64,'),'Missing native MP3')
        assert(Buffer.from(data.split(',')[1],'base64').equals(fs.readFileSync(mp3)))
      }
      return send('video','read',{path:video,i:'打开原始视频'})
    }
    if(step===2){
      assert.equal(audio.length,0,'Previous MP3 was replayed on video discovery')
      const video_id=JSON.stringify(output('video')).match(/video_id=(vid_r_\w+)/)?.[1]
      assert(video_id,'Video did not get a usable ID')
      // A routing group can fill all frame defaults on an audio-only call.
      return send('clip','forge_video_read',{action:'read',video_id,start_seconds:0.5,end_seconds:1.5,modalities:['audio'],
        frames:{fps:1,crop:{x:0,y:0,width:64,height:64},size:{width:64,height:64}}})
    }
    assert.equal(step,3)
    if(silent){
      assert.match(JSON.stringify(output('clip')),/未声明支持音频输入/)
      assert.equal(audio.length,0)
    }else {
      assert.equal(audio.length,1)
      assert(!JSON.stringify(output('clip')).includes('input_image'))
      assert.equal(probe(audio[0].audio_url).sample_rate,'24000')
    }
    return finish()
  }
  const server=http.createServer(async(req,res)=>{
    if(gateway&&req.method==='GET'&&req.url==='/v1/models'){
      const input=silent?['text','image']:['text','image','audio']
      return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({data:[{id:model,modalities:{input}}]}))
    }
    if(req.method!=='POST')return res.writeHead(404).end()
    try{
      req.setEncoding('utf8');let raw='';for await(const chunk of req)raw+=chunk
      const body=JSON.parse(raw)
      const finish=()=>responses.respond(res,()=>{},{deltas:responses.parts.map(()=>({promise:Promise.resolve()})),end:{promise:Promise.resolve()}})
      if(!body.tools?.length)return await finish()
      assert.equal(body.model,model)
      if(relay){
        assert(!Object.hasOwn(body,'instructions'))
        assert.equal(body.input[0].role,'developer')
        const content=body.input[0].content
        assert((typeof content==='string'?content:content[0].text).length>100)
      }else if(group)assert(body.instructions?.length>100)
      const parts=body.input.flatMap(m=>Array.isArray(m.content)?m.content:[])
      const refs=parts.filter(p=>p.type==='input_video_reference')
      const ids=parts.flatMap(p=>Array.from((p.text||'').matchAll(/video_id=(vid_m_\w+)/g),m=>m[1]))
      const names=body.tools.map(t=>t.name||t.type)
      if(contact)return await contactTurn(res,body,parts,names,finish)
      console.log(model,phase,'refs',refs.length,'ids',ids.length,'tools',names.filter(n=>n.includes('video')))
      if(native){
        assert(body.tools.some(t=>t.type==='video_read'&&t.execution==='client'))
        assert(refs.length&&refs[0].execution==='client');assert(!names.includes('forge_video_read'))
      }else{
        assert.equal(refs.length,0);assert(!names.includes('video_read'));assert(names.includes('forge_video_read'));assert(ids.length)
      }
      const current=native?refs[0].video_id:ids[0]
      video_id??=current;assert.equal(current,video_id)
      const step=phase++
      function request(action,opts={}){
        const args={video_id,...opts},tag='call_'+step
        return call(res,model,native?{id:'vrc_'+step,call_id:tag,execution:'client',type:action==='metadata'?'video_metadata_call':'video_read_call',...args,status:'completed'}:
          {id:'fc_'+step,call_id:tag,type:'function_call',name:'forge_video_read',arguments:JSON.stringify({action,...args}),status:'completed'})
      }
      const output=body.input.find(m=>m.call_id==='call_'+(step-1)&&m.type.endsWith('_output'))?.output
      if(step===0)return request('metadata')
      if(step===1){
        assert.match(JSON.stringify(output)||'',/duration_seconds.*has_audio.*true/)
        return request('read',{start_seconds:0.5,end_seconds:1.5,modalities:['frames','audio'],frames:{fps:2,crop:{x:8,y:8,width:96,height:72},size:{width:64,height:48}}})
      }
      if(step===2){
        if(capture)fs.writeFileSync(path.join(capture,native?'api.json':'codex.json'),raw)
        const frames=native?output.frames:output?.filter?.(p=>p.type==='input_image')
        const audio=native?output.audio:parts.find(p=>p.type==='input_audio')
        assert.equal(frames?.length,2,JSON.stringify(output)?.slice(0,150))
        assert.deepEqual(probe(frames[0].image_url),{codec_name:'mjpeg',width:64,height:48})
        if(silent){
          assert.equal(audio,undefined)
          assert.match(JSON.stringify(output),/未声明支持音频输入/)
        }else{
          assert(audio?.audio_url,'no input_audio in request')
          assert.equal(probe(audio.audio_url).sample_rate,'24000')
        }
        if(native)assert.deepEqual(frames.map(f=>f.timestamp_seconds),[0.5,1])
        else assert.match(JSON.stringify(output),/0\.5s/)
        return await finish()
      }
      if(step===3){
        assert(!raw.includes('data:audio/'),'A cold session replayed historical audio')
        return request('metadata',{video_id:second})
      }
      if(step===4){
        assert.match(JSON.stringify(output),/Unknown video_id|未知 video_id/)
        return call(res,model,{type:'function_call',id:'fc_read',call_id:'call_4',name:'read',arguments:JSON.stringify({path:second,i:'查看视频'}),status:'completed'})
      }
      if(step===5){
        if(native)assert(refs.length>=2,JSON.stringify(output)?.slice(0,160))
        else assert.match(JSON.stringify(output),/vid_r_/)
        return await finish()
      }
      if(step===6)return request('metadata')
      assert.equal(step,7)
      assert.match(JSON.stringify(output),/已移动|Unknown video_id|could not|unavailable/i)
      await finish()
    }catch(error){failed??=error;res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'Fixture mismatch'}}))}
  })
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');profile(base,cwd,dataDir,server.address().port,true)
    Object.assign(process.env,{OMP_DAEMON_DIR:path.join(base,'daemon'),APPDATA:base,LOCALAPPDATA:base,TEMP:base,TMP:base,
      HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
    const agent=process.env.PI_CODING_AGENT_DIR,config=path.join(agent,'models.yml'),catalog=JSON.parse(fs.readFileSync(config))
    const provider=catalog.providers['demo-local']
    const selected={...provider.models[0],id:model,name:model,api:'openai-responses',input:['text','image'],...(native?{compat:{supportsVideoRead:true}}:{})}
    if(group){
      const {connect}=require('./magpie-agent.mjs')
      const patch=connect({gateway:{v1:provider.baseUrl,key:'offline'},models:[{id:model,modalities:{input:['text','image','audio']},context:128000,output:32768}]})
      catalog.providers.magpie={...provider,models:patch['providers.magpie.models']}
    }else if(gateway)catalog.providers.magpie={...provider,models:[selected]}
    else provider.models.push(selected)
    if(alias)fs.writeFileSync(path.join(base,'magpie-model-compat.json'),JSON.stringify({aliases:{[model]:'gpt-6.3-astra'}}))
    fs.writeFileSync(config,JSON.stringify(catalog))
    execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=128x96:duration=3:rate=6','-f','lavfi','-i','sine=frequency=440:duration=3','-c:v','libx264','-c:a','aac',video],{windowsHide:true,timeout:8000})
    fs.linkSync(video,second)
    if(contact){
      execFileSync('ffmpeg',['-nostdin','-v','error','-i',video,'-vn','-ar','16000','-ac','1',mp3],{windowsHide:true,timeout:8000})
      require('./scopes.cjs')({dataDir,broadcast(){}}).scopeUpdate({scope:'global',patch:{model:{provider:'magpie',id:model},approvalMode:'yolo'}})
    }
    bridge=make({broadcast:()=>{},ompPath:process.env.FORGE_OMP,dataDir,modes:new Map()})
    const rpc=(type,args)=>bridge.rpc({id,cmd:{type,...args}})
    async function ask(message,expected){
      await rpc('prompt',{message})
      for(let i=0;i<160;i++){
        await delay(75)
        if((await rpc('get_state')).isSettled)break
      }
      if(failed||phase!==expected)console.log((await rpc('get_messages')).messages.map(m=>[m.role,m.customType,m.errorMessage,JSON.stringify(m.content)?.slice(0,160)]))
      if(failed)throw failed
      assert.equal(phase,expected)
      assert.deepEqual(fs.readdirSync(base,{recursive:true}).filter(p=>/\.mp4$/i.test(p)&&!p.startsWith('project'+path.sep)),[])
    }
    function assertNoCopies(){
      for(const entry of fs.readdirSync(base,{recursive:true,withFileTypes:true})){
        if(!entry.isFile() || entry.parentPath===cwd)continue
        const file=path.join(entry.parentPath,entry.name)
        assert.doesNotMatch(entry.name,/\.(?:mp3|mp4|wav|m4a)$/i,'Unexpected media copy '+file)
        if(entry.name.endsWith('.jsonl')){
          const text=fs.readFileSync(file,'utf8')
          assert.doesNotMatch(text,/data:audio\/|"type":"audio","(?:mimeType|data)"/,'Persisted audio in '+file)
        }
        if(/^[a-f0-9]{64}$/i.test(entry.name)){
          const bytes=fs.readFileSync(file)
          // WebP contact sheets and WAV both use RIFF. Read the form type.
          const kind=bytes.toString('latin1',0,12)
          assert(!kind.startsWith('ID3') && !(kind.startsWith('RIFF') && kind.endsWith('WAVE')),'Stored an audio blob '+file)
        }
      }
    }
    await bridge.connect({id,cwd})
    if(contact){
      await ask('SOURCE_CHECK_MEDIA_0',5)
      await bridge.release({id:target})
      round++
      await ask(`SOURCE_CHECK_MEDIA_1 ${target}`,10)
      await bridge.release({id:target})
      assertNoCopies()
      console.log(model,'PASS first contact + cold reopen, MP3 and video',silent?'audio withheld':'audio delivered')
      return
    }
    await rpc('set_model',{provider:gateway?'magpie':'demo-local',modelId:model})
    await ask(`Inspect video\n\n${videoHeader}\n${video}`,3)
    await bridge.release({id});await bridge.connect({id,cwd,sid:id})
    await ask('Check other source',6)
    fs.unlinkSync(video)
    await ask('Check original again',8)
    await bridge.release({id})
    assertNoCopies()
    console.log(model,'PASS metadata, cropped frames,',silent?'audio skipped':'audio',', restore, unknown ID, read, missing source, no MP4 copies')
  }finally{
    try{
      if(bridge)for(const worker of await bridge.workers())await bridge.release({id:worker.id,interrupt:true})
    }finally{server.close();server.closeAllConnections();process.chdir(root);fs.rmSync(base,{recursive:true,force:true,maxRetries:6})}
  }
}
test(process.argv.includes('--native')).catch(e=>{console.error(String(e.stack||e).slice(0,750));process.exitCode=1})
