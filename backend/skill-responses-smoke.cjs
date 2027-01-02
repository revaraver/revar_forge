// node backend/skill-responses-smoke.cjs — installed Forge bridge, private FOMP and loopback Responses SSE.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const http = require('node:http')
const {once} = require('node:events')
const {randomUUID} = require('node:crypto')
const {setTimeout:delay} = require('node:timers/promises')

const pkg = path.resolve(process.env.FORGE_UPDATE_SMOKE_ROOT || path.join(__dirname,'../revar_forge'))
const question = '能提取视频的文字稿吗，看看有没有 skill'
const personal = 'PERSONAL_INSTRUCTIONS_8231', scoped = 'SCOPE_INSTRUCTIONS_5042'
const skillName = 'demo-transcriber'
const description = ['Transcribe local audio and video files.', 'Extract speech as a timestamped transcript.']
const sentinel = 'ASR_PRIVATE_BODY_7921', history = 'AGY_SUMMARY_4235', tail = 'AGY_RECENT_6512'

function profile(base,port) {
  for(const key of Object.keys(process.env)) {
    if(!/^(SystemRoot|WINDIR|ComSpec|PATH|PATHEXT)$/i.test(key)) delete process.env[key]
  }
  Object.assign(process.env,{HOME:base,USERPROFILE:base,FORGE_PRIVATE_ROOT:base,TEMP:base,TMP:base,
    APPDATA:path.join(base,'Roaming'),LOCALAPPDATA:path.join(base,'Local'),
    ANTIGRAVITY_GEMINI_DIR:path.join(base,'.gemini'),NO_PROXY:'127.0.0.1,localhost',
    HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
  for(const dir of [process.env.APPDATA,process.env.LOCALAPPDATA]) fs.mkdirSync(dir)
  const {model} = require('./summary-wire-smoke.cjs')
  const runtime = require(path.join(pkg,'backend/engine.cjs')).activate()
  const {agent,work} = runtime
  const dirs = {work:path.join(base,'工作区'), image:path.join(base,'images'), video:path.join(base,'video'), audio:path.join(base,'audio')}
  fs.writeFileSync(path.join(agent,'APPEND_SYSTEM.md'),personal)
  const modelDirs = [{name:'高速模型',path:path.join(base,'模型 weights')},{name:'归档库',path:path.join(base,'archive')}]
  fs.writeFileSync(path.join(runtime.dataDir,'scopes.json'),JSON.stringify({global:{pluginDirs:dirs,modelDirs,instructions:scoped},projects:{},sessions:{},templates:[]}))
  process.env.FORGE_PRIVATE_TEST_VALUE = 'PRIVATE_TEST_VALUE_7819'
  process.chdir(work)
  const ref = `demo-local/${model}`
  fs.writeFileSync(path.join(agent,'config.yml'),JSON.stringify({setupVersion:3,startup:{setupWizard:false},
    modelRoles:{default:ref,fast:ref,tiny:ref,task:ref},retry:{enabled:false},
    task:{speculativeLaunch:false,completionProbe:false,crossInstance:false},
    disabledExtensions:['skill:disabled-asr'],compaction:{enabled:false,idleEnabled:false,asyncEnabled:false}}))
  fs.writeFileSync(path.join(agent,'models.yml'),JSON.stringify({providers:{'demo-local':{
    api:'openai-responses',apiKey:'offline',baseUrl:`http://127.0.0.1:${port}/v1`,
    models:[{id:model,name:model,contextWindow:128000,maxTokens:32768,input:['text'],reasoning:true}]}}}))
  function skill(name,desc,extra='') {
    const dir = path.join(agent,'skills',name)
    fs.mkdirSync(dir,{recursive:true})
    fs.writeFileSync(path.join(dir,'SKILL.md'),`---\nname: ${name}\n${extra}description: |-\n  ${desc.join('\n  ')}\n---\n\n${sentinel}\n`)
  }
  skill(skillName,description)
  skill('hidden-asr',['Hidden speech fixture.'],'hide: true\n')
  skill('disabled-asr',['Disabled speech fixture.'])
  return {...runtime,dirs,modelDirs}
}

async function continuation(id,cwd) {
  const {buildContinuation,createForgeConversation} = require('./continue-history.cjs')
  const {entries} = buildContinuation({source:'agy',id,cwd,title:'Archive fixture',archive:{messages:[
    {role:'user',content:history+'x'.repeat(33000)}, {role:'assistant',content:tail}
  ]}})
  entries[0].forgeOrigin = {source:'agy',id:`agy:${randomUUID()}`,selection:false,includeMemo:false}
  assert(entries.at(-1).type==='compaction' && entries.at(-1).summary.includes(history))
  await createForgeConversation(entries)
}

function check(body,resume,{agent,dataDir,dirs,modelDirs}) {
  assert.equal(body.stream,true)
  const input = JSON.stringify(body.input)
  assert(input.includes(question),'missing Chinese question')
  for(const marker of [history,tail]) assert.equal(input.includes(marker),resume,marker)
  const {instructions} = body
  assert.equal(typeof instructions,'string')
  for(const rule of [personal,scoped])assert.equal(instructions.split(rule).length-1,1,rule)
  assert(instructions.indexOf(personal)<instructions.indexOf(scoped))
  const blocks = [...instructions.matchAll(/<forge-environment>([\s\S]*?)<\/forge-environment>/g)]
  assert.equal(blocks.length,1,'Forge environment block count')
  const {version,forgeBase,forgeChannel} = require(path.join(pkg,'package.json'))
  const context = blocks[0][1]
  const channel = forgeChannel === 'release' ? (forgeBase ? 'Nightly' : 'release') : 'standalone'
  assert(context.includes(`revar_forge v${version} (${channel})`))
  for (const value of [pkg,dataDir,path.join(dataDir,'plugins'),path.join(agent,'skills'),path.join(agent,'resources'),...Object.values(dirs)]) {
    assert(context.includes(value),`missing ${value} from ${context}`)
  }
  assert(context.includes(`FORGE_MODEL_DIR=${modelDirs[0].path}\n`))
  assert.deepEqual(JSON.parse(context.match(/^FORGE_MODEL_DIRS=(.+)$/m)[1]),modelDirs)
  assert(!instructions.includes('PRIVATE_TEST_VALUE_7819'))
  const lists = [...instructions.matchAll(/<skills>([\s\S]*?)<\/skills>/g)]
  assert.equal(lists.length,1,'native skills block count')
  assert.equal(lists[0][1].trim().replace(/\s+/g,' '),`- ${skillName}: ${description.join(' ')}`)
  assert.equal(instructions.split(`${skillName}:`).length-1,1,'ASR listing count')
  for(const excluded of ['hidden-asr','disabled-asr',sentinel]) assert(!instructions.includes(excluded),excluded)
  assert(!input.includes(sentinel),'skill body leaked into input')
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-skills-'))
  const requests = []
  let bridge, failure, reply
  const server = http.createServer(async(req,res)=>{
    if(req.method!=='POST' || req.url!=='/v1/responses') return res.writeHead(404).end()
    try {
      req.setEncoding('utf8')
      let raw = ''
      for await(const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      const {respond,model,parts} = require('./summary-wire-smoke.cjs')
      assert.equal(body.model,model)
      // Ignore auxiliary requests such as title generation.
      if(body.tools?.length) requests.push(body)
      const done = {promise:Promise.resolve()}
      await respond(res,()=>{},{deltas:parts.map(()=>done),end:done})
    } catch(error) {
      failure ??= error
      if(!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  function broadcast({type,frame}) {
    if(type==='rpc' && frame.type==='message_end' && frame.message?.role==='assistant') reply = frame.message
  }
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const runtime = profile(base,server.address().port)
    const {ompPath,dataDir,work:cwd} = runtime
    const {model} = require('./summary-wire-smoke.cjs')
    bridge = require(path.join(pkg,'backend/omp.cjs'))({broadcast,ompPath,dataDir,modes:new Map()})
    for(const resume of [true,false]) {
      const id = randomUUID()
      if(resume) await continuation(id,cwd)
      reply = undefined
      const session = await bridge.connect({id,cwd,sid:resume?id:undefined})
      assert.equal(session.sid,id)
      assert.equal(session.state.model.provider,'demo-local')
      assert.equal(session.state.model.id,model)
      await bridge.rpc({id,cmd:{type:'prompt',message:question}})
      const deadline = Date.now()+30000
      while((!reply || (await bridge.workers()).some(w=>w.busy)) && !failure && Date.now()<deadline) await delay(50)
      if(failure) throw failure
      assert.equal(reply?.stopReason,'stop',reply?.errorMessage || 'missing assistant reply')
      await bridge.release({id})
      assert.equal(requests.length,1)
      check(requests.pop(),resume,runtime)
    }
    console.log('Skills Responses OK (agy --resume, fresh)')
  } finally {
    try {
      for(const worker of bridge?.shutdownWorkers() || []) await bridge.release({id:worker.id,expected:worker,interrupt:true})
    } finally {
      server.close()
      server.closeAllConnections()
      process.chdir(original)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:200})
    }
  }
}
test().catch(error=>{console.error(error);process.exitCode=1})
