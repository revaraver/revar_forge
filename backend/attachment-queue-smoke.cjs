'use strict'
// node backend/attachment-queue-smoke.cjs — real OMP queue, disposable profile and loopback provider.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http')
const {randomUUID}=require('node:crypto'),{once}=require('node:events'),{setTimeout:delay}=require('node:timers/promises')
const assert=require('node:assert/strict'),{profile,respond,text}=require('./fuse-smoke.cjs'),make=require('./omp.cjs')
const {audioHeader,fileMention,videoHeader}=require('../src/attachmentPaths.mjs')
const {checkAudioStorage}=require('./attachment-wire-smoke.cjs'),responses=require('./summary-wire-smoke.cjs')
const {execFileSync}=require('node:child_process')

function mediaFixtures(cwd){
  const models=path.join(process.env.PI_CODING_AGENT_DIR,'models.yml'),config=JSON.parse(fs.readFileSync(models))
  const provider=config.providers['demo-local']
  provider.models[0].input=['text','image']
  config.providers['demo-audio']={...provider,api:'openai-responses',models:[{
    ...provider.models[0],id:responses.model,name:responses.model,input:['text','image','audio']}]}
  fs.writeFileSync(models,JSON.stringify(config))
  const files=['queued video.mp4','queued audio.wav','withdrawn audio.wav'].map(name=>path.join(cwd,name))
  execFileSync('ffmpeg',['-nostdin','-v','error',
    '-f','lavfi','-i','testsrc2=size=128x96:duration=3:rate=6',
    '-f','lavfi','-i','sine=frequency=440:duration=1',
    '-f','lavfi','-i','sine=frequency=880:duration=1',
    '-map','0:v',files[0],'-map','1:a',files[1],'-map','2:a',files[2]
  ],{windowsHide:true,timeout:8000,stdio:'pipe'})
  return files
}

