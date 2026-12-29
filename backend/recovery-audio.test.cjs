'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {registerAudioRecovery}=require('./forge-audio-recovery.mjs')
const {transientAudio,restoreAudio,clearAudio}=require('./forge-audio.mjs')
const url='data:audio/wav;base64,QUJD'
const audio={type:'input_audio',audio_url:url}
const payload={input:[{role:'user',content:[audio]}]}

function run(){
  const hooks={},sid='session',model={id:'model',provider:'local'}
  const ctx={agent:{kind:'main'},sessionManager:{getSessionId:()=>sid},model,hasPendingMessages:()=>false}
  registerAudioRecovery({on:(type,fn)=>{hooks[type]=fn}},()=>{ctx.recovering=true})
  const message={role:'assistant',content:[],model:model.id,provider:model.provider,stopReason:'error',errorStatus:400,errorMessage:'400 (code=audio_too_large)'}
  const send=payload=>hooks.before_provider_request({payload},ctx)
  const stop=(options={})=>hooks.session_stop({last_assistant_message:message,session_id:sid,signal:new AbortController().signal,...options},ctx)
  return {send,stop,message,ctx}
}

test('普通音频和原生视频仅在错误转储中去除原声，保留帧、说明和错误诊断',()=>{
  const frames=[{image_url:'data:image/jpeg;base64,REVG',timestamp_seconds:1}]
  const input=[{role:'user',content:[{type:'input_text',text:'listen'},audio]},
    {type:'video_read_call_output',output:{frames,audio:{audio_url:url,start_seconds:1}}}]
  const request=run().send({input})
  assert.deepEqual(JSON.parse(JSON.stringify(request)),{input})
  const dump=JSON.stringify({body:{...request},errorResponse:{status:400}})
  assert(!dump.includes(url))
  const {body,errorResponse}=JSON.parse(dump)
  assert.deepEqual(body.input[1].output.frames,frames)
  assert.equal(body.input[0].content[0].text,'listen')
  assert.equal(errorResponse.status,400)
  assert.equal(JSON.parse(JSON.stringify(request)).input[1].output.audio.audio_url,url)
})

test('原生视频单独触发一次续接并清除暂存原声',t=>{
  const {send,stop,ctx,message}=run()
  t.after(()=>clearAudio(ctx))
  const reference=transientAudio(ctx,{data:'QUJD',mimeType:'audio/wav'})
  const video={input:[{type:'video_read_call_output',output:{audio:{audio_url:url}}}]}
  send(video)
  message.errorMessage='Combined audio input is too large.'
  assert.equal(stop()?.continue,true)
  assert.equal(ctx.recovering,true)
  assert.equal(restoreAudio(ctx,reference),undefined)
  send(video)
  assert.equal(stop(),undefined)
})

test('已取消、已有续接、排队、切换会话、已产生输出或无实际音频均不续接',()=>{
  for(const options of [{signal:AbortSignal.abort()},{stop_hook_active:true},{session_id:'other'}]){
    const {send,stop}=run();send(payload);assert.equal(stop(options),undefined)
  }
  for(const change of [{stopReason:'aborted'},{model:'other'},{content:[{type:'toolCall'}]},
    {content:[{type:'text',text:'partial'}]},{errorStatus:413,errorMessage:'Payload too large'}]){
    const {send,stop,message}=run();send(payload);Object.assign(message,change);assert.equal(stop(),undefined)
  }
  const {send,stop,ctx}=run()
  send(payload);send({input:[]});assert.equal(stop(),undefined)
  send(payload);ctx.hasPendingMessages=()=>true;assert.equal(stop(),undefined)
})
