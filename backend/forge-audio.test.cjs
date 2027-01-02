'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const {randomUUID}=require('node:crypto')
const {registerAudio,transientAudio,restoreAudio,transientVideoResult,clearAudio}=require('./forge-audio.mjs')
const image={type:'image',data:'image-data',mimeType:'image/png'}
const clip=(durationSeconds,data='QUJD')=>({type:'audio',mimeType:'audio/wav',data,durationSeconds})
function session(t){
  const hooks={},id=randomUUID(),ctx={sessionManager:{getSessionId:()=>id}}
  registerAudio({on:(type,fn)=>{hooks[type]=fn}})
  t.after(()=>clearAudio(ctx))
  const store=(...content)=>({role:'toolResult',...hooks.tool_result({content,details:{videoId:'v'}},ctx)})
  const project=messages=>hooks.context({messages},ctx)?.messages??messages
  const end=stopReason=>hooks.message_end({message:{role:'assistant',stopReason}},ctx)
  const wire = input=>hooks.before_provider_request({payload:{input}},{...ctx,model:{compat:{supportsVideoRead:true}}})?.input ?? input
  return {store,project,end,ctx,wire}
}

test('旧版 14 段 WAV 与原生音轨均不随纯文本追问重放，图片、时码和消息不受影响',t=>{
  const {project}=session(t)
  const inputs=[8,6,...Array(12).fill(120)].map((s,i)=>({role:'toolResult',content:[{type:'text',text:`${i}–${i+s}s`},clip(s),image]}))
  const native={role:'toolResult',content:[],providerMetadata:{type:'video_read',output:{frames:[image],audio:{audio_url:'data:audio/wav;base64,QUJD'}}}}
  const user={role:'user',content:'发生什么了？'}
  const custom={role:'custom',customType:'audio-attachment',content:[clip(10),image]}
  const oldUser={role:'user',content:[clip(10),image]}
  const result=project([...inputs,custom,oldUser,native,user])
  assert.equal(result.at(-4).content[1],image)
  assert.equal(result.at(-3).content[1],image)
  assert(!JSON.stringify(result).includes('QUJD'))
  assert.deepEqual(result.at(-2).providerMetadata.output.frames,[image])
  assert.equal(result.at(-1),user)
  for(const [i,m] of inputs.entries()){
    assert.equal(result[i].content[0],m.content[0]);assert.equal(result[i].content[2],image)
    assert.equal(m.content[1].type,'audio');assert.match(result[i].content[1].text,/未随本次/)
  }
})

test('原生视频只发送当前批次音轨，缓存的旧片段保留画面且不改写原请求',t=>{
  const {ctx,project,end,wire}=session(t)
  function clipResult(id,frames) {
    const output={frames,audio:{start_seconds:2,audio_url:`data:audio/wav;base64,${id}`}}
    const saved=transientVideoResult(ctx,{role:'toolResult',toolCallId:id+'|vrc_'+id,details:{endSeconds:4},providerMetadata:{type:'video_read',output}})
    return {type:'video_read_call_output',call_id:id,output:project([saved])[0].providerMetadata.output}
  }
  const first=clipResult('AAAA',[image]),second=clipResult('BBBB')
  const original=[first,second]
  assert.equal(wire(original),original)
  end('toolUse')
  const third=clipResult('CCCC',[image])
  const next=wire([...original,third])
  assert.deepEqual(next[0].output,{frames:[image]})
  assert.match(next[1].output,/未随本次/)
  assert.equal(next[2].output.audio.audio_url,'data:audio/wav;base64,CCCC')
  assert.equal(original[0].output.audio.audio_url,'data:audio/wav;base64,AAAA')
})

test('十个并行片段共 20 分钟，拒绝多余片段，下一批可继续，失败后不重发',t=>{
  const {store,project,end}=session(t)
  const batch=Array.from({length:11},()=>store(clip(120)))
  assert(!JSON.stringify(batch).includes('QUJD'))
  const output=project(batch)
  assert.equal(output.filter(m=>m.content[0].type==='audio').length,10)
  assert.deepEqual(project(output),output)
  assert.match(output[10].content[0].text,/未发送/)
  end('toolUse')
  assert(!JSON.stringify(project(output)).includes('QUJD'))
  const more=store(clip(120),image)
  const second=project([...batch,more])
  assert.equal(second.filter(m=>m.content[0].type==='audio').length,1)
  assert.equal(second.at(-1).content[1],image)
  end('error')
  assert(!JSON.stringify(project([more])).includes('QUJD'))
})

test('附件、视频和读文件共用 50 MiB 预算，跨对话和冷重开不能重用音频',t=>{
  const {ctx,store,project,end}=session(t),other=session(t)
  const item=clip(30,'A'.repeat(50*1024*1024-'data:audio/wav;base64,'.length))
  const ref=transientAudio(ctx,item)
  assert.equal(restoreAudio(ctx,ref),item)
  assert.equal(restoreAudio(other.ctx,ref),undefined)
  assert.match(project([store(clip(5))])[0].content[0].text,/未发送/)
  end('stop')
  assert.equal(restoreAudio(ctx,ref),undefined)
  const output={frames:[image],audio:{start_seconds:2,audio_url:'data:audio/wav;base64,QUJD'}}
  const saved=transientVideoResult(ctx,{role:'toolResult',details:{endSeconds:4},providerMetadata:{type:'video_read',output}})
  assert(!JSON.stringify(saved).includes('QUJD'))
  assert.deepEqual(project([saved])[0].providerMetadata.output,output)
  assert.deepEqual(other.project([saved])[0].providerMetadata.output,{frames:[image]})
  end('stop')
  assert.deepEqual(project([saved])[0].providerMetadata.output,{frames:[image]})
})
