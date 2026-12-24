'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const { registerSkillChecks, skillStatus, searchNote, runsAsr, checkClaim } = require('./skill-inventory.cjs')
const asr = 'demo-transcriber', uri = `skill://${asr}`
const prompt = [`<skills>\n- ${asr}: audio/video transcription\n- project: sample\n</skills>`]
function fixture() {
  return {skills: [{name: asr, filePath:'D:/profile/skills/asr/SKILL.md'}, {name:'project',source:'project'},
    {name:'manual',hide:true}, {name:'extension-hidden'}], getSystemPrompt:()=>prompt}
}
test('live registry includes project skills, reports manual names only on exact query, follows reloads',()=>{
  const ctx = fixture()
  assert.deepEqual(skillStatus(ctx).skills.map(x=>x.name),[asr,'project'])
  assert.equal(skillStatus(ctx,'project').skills[0].source,'project')
  for(const name of ['manual','extension-hidden']) {
    const s = skillStatus(ctx,name)
    assert.equal(s.loaded,true)
    assert.equal(s.skills[0].inPrompt,false)
  }
  ctx.skills.shift()
  assert.equal(skillStatus(ctx,asr).loaded,false)
  assert.equal(skillStatus(ctx,'disabled').loaded,false)
  assert.equal(skillStatus({},asr).loaded,null)
  assert.equal(skillStatus({skills:ctx.skills},'project').skills[0].inPrompt,null)
  assert.deepEqual(skillStatus(ctx,undefined,[]).skills,[])
})
test('original root search pipeline and failed search keep accurate diagnostics',()=>{
  const input = {command:`set -e\nfind / -iname 'SKILL.md' -o -iname '*transcrib*' 2>/dev/null | head -200\ncommand -v whisper`}
  const note = searchNote({input,toolName:'bash',isError:false},fixture())
  assert.match(note.additionalContext,/拒绝.*掩盖/)
  assert.ok(note.additionalContext.includes(`转写前先 read ${uri}`))
  assert.doesNotMatch(note.additionalContext,/manual|extension-hidden/)
  for(const toolName of ['glob','find','grep'])assert.match(searchNote({toolName,input:{pattern:'**/SKILL.md'},isError:true},fixture()).additionalContext,/失败.*project/)
  assert.equal(searchNote({toolName:'bash',input:{command:'echo SKILL.md'}},fixture()),undefined)
  assert.equal(searchNote({toolName:'grep',input:{pattern:'console.log'}},fixture()),undefined)
})
test('ASR CLI calls vs probes and file searches',()=>{
  for (const cmd of ['whisper file.mp3','python -m whisper audio.wav','demucs input.wav',`powershell.exe -NoProfile -Command '$audio="file"; whisper.exe $audio --model turbo'`])assert.ok(runsAsr(cmd),cmd)
  for (const cmd of ['command -v whisper || true','whisper --help | head','rg whisper src','Get-Command whisper','echo whisper foo','whisper.exe -h'])assert.ok(!runsAsr(cmd),cmd)
})
test('read before execution, no release on failure, partial read, or new turn',()=>{
  const events = {}, ctx = fixture()
  registerSkillChecks({on:(name,fn)=>events[name]=fn})
  const call = ()=>events.tool_call({toolName:'bash',input:{command:'whisper file.wav'}},ctx)
  const read = (path,isError)=>events.tool_result({toolName:'read',input:{path},isError,content:[{type:'text',text:'body'}]},ctx)
  const start = ()=>events.before_agent_start({prompt:'提取文字稿',systemPrompt:prompt},ctx)
  assert.ok(start().message.content.includes(uri))
  assert.ok(call().reason.includes(uri))
  read(uri,true)
  read(`${uri}:1-2`,false)
  read('skill://project',false)
  assert.ok(call().block)
  read(uri,false)
  assert.equal(call(),undefined)
  ctx.skills[0].filePath='D:/project/skills/replacement/SKILL.md'
  assert.ok(call().block)
  read(ctx.skills[0].filePath,false)
  assert.equal(call(),undefined)
  start()
  assert.ok(call().block)
  ctx.skills[0].hide=true
  assert.equal(start(),undefined)
  assert.equal(call(),undefined)
})
test('public transcription skills follow descriptions and reloads without exposing private metadata',()=>{
  const events = {}, skill = {name:'demo-asr',description:'用离线模型转写语音、歌词或视频字幕。',filePath:'D:/private/SKILL.md'}
  const ctx = {skills:[{name:'media'},skill],getSystemPrompt:()=>'<skills>\n- media: Transcribe local audio files.\n- demo-asr: 离线工具\n</skills>'}
  registerSkillChecks({on:(name,fn)=>events[name]=fn})
  const start = ()=>events.before_agent_start({prompt:'人声分离'},ctx).message.content
  const claim = ()=>checkClaim({content:[{type:'text',text:'没有视频转写技能'}]},ctx).content[0].text
  assert.match(start(),/skill:\/\/demo-asr/)
  assert.match(claim(),/skill:\/\/demo-asr/)
  assert.deepEqual(skillStatus(ctx).skills,[{name:'media',inPrompt:true},{name:'demo-asr',inPrompt:true}])
  ctx.skills.pop()
  assert.match(start(),/skill:\/\/media/)
  assert.match(claim(),/skill:\/\/media/)
})
test('ordinary, hidden, unlisted and unloaded skills cannot trigger a transcription guard or correction',()=>{
  const events = {}, description = 'Transcribe local audio files.'
  const ctx = {skills:[{name:'media'},{name:'demo-asr'},{name:'manual',description,hide:true},{name:'unlisted',description}],
    getSystemPrompt:()=>`<skills>\n- media: Edit video, run Demucs and extract Whisper timestamps.\n- demo-asr: Manage GPU workloads including ASR.\n- manual: ${description}\n- disabled: ${description}\n</skills>`}
  registerSkillChecks({on:(name,fn)=>events[name]=fn})
  assert.equal(events.before_agent_start({prompt:'提取文字稿'},ctx),undefined)
  assert.equal(events.tool_call({toolName:'bash',input:{command:'whisper file.wav'}},ctx),undefined)
  assert.equal(checkClaim({content:[{type:'text',text:'没有视频转写技能'}]},ctx),undefined)
  const note = searchNote({toolName:'find',input:{pattern:'SKILL.md',i:'查找转写技能'}},ctx)
  assert.doesNotMatch(note.additionalContext,/skill:\/\/|manual|unlisted|disabled/)
})
test('clearly attributed contradiction only, original text, tool blocks and quotations intact',()=>{
  const ctx = fixture(), tool={type:'toolCall',name:'bash'}
  const check = text=>checkClaim({content:[{type:'text',text},tool]},ctx)
  for(const s of ['本地没有发现专门的视频转写 skill 包，但已经有 Whisper CLI','本地没有找到专门的视频转写 skill 包，但现有的 Whisper','当前没有 skill','没有 project 技能']) {
    const result = check(s)
    assert.ok(result.content[0].text.startsWith(s));assert.match(result.content[0].text,/Forge 技能核对/);assert.equal(result.content[1],tool)
  }
  for(const s of ['用户说“没有技能”','没有另外一个技能','上次没找到技能。','```\n没有技能\n```','没有技能吗？','没有技能文件的权限'])assert.equal(check(s),undefined,s)
})
