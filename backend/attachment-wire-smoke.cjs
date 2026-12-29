'use strict'
// Real rpc-ui with a local, disposable provider. Never send the fixtures off-machine.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http')
const {randomUUID}=require('node:crypto'),{once}=require('node:events'),{execFileSync}=require('node:child_process')
const assert=require('node:assert/strict'),{profile,respond,text}=require('./fuse-smoke.cjs'),make=require('./omp.cjs')
const {audioHeader,fileMention,pathOnlyHeader}=require('../src/attachmentPaths.mjs')
const strata=path.join(__dirname,'..','plugins','migrated-omp','extensions','strata-native-video.ts')
const responses=require('./summary-wire-smoke.cjs')
// Check every physical session file, including extensionless media blobs. A
// hydrated RPC history alone cannot tell inline data from a persisted blob.
function checkAudioStorage(original,agent=process.env.PI_CODING_AGENT_DIR){
  const encoded=original.toString('base64')
  let journal=false
  for(const entry of fs.readdirSync(agent,{recursive:true,withFileTypes:true})){
    if(!entry.isFile())continue
    const file=path.join(entry.parentPath,entry.name),bytes=fs.readFileSync(file)
    assert.doesNotMatch(file,/\.wav$/i,`Unexpected audio sidecar: ${file}`)
    assert(!bytes.includes(original)&&!bytes.includes(encoded),`Original recording persisted in ${file}`)
    if(file.endsWith('.jsonl')&&bytes.includes('forgeAudio'))journal=true
  }
  assert(journal,'Audio reference absent from the session journal')
}

