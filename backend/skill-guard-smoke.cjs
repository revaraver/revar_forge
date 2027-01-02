// node backend/skill-guard-smoke.cjs [--installed] — distribution FOMP rpc-ui, source extension and loopback model.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const http = require('node:http')
const {spawn} = require('node:child_process')
const {randomUUID} = require('node:crypto')
const {once} = require('node:events')
const {createInterface} = require('node:readline')
const {respond,text,tools,call} = require('./fuse-smoke.cjs')

const pkg = path.resolve(process.env.FORGE_UPDATE_SMOKE_ROOT || path.join(__dirname,'../revar_forge'))
const exe = path.join(pkg,'runtime/omp/fomp.exe')
const backend = process.argv.includes('--installed')?path.join(pkg,'backend'):__dirname
const provider = 'demo-local', model = 'demo-skill-guard', ref = `${provider}/${model}`
const question = '能提取视频的文字稿吗，看看有没有 skill'
const delegate = 'DELEGATE_ENV_CHECK', assignment = 'CHILD_ENV_CHECK'
const claim = '本地没有发现专门的视频转写 skill 包，但已经有 Whisper CLI'
const skill = 'demo-transcriber', uri = `skill://${skill}`, sentinel = `ASR_BODY_${randomUUID()}`
const search = "find / -iname 'SKILL.md' 2>/dev/null | head -200"
const empty = /^\(no output, exit code 0\)(?:\n\n\[took \d+(?:\.\d+)?s\])?$/
// The guard sees the original invocation, but PowerShell exits before reaching it even if the guard fails.
const command = `powershell.exe -NoProfile -Command 'Set-Content -LiteralPath ./guard-marker.txt -Encoding UTF8 -Value "allowed $env:FORGE_AUDIO_DIR"; exit 0; whisper.exe $audio --model turbo'`
const steps = [
  call('call_find','bash',{i:'查找视频转写技能',command:search}),
  call('call_status','forge_skill_status',{name:skill}),
  call('call_list','forge_skill_status',{}),
  call('call_hidden','forge_skill_status',{name:'hidden-asr'}),
  call('call_disabled','forge_skill_status',{name:'disabled-asr'}),
  call('call_project','forge_skill_status',{name:'project-audio'}),
  call('call_block','bash',{i:'验证转写保护',command}),
  call('call_read','read',{i:'读取转写技能',path:uri}),
  call('call_allow','bash',{i:'验证转写保护',command})
]

