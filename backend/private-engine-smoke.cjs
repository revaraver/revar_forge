'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const {spawn} = require('node:child_process')
const {createInterface} = require('node:readline')
const {randomUUID} = require('node:crypto')
const {once} = require('node:events')
const {setTimeout:delay} = require('node:timers/promises')
const {profile,respond,text,tools,call:toolCall} = require('./fuse-smoke.cjs')

function inside(root,file) {
  assert(path.isAbsolute(file),file)
  const relative = path.relative(fs.realpathSync(root),fs.realpathSync(file))
  assert(relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..',file)
}

async function until(label,check,timeout=45000) {
  const end = Date.now()+timeout
  do {
    if(await check()) return
    await delay(100)
  } while(Date.now()<end)
  assert.fail(`Timed out waiting for ${label}`)
}

// Use rf.cmd's installed Node entry point so the wrapper owns checkout and release.
async function readCliHistory({pkg,base,cwd,id,file,call,continued=false}) {
  const node=path.join(pkg,'runtime','node','node.exe'), cli=path.join(pkg,'fomp.cjs')
  inside(pkg,node)
  inside(pkg,cli)
  const {SystemRoot,ComSpec}=process.env
  const env={SystemRoot,WINDIR:SystemRoot,ComSpec,Path:path.join(SystemRoot,'System32'),
    FORGE_PRIVATE_ROOT:base,HOME:base,USERPROFILE:base,TEMP:base,TMP:base,
    ANTIGRAVITY_GEMINI_DIR:path.join(base,'.gemini'),GIT_CONFIG_NOSYSTEM:'1',
    HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost'}
  env.WT_SESSION='forge-test'
  const choice=continued?['--continue']:['--resume',id]
  const child=spawn(node,[cli,...choice,'--mode','rpc','--offline','--no-title','--no-ui',
    '--no-tools','--no-extensions','--no-skills','--no-context-files','--no-rules','--no-lsp','--no-pty','--no-prewalk'],
    {cwd,env,windowsHide:true,stdio:'pipe',timeout:30000})
  let stderr='', failure, messages
  child.stderr.setEncoding('utf8').on('data',chunk=>{stderr=(stderr+chunk).slice(-1200)})
  child.stdin.on('error',error=>{failure??=error})
  const closed=once(child,'close')
  // Give the native process EOF before the wrapper's hard timeout.
  const timer=setTimeout(()=>{failure=Error('CLI get_messages timed out');child.stdin.end()},20000)
  try {
    for await(const line of createInterface({input:child.stdout,crlfDelay:Infinity})) {
      const frame=JSON.parse(line)
      if(frame.type==='ready') {
        assert.equal((await call('conversationStorageStatus')).nativeClients,1)
        assert(fs.existsSync(file),'CLI did not check out the released journal')
        child.stdin.write(JSON.stringify({id:'history',type:'get_messages'})+'\n')
      } else if(frame.type==='response' && frame.id==='history') {
        assert.equal(frame.command,'get_messages')
        assert.equal(frame.success,true,frame.error)
        messages=frame.data.messages
        child.stdin.end()
      }
    }
  } finally {
    clearTimeout(timer)
    child.stdin.end()
    const [code,signal]=await closed
    if(failure)throw failure
    assert.equal(code,0,`CLI exited ${signal||code}: ${stderr}`)
  }
  assert(Array.isArray(messages),`Missing CLI get_messages response: ${stderr}`)
  return messages
}

async function main() {
  const pkg = path.resolve(__dirname,'../.forge-runtime-standalone')
  const backend = path.join(pkg,'backend')
  const original = process.cwd(), id = randomUUID()
  const prompt = `Offline check ${id}`, answer = `Private reply ${randomUUID()}.`
  let answered = false, recall = false, client, disconnected = false
  const note = `Check the missing test case ${randomUUID()} before finishing.`
  const revision = `Reviewed reply ${randomUUID()}.`
  let readOnly=false, unexpectedRequests=0
  let reviewed = false, delivered = false
  const server = http.createServer((req,res)=>{
    if(readOnly) {
      unexpectedRequests++
      return res.writeHead(403).end()
    }
    let input = ''
    req.setEncoding('utf8').on('data',chunk=>{input+=chunk}).on('end',()=>{
      try {
        const body = JSON.parse(input)
        if(body.model==='demo-worker') {
          if(!reviewed && body.tools?.some(t=>t.function?.name==='advise') && JSON.stringify(body.messages).includes(answer)) {
            reviewed=true
            return respond(res,body,tools(toolCall('check1','advise',{note,severity:'blocker'})))
          }
          return respond(res,body,text('No notes'))
        }
        if(body.model==='demo-root' && JSON.stringify(body.messages).includes(prompt)) {
          answered = true
          if(JSON.stringify(body.messages).includes(note)) {
            delivered = true
            return respond(res,body,text(revision))
          }
        }
        if(body.tools?.some(t=>t.function?.name==='forge_recall')) recall=true
        respond(res,body,text(answer))
      } catch { res.writeHead(400).end() }
    })
  })
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-'))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data')
  const system = path.join(base,'.omp'), home = path.join(base,'home')
  const agent = path.join(home,'.omp','agent'), descriptor = path.join(dataDir,'broker.json')
  const sentinel = path.join(system,'sentinel')
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    profile(base,cwd,dataDir,server.address().port)
    Object.assign(process.env,{TEMP:base,TMP:base,HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
    fs.mkdirSync(home)
    fs.renameSync(system,path.join(home,'.omp'))
    const configFile=path.join(agent,'config.yml')
    const config=JSON.parse(fs.readFileSync(configFile,'utf8'))
    config.models={offline:true}
    config.modelRoles.advisor='demo-local/demo-worker'
    config.advisor={enabled:true,reviewMode:'agent-end',syncBacklog:'strict',continueSeverity:'blocker'}
    fs.writeFileSync(configFile,JSON.stringify(config))
    fs.mkdirSync(system)
    fs.writeFileSync(sentinel,id)
    // Keep HOME and USERPROFILE pointing at the simulated system home.
    for(const key of ['FORGE_DATA','FORGE_OMP','PI_CODING_AGENT_DIR','PI_CONFIG_DIR']) delete process.env[key]
    process.env.FORGE_PRIVATE_ROOT = base
    const locations = require(path.join(backend,'locations.cjs'))
    assert.equal(locations.dataDir,dataDir)
    assert.equal(locations.agent ?? locations.agentDir ?? process.env.PI_CODING_AGENT_DIR,agent)
    inside(pkg,locations.ompPath)
    assert.equal(locations.standalone,true)
    assert.equal(path.basename(locations.ompPath),'fomp.exe')
    assert(fs.statSync(locations.ompPath).isFile())
    assert(!fs.existsSync(descriptor))

    const call = require(path.join(backend,'client.cjs'))(event=>{
      if(event.type==='disconnect') disconnected = true
    })
    const status = await call('brokerStatus')
    const broker = JSON.parse(fs.readFileSync(descriptor,'utf8'))
    assert.equal(path.relative(backend,broker.root),'')
    assert.equal(status.legacy,false)
    client = call
    const game=await call('projectEdit',{action:'create',name:'游戏开发',cwd})
    const leaf=await call('projectEdit',{action:'create',name:'数值设计',parentId:game.projectId})
    await call('scopeUpdate',{scope:'project',projectId:game.projectId,patch:{fontSize:19}})
    await call('projectEdit',{action:'assign',id,projectId:leaf.projectId})
    const session = await call('connect',{id,cwd})
    assert.equal(session.sid,id)
    assert.equal(session.state.model.provider,'demo-local')
    assert.equal(session.state.model.id,'demo-root')
    const rpc = (type,fields={})=>call('rpc',{id,cmd:{type,...fields}})
    const hasReply = messages=>messages.some(m=>m.role==='assistant' && JSON.stringify(m.content).includes(answer))
    await rpc('prompt',{message:prompt})
    await until('loopback reply',async()=>answered && (await rpc('get_state')).isSettled &&
      hasReply((await rpc('get_messages')).messages) && !(await call('workers')).some(w=>w.id===id && w.busy))
    assert(recall,'Missing bundled forge_recall extension')
    const revised = messages=>messages.some(m=>m.role==='assistant' && JSON.stringify(m.content).includes(revision))
    await until('advisor blocker reached the primary and caused a revision',async()=>reviewed && delivered &&
      (await rpc('get_state')).isSettled && revised((await rpc('get_messages')).messages),10000)
    const live=(await call('history')).find(r=>r.id===id)
    inside(path.join(dataDir,'runtime','sessions'),live.file)
    const beforeClose=fs.readFileSync(live.file,'utf8').trimEnd().split('\n').map(JSON.parse).filter(r=>r.type==='message')
    await call('release',{id})
    assert(!(await call('workers')).some(w=>w.sid===id))
    const row = (await call('history')).find(r=>r.id===id)
    assert(row,'Session missing from private history')
    assert.equal(row.file,live.file)
    assert(!fs.existsSync(row.file),'runtime journal remained after release')
    const legacy=path.join(agent,'sessions')
    const legacyEntries=()=>fs.existsSync(legacy)?fs.readdirSync(legacy,{recursive:true}).sort():[]
    const beforeCli=legacyEntries()
    assert(!beforeCli.some(f=>f.endsWith('.jsonl')))
    async function sqlHistory() {
      const synced=await call('refreshConversationStorage')
      assert.equal(synced.mode,'sqlite',synced.error)
      assert.equal(synced.pending,0,synced.error)
      assert.equal(synced.nativeClients,0)
      inside(dataDir,synced.file)
      const sql=new (require('node:sqlite').DatabaseSync)(synced.file,{readOnly:true})
      try {
        assert.equal(sql.prepare('SELECT count(*) AS n FROM chats').get().n,1,'Unexpected extra SQL session')
        assert.equal(sql.prepare('SELECT project FROM chats WHERE id=?').get(id).project,leaf.projectId)
        const journal=sql.prepare('SELECT id,digest FROM files WHERE sid=?').get(id)
        const raw=Buffer.concat(sql.prepare('SELECT skip,span,data FROM parts JOIN blocks USING(hash) WHERE file=? ORDER BY pos').all(journal.id).map(r=>{
          const block=require('node:zlib').zstdDecompressSync(r.data)
          return r.span===null?block:block.subarray(r.skip,r.skip+r.span)
        }))
        assert.equal(require('node:crypto').createHash('sha256').update(raw).digest('hex'),journal.digest)
        const entries=raw.toString().trimEnd().split('\n').map(JSON.parse)
        assert.equal(entries.find(r=>r.type==='session')?.id,id)
        return entries.filter(r=>r.type==='message')
      } finally {sql.close()}
    }
    function checkHistory(messages,source) {
      assert(messages.some(m=>m.role==='user' && JSON.stringify(m.content).includes(prompt)),`${source} missing original prompt`)
      assert(hasReply(messages) && revised(messages),`${source} missing original or revised reply`)
    }
    const afterClose=await sqlHistory()
    assert.deepEqual(afterClose.slice(0,beforeClose.length),beforeClose,'messages lost at shutdown')
    checkHistory(afterClose.map(entry=>entry.message),'SQL')
    readOnly=true
    const messages=await readCliHistory({pkg,base,cwd,id,file:row.file,call})
    assert.equal(unexpectedRequests,0,'CLI requested a model during history read')
    checkHistory(messages,'CLI')
    const crumbs=path.join(agent,'terminal-sessions','wt-forge-test')
    fs.mkdirSync(path.dirname(crumbs),{recursive:true})
    const stale=path.join(legacy,'frozen',randomUUID()+'.jsonl')
    const pointer=`${cwd}\n${stale}\nfresh\n`
    fs.writeFileSync(crumbs,pointer)
    checkHistory(await readCliHistory({pkg,base,cwd,id,file:row.file,call,continued:true}),'CLI --continue')
    assert.equal(fs.readFileSync(crumbs,'utf8'),pointer)
    assert.equal(unexpectedRequests,0,'CLI --continue requested a model')
    assert(!fs.existsSync(stale))
    console.log('CLI --continue ignored frozen terminal pointer and reopened the SQL history')
    assert(!fs.existsSync(row.file),'runtime journal remained after CLI exit')
    assert.deepEqual(legacyEntries(),beforeCli,'CLI added legacy session files')
    assert.deepEqual(await sqlHistory(),afterClose,'CLI changed SQL message history')
    readOnly=false
    console.log('Installed fomp.cjs RPC: SQL history read without model requests, journal reclaimed after CLI exit')
    assert((await call('search',{text:answer})).includes(id))
    const other=randomUUID()
    await call('projectEdit',{action:'assign',id:other,projectId:leaf.projectId})
    const source=path.join(base,'external','sample-skill')
    fs.mkdirSync(path.join(source,'skills','sample'),{recursive:true})
    fs.writeFileSync(path.join(source,'plugin.json'),JSON.stringify({name:'sample-skill'}))
    fs.writeFileSync(path.join(source,'skills','sample','SKILL.md'),'---\nname: sample\ndescription: local sample only\n---\nExample.\n')
    const copy=await call('pluginInstall',{path:source})
    await call('scopeUpdate',{scope:'session',id:other,patch:{plugins:{[copy.id]:{path:copy.path,ai:true}}}})
    const fresh=await call('connect',{id:other,cwd})
    assert.equal(fresh.sid,other)
    assert.equal((await call('scopeGet',{id:other})).config.fontSize,19)
    assert(!fresh.messages.some(message=>['user','assistant'].includes(message.role)))
    assert(!JSON.stringify(fresh.messages).includes(prompt))
    await call('scopeUpdate',{scope:'session',id:other,patch:{plugins:{[copy.id]:{ai:false}}}})
    await assert.rejects(call('pluginUninstall',{path:copy.path}),/会话进程/)
    await call('release',{id:other})
    await call('pluginUninstall',{path:copy.path})
    assert.ok(!fs.existsSync(copy.path) && fs.existsSync(source))
    assert.ok(hasReply(await call('transcript',{file:row.file})))
    assert(!fs.existsSync(row.file),'offline read restored physical journal')
    const restored = await call('connect',{id,cwd,sid:session.sid})
    assert.equal(restored.sid,session.sid)
    assert(hasReply(restored.messages),'Private reply missing after resume')
    assert(revised(restored.messages),'Revised reply missing after resume')
    const advice=restored.messages.filter(m=>m.customType==='advisor').flatMap(m=>m.details?.notes??[])
    assert.equal(advice.filter(n=>n.note===note && n.severity==='blocker').length,1)
    console.log('SQLite primary verified: native journal reclaimed, offline SQL transcript, reopen with advisor')
    console.log('Native rpc-ui advisor reviewed, steered and persisted one note')
    await call('release',{id})
  } finally {
    try {
      if(client && !disconnected) {
        await client('shutdown')
        await until('private daemon exit',()=>disconnected && !fs.existsSync(descriptor),15000)
      }
      if(fs.existsSync(sentinel) || client) {
        assert.deepEqual(fs.readdirSync(system),['sentinel'])
        assert.equal(fs.readFileSync(sentinel,'utf8'),id)
      }
    } finally {
      server.close()
      server.closeAllConnections()
      process.chdir(original)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:200})
    }
  }
}
main().then(()=>console.log('Private engine smoke passed')).catch(error=>{console.error(error);process.exitCode=1})
