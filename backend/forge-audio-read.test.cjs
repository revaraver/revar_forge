'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {execFileSync}=require('node:child_process')
const {readAudio}=require('./forge-audio-read.mjs')

function fixture(t) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'forge-slice-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true,maxRetries:4}))
  const generate=(...args)=>execFileSync('ffmpeg',['-v','error','-nostdin','-f','lavfi','-i',...args],{cwd,windowsHide:true,timeout:10000})
  const read=(name,opts,signal)=>readAudio({action:'read',path:name,...opts},cwd,signal)
  return {cwd,generate,read}
}

test('超过 20 分钟的音频可直接定位尾段，短尾按实际解码长度记账，无中间文件',async t=>{
  const {cwd,generate,read}=fixture(t),file='长录音 1.flac'
  // Silence followed by a steady tone. A reader that always takes the first
  // second, or returns the wrong side of the seek point, fails the energy check.
  generate('sine=sample_rate=24000:duration=1','-af','adelay=1201000',file)
  const before=fs.statSync(path.join(cwd,file))
  await assert.rejects(read(file),/120 秒/)
  await assert.rejects(read(file,{start_seconds:100,end_seconds:221}),/120 秒/)
  const {content,details}=await read(file,{start_seconds:1200.5,end_seconds:1210})
  assert.equal(details.end_seconds,1202)
  assert.equal(content[1].durationSeconds,1.5)
  const wav=Buffer.from(content[1].data,'base64')
  assert.equal(wav.readUInt32LE(40),72000)
  assert(wav.subarray(44,24044).every(value=>!value))
  assert(wav.subarray(24044).some(value=>value))
  assert.deepEqual(fs.readdirSync(cwd),[file])
  assert.equal(fs.statSync(path.join(cwd,file)).mtimeMs,before.mtimeMs)
})

test('短音效整段、取消、越界、已移动和无声文件',async t=>{
  const {generate,read}=fixture(t)
  generate('sine=sample_rate=24000:duration=0.1','短.wav')
  assert.equal((await read('短.wav')).content[1].durationSeconds,0.1)
  await assert.rejects(read('短.wav',{start_seconds:-1}),/非负/)
  await assert.rejects(read('短.wav',{start_seconds:1,end_seconds:1}),/晚于/)
  await assert.rejects(read('短.wav',{start_seconds:2}),/超出/)
  await assert.rejects(read('短.wav',{},AbortSignal.abort()),{name:'AbortError'})
  await assert.rejects(read('不存在.mp3'),/找不到/)
  await assert.rejects(read('https://example.invalid/track.wav'),/本地/)
  await assert.rejects(read('note.txt'),/本地/)
  generate('testsrc2=size=32x32:duration=0.25','silent.mp4')
  assert.equal((await read('silent.mp4',{action:'metadata'})).details.has_audio,false)
  await assert.rejects(read('silent.mp4'),/没有音轨/)
})

test('时间线区分查信息、原声时间范围和超限片段',async()=>{
  const {toolSummary}=await import('../src/toolSummary.js')
  const args={action:'read',path:'file.ogg',start_seconds:3,end_seconds:45}
  const info=toolSummary('forge_audio_read',args,{details:{end_seconds:42,forgeAudioRefs:[{omitted:'预算不足'}]}})
  assert.equal(info.detail,'音频 · 3–42 秒 · 超限未附加')
  assert.deepEqual(info.files,['file.ogg'])
  assert.equal(toolSummary('forge_audio_read',{...args,action:'metadata'}).detail,'媒体信息')
})