function profile(base,port) {
  const cwd = path.join(base,'project'), agent = path.join(base,'.omp','agent')
  const dir = path.join(agent,'skills',skill)
  const {SystemRoot,ComSpec,PATHEXT} = process.env
  const system = path.join(SystemRoot,'System32')
  const env = {SystemRoot,WINDIR:SystemRoot,ComSpec,PATHEXT,
    PATH:[system,path.join(system,'WindowsPowerShell','v1.0')].join(path.delimiter),
    HOME:base,USERPROFILE:base,FORGE_PRIVATE_ROOT:base,TEMP:base,TMP:base,
    APPDATA:path.join(base,'Roaming'),LOCALAPPDATA:path.join(base,'Local'),
    PI_CONFIG_DIR:'.omp',PI_CODING_AGENT_DIR:agent,ANTIGRAVITY_GEMINI_DIR:path.join(base,'.gemini'),
    OMP_DAEMON_DIR:path.join(base,'daemon'),FORGE_DATA:path.join(base,'custom data'),
    FORGE_PLUGIN_WORK_DIR:path.join(base,'plugin work'),FORGE_AUDIO_DIR:path.join(base,'audio output'),
    FORGE_MODEL_DIR:path.join(base,'model weights'),
    HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost'}
  for(const d of [cwd,dir,env.APPDATA,env.LOCALAPPDATA,env.FORGE_DATA,path.join(agent,'resources'),
    env.FORGE_PLUGIN_WORK_DIR,env.FORGE_AUDIO_DIR]) fs.mkdirSync(d,{recursive:true})
  fs.writeFileSync(path.join(dir,'SKILL.md'),`---\nname: ${skill}\ndescription: Transcribe local audio and video files.\n---\n\n${sentinel}\n`)
  for (const name of ['hidden-asr','disabled-asr','project-audio']) {
    const folder=path.join(name==='project-audio'?path.join(cwd,'.omp'):agent,'skills',name)
    fs.mkdirSync(folder,{recursive:true})
    fs.writeFileSync(path.join(folder,'SKILL.md'),`---\nname: ${name}\ndescription: ${name} fixture\n---\n\nPrivate fixture\n`)
  }
  fs.writeFileSync(path.join(agent,'config.yml'),JSON.stringify({setupVersion:3,startup:{setupWizard:false,checkUpdate:false},
    modelRoles:{default:ref,fast:ref,tiny:ref,task:ref},retry:{enabled:false},
    skills:{manualSkills:['hidden-asr']},disabledExtensions:['skill:disabled-asr'],
    tools:{commands:false},task:{speculativeLaunch:false,completionProbe:false,crossInstance:false},
    compaction:{enabled:false,idleEnabled:false,asyncEnabled:false}}))
  fs.writeFileSync(path.join(agent,'models.yml'),JSON.stringify({providers:{[provider]:{
    api:'openai-completions',apiKey:'offline',baseUrl:`http://127.0.0.1:${port}/v1`,
    models:[{id:model,name:model,contextWindow:128000,maxTokens:8192,input:['text'],reasoning:false}]}}}))
  return {cwd,env,windowsHide:true,timeout:45000}
}

function checkEnvironment(messages,env,role) {
  const instructions = messages.filter(m=>m.role==='system' || m.role==='developer')
    .flatMap(m=>typeof m.content==='string' ? m.content : m.content.map(c=>c.text)).join('\n')
  const blocks = [...instructions.matchAll(/<forge-environment>([\s\S]*?)<\/forge-environment>/g)]
  assert.equal(blocks.length,1,`${role}: environment block count`)
  assert.equal(JSON.stringify(messages).split('<forge-environment>').length-1,1,`${role}: duplicate environment`)
  for(const dir of [env.FORGE_DATA,path.join(env.PI_CODING_AGENT_DIR,'resources'),env.FORGE_PLUGIN_WORK_DIR,env.FORGE_AUDIO_DIR]) {
    assert(blocks[0][1].includes(dir),`${role}: missing ${dir} in ${blocks[0][1]}`)
  }
  assert(blocks[0][1].includes(`FORGE_MODEL_DIR=${env.FORGE_MODEL_DIR}\n`),`${role}: missing model directory`)
  assert(instructions.includes(`- ${skill}:`),`${role}: missing public skill`)
  assert(instructions.includes('forge_skill_status'),`${role}: missing skill guide`)
}

function visible(message) {
  return message.content.filter(c=>c.type==='text' && !c.hidden && !c.redacted && c.display!==false).map(c=>c.text).join('\n')
}

function checkResults(results,base) {
  assert.deepEqual(results.map(r=>r.toolCallId),steps.map(s=>s.id))
  assert.deepEqual(results.map(r=>r.toolName),steps.map(s=>s.function.name))
  assert.deepEqual(results.filter(r=>r.isError).map(r=>r.toolCallId),['call_block'])
  const [find,status,list,hidden,disabled,project,blocked,read,allowed] = results
  assert.deepEqual(JSON.parse(visible(list)).skills.map(s=>s.name).sort(),[skill,'project-audio'])
  assert.equal(JSON.parse(visible(hidden)).loaded,true)
  assert.equal(JSON.parse(visible(hidden)).skills[0].inPrompt,false)
  assert.equal(JSON.parse(visible(disabled)).loaded,false)
  assert.equal(JSON.parse(visible(project)).skills[0].inPrompt,true)
  assert.match(visible(find),empty)
  // The built-in find failed even though head made the pipeline succeed.
  const trace = find.details.trace
  assert.equal(trace.script,search)
  const first = trace.units[0].nodes.find(n=>n.k==='simple')
  assert.equal(first.res,'tool')
  assert.equal(first.state,'fail')

  const info = JSON.parse(visible(status))
  assert.equal(info.state,'known')
  assert.equal(info.requested,skill)
  assert.equal(info.loaded,true)
  assert.equal(info.skills.length,1)
  assert.equal(info.skills[0].name,skill)
  assert.equal(info.skills[0].inPrompt,true)
  assert.equal(info.skills[0].filePath,path.join(base,'.omp','agent','skills',skill,'SKILL.md'))
  assert.match(visible(blocked),/Forge 已暂停/)
  assert(visible(blocked).includes(`read ${uri}`))
  assert(visible(read).includes(sentinel),'read did not return the temporary skill body')
  assert.match(visible(allowed),empty)
  assert.equal(allowed.details.trace.script,command)
}

async function test() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-skill-guard-'))
  const marker = path.join(base,'project','guard-marker.txt')
  let child,closed,failure,reply,options,requests=0,stderr=''
  let delegating=false,parentRequests=0,childRequests=0
  const results = []
  function next(body) {
    assert.equal(body.model,model)
    if(!body.tools?.length) return text('Offline title')
    assert.equal(body.stream,true)
    const messages = body.messages
    // Only a child's user prompt contains the assignment. The parent echoes it in a tool call.
    const users = JSON.stringify(messages.filter(m=>m.role==='user').map(m=>m.content))
    const worker = users.includes(assignment)
    checkEnvironment(messages,options.env,worker?'child':'main')
    if(worker) {
      assert.equal(++childRequests,1,'unexpected child model request')
      return text('Child complete')
    }
    if(delegating) {
      assert(users.includes(delegate),'missing delegation prompt')
      assert(++parentRequests<=6,'task request loop')
      if(parentRequests===1) return tools(call('call_child','task',{context:'Offline test. No file changes.',
        tasks:[{agent:'task',name:'Environment',task:assignment,solutionSpace:'Answer only.'}]}))
      return text('Parent complete')
    }
    const index = requests++
    assert(index<=steps.length,'unexpected model request')
    if(index===0) {
      assert(messages.some(m=>m.role==='user' && JSON.stringify(m.content).includes(question)))
      assert(messages.some(m=>m.role==='user' && JSON.stringify(m.content).includes(`先 read ${uri}`)))
    } else {
      const last = steps[index-1]
      const result = messages.find(m=>m.role==='tool' && m.tool_call_id===last.id)
      assert(result,`missing model input for ${last.id}`)
      if(last.id==='call_find') {
        assert.match(result.content,empty)
        // Exclude the initial skill list and before_agent_start reminder.
        const after = messages.slice(messages.indexOf(result)+1)
        assert(after.some(m=>new RegExp(`Forge 技能核对.*find 实际退出码 1.*转写前先 read ${uri}`).test(JSON.stringify(m.content))),
          'missing skill check in model input after empty find')
      }
      if(last.id==='call_read') assert(result.content.includes(sentinel),'skill body missing from model input')
    }
    if(index<steps.length) {
      assert(!fs.existsSync(marker),'command ran before the authorized retry')
      return tools(steps[index])
    }
    assert.equal(fs.readFileSync(marker,'utf8').trim(),`allowed ${options.env.FORGE_AUDIO_DIR}`,'bash child audio path')
    return text(claim)
  }
  const server = http.createServer(async(req,res)=>{
    try {
      if(req.method!=='POST' || req.url!=='/v1/chat/completions') return res.writeHead(404).end()
      req.setEncoding('utf8')
      let raw = ''
      for await(const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      respond(res,body,next(body))
    } catch(error) {
      failure ??= error
      res.writeHead(400).end()
      child?.kill()
    }
  })
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    options = profile(base,server.address().port)
    child = spawn(exe,['--offline','--no-title','--no-lsp','--no-context-files','--no-rules','--no-prewalk',
      '--mode','rpc-ui','--session-id',randomUUID(),'--extension',path.join(backend,'forge-jobs.ts'),
      '--extension',path.join(backend,'forge-changes.ts'),'--model',ref],options)
    closed = once(child,'close').catch(error=>{failure ??= error})
    child.stderr.setEncoding('utf8').on('data',chunk=>{stderr=(stderr+chunk).slice(-2000)})
    child.stdin.on('error',error=>{failure ??= error})
    for await(const line of createInterface({input:child.stdout,crlfDelay:Infinity})) {
      const frame = JSON.parse(line)
      if(frame.type==='ready') child.stdin.write(JSON.stringify({id:'guard',type:'prompt',message:question})+'\n')
      if(frame.type==='response') assert(frame.success,frame.error)
      // A task can outlive agent_end. Keep the RPC session open through its final wake.
      if(frame.type==='session_settled') {
        if(delegating) break
        delegating = true
        child.stdin.write(JSON.stringify({id:'delegate',type:'prompt',message:delegate})+'\n')
      }
      if(delegating || frame.type!=='message_end') continue
      const m = frame.message
      if(m.role==='toolResult') results.push(m)
      if(m.role==='assistant') reply = m
    }
    child.stdin.end()
    const exit = await closed
    if(failure) throw failure
    assert.equal(exit[0],0,`FOMP exited ${exit[1] || exit[0]} after ${requests} requests: ${stderr}`)
    assert.equal(reply?.stopReason,'stop',reply?.errorMessage || `missing final message_end after ${requests} requests: ${stderr}`)
    assert.equal(requests,steps.length+1)
    assert(parentRequests>1,'missing parent request after task dispatch')
    assert.equal(childRequests,1,'missing child model request')
    checkResults(results,base)
    const answer = visible(reply)
    assert(answer.startsWith(claim),`missing original claim in message_end: ${answer}`)
    assert.match(answer.slice(claim.length),new RegExp(`Forge 技能核对.*${uri}`))
    console.log('Skill guard OK (main and child environment, bash audio path, find, status, hidden, disabled, project, block, read, allow, message_end)')
    console.log(answer)
  } finally {
    server.close()
    server.closeAllConnections()
    try {
      if(child && !child.stdin.writableEnded) {
        child.kill()
        await closed
      }
    } finally {
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:200})
    }
  }
}
test().catch(error=>{console.error(error);process.exitCode=1})