async function test(){
  const root=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-media-wire-')),cwd=path.join(base,'project'),dataDir=path.join(base,'data'),id=randomUUID()
  let bridge,requestError
  const received=[]
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST')return res.writeHead(404).end()
    try{
      let buf='';for await(const c of req)buf+=c
      const body=JSON.parse(buf),parts=(body.messages||body.input).filter(m=>m.role==='user'||m.role==='developer'||m.role==='system').flatMap(m=>typeof m.content==='string'?[{type:'text',text:m.content}]:m.content)
      const info={model:body.model,images:parts.filter(b=>b.type==='image_url').length,videos:parts.filter(b=>b.type==='video_url').length,audio:parts.filter(b=>b.type.includes('audio')).length}
      console.log('Wire',info)
      received.push({...info,parts})
      if(body.input)await responses.respond(res,()=>{},{deltas:responses.parts.map(()=>({promise:Promise.resolve()})),end:{promise:Promise.resolve()}})
      else respond(res,body,text('Attachment check OK'))
    }catch(e){requestError=e;res.writeHead(400).end()}
  })
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');profile(base,cwd,dataDir,server.address().port)
    process.env.OMP_DAEMON_DIR=path.join(base,'daemon')
    const agent=process.env.PI_CODING_AGENT_DIR,models=path.join(agent,'models.yml'),config=JSON.parse(fs.readFileSync(models))
    const list=config.providers['demo-local'].models
    list[0].input=['text','image']
    list.push({...list[0],id:'demo-strata',name:'demo-strata'})
    config.providers['demo-audio']={...config.providers['demo-local'],api:'openai-responses',models:[{
      ...list[0],id:responses.model,name:responses.model,input:['text','image','audio']}]}
    fs.writeFileSync(models,JSON.stringify(config))
    const plugin=fs.existsSync(strata)
    if(plugin){fs.mkdirSync(path.join(agent,'extensions'),{recursive:true});fs.copyFileSync(strata,path.join(agent,'extensions','strata-native-video.ts'))}
    const files=['照片 (1).png','片段 [test].mp4','音乐.wav','hello.txt'].map(f=>path.join(cwd,f))
    for(let i=0;i<3;i++)execFileSync('ffmpeg',['-v','error','-f','lavfi','-i',i===2?'sine=frequency=440:duration=1':'testsrc2=size=128x96:duration=3:rate=6',...(!i?['-frames:v','1']:[]),files[i]],{windowsHide:true,timeout:8000})
    fs.writeFileSync(files[3],'FILE_CONTENT_932')
    bridge=make({broadcast:()=>{},ompPath:process.env.FORGE_OMP,dataDir,modes:new Map()})
    const rpc=(type,args)=>bridge.rpc({id,cmd:{type,...args}})
    await bridge.connect({id,cwd})
    async function ask(message){
      const index=received.length
      await rpc('prompt',{message,streamingBehavior:'followUp'})
      for(let i=0;i<90;i++){
        await new Promise(r=>setTimeout(r,100));if(requestError)throw requestError
        if((await rpc('get_state')).isSettled)break
      }
      // OMP may ask the configured vision role to describe an image before
      // delivering a text-only prompt. Both roles point to this loopback fixture.
      assert(received.length>index&&received.length<=index+3)
      return received.at(-1)
    }
    const original=await ask('Inspect.\n'+files.map(fileMention).join('\n'))
    const combined=original.parts.map(p=>p.text).join('\n')
    for(const token of ['FILE_CONTENT_932','Preview grid: 6 frames','audio/wav'])assert(combined.includes(token),`Missing ${token} in ${combined.slice(-500)}`)
    assert.equal(original.images,2);assert.equal(original.videos,0)
    const msgs=(await rpc('get_messages')).messages
    const attachedFiles=msgs.flatMap(m=>m.role==='fileMention'?m.files:m.customType==='forge-file-mention'?m.details.files:[])
    assert(attachedFiles.some(f=>f.video?.metadata&&f.video.sourcePath===files[1]&&f.video.preview?.data))
    const reference=attachedFiles.find(f=>f.path===files[2])?.audio
    assert.equal(reference?.sourcePath,files[2])
    assert.equal(reference.mimeType,'audio/wav')
    assert.equal(reference.durationSeconds,1)
    assert(!('data' in reference)&&!('blob' in reference))
    await rpc('set_model',{provider:'demo-local',modelId:'demo-strata'})
    const media=await ask('Check preserved media')
    assert.equal(media.videos,plugin?1:0);assert.equal(media.images,plugin?1:2)
    if(plugin)assert.equal(media.parts.find(p=>p.type==='video_url').video_url.url,files[1])
    const extra=path.join(cwd,'path only.mp4')
    fs.copyFileSync(files[1],extra)
    const only=await ask(`${pathOnlyHeader}\n${extra}`)
    assert.equal(only.videos,media.videos);assert.equal(only.images,media.images)
    assert(only.parts.some(p=>p.text?.includes(extra)))
    assert(!only.parts.some(p=>p.video_url?.url===extra))
    const attached=await ask(fileMention(extra))
    assert.equal(attached.videos,plugin?2:0);assert.equal(attached.images,plugin?1:3)
    if(plugin){
      await rpc('prompt',{message:'/nv off'})
      const off=await ask('Check preview fallback')
      assert.equal(off.videos,0);assert.equal(off.images,3)
    }
    await rpc('set_model',{provider:'demo-local',modelId:'demo-worker'})
    const plain=await ask('Check text fallback')
    assert.equal(plain.model,'demo-worker');assert.equal(plain.images+plain.videos+plain.audio,0)
    await rpc('set_model',{provider:'demo-audio',modelId:responses.model})
    const historical=await ask('Check audio references after model change')
    assert.equal(historical.model,responses.model);assert.equal(historical.audio,0)
    assert(historical.parts.some(p=>p.text?.includes('audio/wav')&&p.text.includes('未附带原声')))
    const originalWav=fs.readFileSync(files[2]),url='data:audio/wav;base64,'+originalWav.toString('base64')
    for(const message of [`Listen.\n\n${audioHeader}\n${files[2]}`,`Listen again @${path.basename(files[2])}.`,fileMention(files[2])]){
      const current=await ask(message)
      assert.equal(current.audio,1,'Expected only the current attachment')
      assert(current.parts.some(p=>p.type==='input_audio'&&p.audio_url===url),'Provider did not receive the original WAV data')
    }
    const pathOnly=await ask(`${pathOnlyHeader}\n${files[2]}`)
    assert.equal(pathOnly.audio,0)
    const entries=(await rpc('get_messages')).messages.flatMap(m=>m.role==='fileMention'?m.files:m.customType==='forge-file-mention'?m.details.files:[])
    const recordings=entries.filter(f=>f.audio)
    assert.equal(recordings.length,4)
    for(const {audio} of recordings){
      assert.equal(audio.sourcePath,files[2]);assert.equal(audio.durationSeconds,1)
      assert(!('data' in audio)&&!('blob' in audio))
    }
    await bridge.release({id});bridge=null
    checkAudioStorage(originalWav)
    console.log('OMP media history, transient WAV delivery, path-only mode and session storage OK')
  }finally{
    try{await bridge?.release({id})}finally{server.close();server.closeAllConnections();process.chdir(root);fs.rmSync(base,{recursive:true,force:true,maxRetries:6})}
  }
}
module.exports={checkAudioStorage}
if(require.main===module)test().catch(e=>{console.error(String(e.stack||e).slice(0,600));process.exitCode=1})