async function test(){
  const root=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-attachment-queue-'))
  const cwd=path.join(base,'project'),dataDir=path.join(base,'data'),id=randomUUID()
  const received=[],failure=Promise.withResolvers()
  let bridge,hold,stage='startup'
  const timer=setTimeout(()=>failure.reject(Error(`Timed out during ${stage}`)),40000)
  const bounded=promise=>Promise.race([promise,failure.promise])
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST')return res.writeHead(404).end()
    try{
      let buf='';for await(const chunk of req)buf+=chunk
      const body=JSON.parse(buf)
      const parts=(body.messages||body.input).filter(m=>m.role==='user'||m.role==='developer').flatMap(m=>
        typeof m.content==='string'?[{text:m.content}]:m.content)
      received.push({user:parts.map(part=>part.text).join('\n'),
        audio:parts.filter(part=>part.type==='input_audio').map(part=>part.audio_url),
        images:parts.filter(part=>part.type==='image_url'||part.type==='input_image').map(part=>part.image_url.url||part.image_url)})
      const reply=()=>body.input
        ? responses.respond(res,()=>{},{deltas:responses.parts.map(()=>({promise:Promise.resolve()})),end:{promise:Promise.resolve()}}).catch(failure.reject)
        : respond(res,body,text('OK'))
      if(hold){hold.resolve(reply);hold=null}
      else reply()
    }catch(error){failure.reject(error);res.writeHead(400).end()}
  })
  try{
    server.listen(0,'127.0.0.1');await bounded(once(server,'listening'))
    profile(base,cwd,dataDir,server.address().port)
    process.env.OMP_DAEMON_DIR=path.join(base,'daemon')
    stage='media fixtures'
    const [video,audio,withdrawn]=mediaFixtures(cwd)
    stage='connect'
    bridge=make({broadcast:()=>{},ompPath:process.env.FORGE_OMP,dataDir,modes:new Map()})
    const rpc=(type,args)=>bounded(bridge.rpc({id,cmd:{type,...args}}))
    await bounded(bridge.connect({id,cwd}))
    async function busy(){
      const first=hold=Promise.withResolvers()
      await rpc('prompt',{message:`Hold for ${stage}`})
      const reply=await bounded(first.promise)
      assert((await rpc('get_state')).isStreaming,`${stage} was not busy`)
      return reply
    }
    async function settledFiles(){
      while(!(await rpc('get_state')).isSettled)await delay(50)
      const history=(await rpc('get_messages')).messages
      return history.flatMap(m=>m.role==='fileMention'?m.files:m.customType==='forge-file-mention'?m.details.files:[])
    }
    let passed=true
    for(const mode of ['idle','followUp','steer']){
      stage=mode
      const filename=`${mode} sample.txt`,file=path.join(cwd,filename),marker=`CONTENT_${randomUUID()}`
      fs.writeFileSync(file,marker)
      const tag=`CHECK_${mode}`,message=`${tag}\n${fileMention(file)}`
      let queued
      const reply=mode==='idle'?null:await busy()
      const index=received.length
      try{
        await rpc('prompt',{message,streamingBehavior:mode==='idle'?'followUp':mode})
        if(reply){
          const queue=(await rpc('get_state')).queuedMessages
          queued=queue[mode==='steer'?'steering':'followUp'].some(item=>item.includes(tag))
        }
      }finally{reply?.()}
      const mention=(await settledFiles()).filter(f=>f.path===file).length===1
      const sent=received.find(({user},i)=>i>=index&&user.includes(tag))?.user
      const content=!!sent?.includes(marker),literal=!!sent?.includes(fileMention(file))
      console.log(`${mode} queued=${queued??'n/a'} delivered=${!!sent} literalRef=${literal} fileMention=${mention} content=${content}`)
      if(queued===false||!mention||!content||sent.split(marker).length!==2)passed=false
    }
    stage='promote media and withdraw'
    const model={provider:'demo-audio',modelId:responses.model}
    await rpc('set_model',model)
    const tag='CHECK_media',message=`${tag}\n\n${audioHeader}\n${audio}\n\n${videoHeader}\n${video}`
    const cancel=`CHECK_withdrawn\n\n${audioHeader}\n${withdrawn}`
    const reply=await busy(),index=received.length
    try{
      for(const item of [message,cancel])await rpc('prompt',{message:item,streamingBehavior:'followUp'})
      const before=(await rpc('get_state')).queuedMessages
      assert.deepEqual(before.followUp,[message,cancel])
      assert((await rpc('remove_queued_message',{message:cancel,queue:'followUp'})).removed)
      assert((await rpc('promote_queued_message',{message})).promoted)
      const after=(await rpc('get_state')).queuedMessages
      assert.deepEqual(after.followUp,[])
      assert.deepEqual(after.steering,[message])
    }finally{reply()}
    const files=await settledFiles()
    assert(!files.some(f=>f.path===withdrawn),'Withdrawn file in history')
    const videos=files.filter(f=>f.path===video),audios=files.filter(f=>f.path===audio)
    assert.equal(videos.length,1)
    assert.equal(videos[0].video.sourcePath,video)
    assert.equal(audios.length,1)
    const preview=videos[0].video?.preview?.data
    const reference=audios[0].audio,original=fs.readFileSync(audio),url='data:audio/wav;base64,'+original.toString('base64')
    assert(preview,'Missing stored video preview')
    assert.equal(reference?.sourcePath,audio)
    assert.equal(reference.mimeType,'audio/wav');assert.equal(reference.durationSeconds,1)
    assert(!('data' in reference)&&!('blob' in reference))
    assert.equal(received.length-index,1,'Expected one request after promotion')
    const {user,images}=received[index]
    assert(received[index].audio.length===1&&received[index].audio[0]===url,'Expected only the promoted WAV')
    assert(!user.includes('CHECK_withdrawn')&&!user.includes(path.basename(withdrawn)),'Withdrawn prompt reached provider')
    for(const token of [tag,'Preview grid: 6 frames','audio/wav'])assert.equal(user.split(token).length,2,`Expected one ${token}`)
    assert.equal(images.length,1)
    assert(images[0].startsWith('data:image/')&&images[0].endsWith(`,${preview}`),'Provider preview differs from history')
    console.log('followUp -> steer delivered once, video preview=1 audio=1 withdrawn=0')
    for(const mode of ['followUp','steer']){
      stage=`queued audio @mention via ${mode}`
      const unhold=await busy(),before=received.length
      assert.equal(received.at(-1).audio.length,0,'Historical audio was replayed')
      try{await rpc('prompt',{message:`CHECK_${mode}_wave ${fileMention(audio)}`,streamingBehavior:mode})}
      finally{unhold()}
      await settledFiles()
      assert.equal(received.length-before,1)
      const current=received[before]
      assert(current.user.includes(`CHECK_${mode}_wave`))
      assert(current.audio.length===1&&current.audio[0]===url,`Missing or repeated ${mode} WAV`)
    }
    stage='resume with queued media'
    await bridge.release({id})
    checkAudioStorage(original)
    fs.unlinkSync(video);fs.unlinkSync(audio)
    await bounded(bridge.connect({id,cwd,sid:id}))
    await rpc('set_model',model)
    const snapshot=await settledFiles()
    assert(snapshot.some(f=>f.path===video&&f.video?.preview?.data===preview),'Missing video snapshot after resume')
    assert.deepEqual(snapshot.find(f=>f.path===audio)?.audio,reference)
    await rpc('prompt',{message:'Check restored attachments'})
    await settledFiles()
    const restored=received.at(-1)
    assert(restored.user.includes('Check restored attachments')&&restored.user.includes('audio/wav'))
    assert(restored.user.includes('未附带原声')&&restored.user.includes(audio))
    assert.equal(restored.audio.length,0,'Audio was replayed after resume')
    assert(restored.images.length===1&&restored.images[0].endsWith(`,${preview}`))
    console.log('Queued video preview and audio references survived restart without replaying audio')
    if(!passed)process.exitCode=1
  }finally{
    clearTimeout(timer)
    server.close();server.closeAllConnections()
    try{
      const [worker]=await bridge?.workers()||[]
      if(worker){
        const stop=setTimeout(()=>{
          const [current]=bridge.shutdownWorkers()
          if(current?.forceable)bridge.forceWorker(current).catch(error=>console.error(String(error).slice(0,200)))
        },4000)
        try{await bridge.release({id,expected:worker,interrupt:true})}finally{clearTimeout(stop)}
      }
    }finally{
      process.chdir(root);fs.rmSync(base,{recursive:true,force:true,maxRetries:6})
    }
  }
}
test().catch(error=>{console.error(String(error.stack||error).slice(0,500));process.exitCode=1})
