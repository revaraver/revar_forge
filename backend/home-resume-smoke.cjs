'use strict'
// .forge-runtime-standalone\runtime\node\node.exe backend\home-resume-smoke.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), {once} = require('node:events')
const {createHash,randomUUID} = require('node:crypto')
const {DatabaseSync} = require('node:sqlite')
const {privateProfile,openDaemon,until} = require('./empty-chat-smoke.cjs')
const {respond,text} = require('./fuse-smoke.cjs')

async function main() {
  const original = process.cwd(), id = randomUUID()
  const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'forge-home-'))
  const cwd = path.join(base,'projects','sample'), data = path.join(base,'data')
  const sessions = path.join(data,'runtime','sessions'), dbFile = path.join(data,'conversations.sqlite')
  const oldHome = path.join(base,'home'), temp = path.join(base,'temp')
  const absolute = `--${cwd.replace(/[/\\:]/g,'-')}--`, relative = '-projects-sample'
  const first = {prompt:`Original ${randomUUID()}`,answer:`Original reply ${randomUUID()}`}
  const next = {prompt:`Follow-up ${randomUUID()}`,answer:`Follow-up reply ${randomUUID()}`}
  let daemon, pending, modelError
  const server = http.createServer(async(req,res)=>{
    if(req.method!=='POST')return res.writeHead(404).end()
    try {
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      assert(pending,'Unexpected model request outside a prompt')
      assert.equal(body.model,'demo-root')
      assert(JSON.stringify(body.messages).includes(pending.prompt))
      const {answer} = pending
      pending = null
      respond(res,body,text(answer))
    } catch (error) {
      modelError ??= error
      res.writeHead(400).end()
    }
  })
  const call = (method,params)=>daemon.call(method,params)
  const rpc = (type,fields={})=>call('rpc',{id,cmd:{type,...fields}})
  const contains = (m,value)=>JSON.stringify(m.content ?? '').includes(value)
  function checkMessages(messages,turns) {
    const expected = turns.flatMap(t=>[['user',t.prompt],['assistant',t.answer]])
    const actual = messages.flatMap(m=>expected.filter(([role,value])=>m.role===role && contains(m,value)))
    assert.deepEqual(actual,expected,'Missing, duplicated or reordered history')
  }
  async function start(home) {
    const roaming = path.join(home,'AppData','Roaming'), local = path.join(home,'AppData','Local')
    for (const dir of [roaming,local]) fs.mkdirSync(dir,{recursive:true})
    // FOMP checks TEMP before HOME. Keep the project outside its temp root in both launches.
    Object.assign(process.env,{HOME:home,USERPROFILE:home,APPDATA:roaming,LOCALAPPDATA:local,
      TEMP:temp,TMP:temp,TMPDIR:temp})
    daemon = await openDaemon(data,()=>{})
  }
  async function send(turn) {
    pending = turn
    await rpc('prompt',{message:turn.prompt})
    await until('settled loopback reply',async()=>{
      if (modelError) throw modelError
      if (pending || !(await rpc('get_state')).isSettled) return false
      return (await rpc('get_messages')).messages.some(m=>m.role==='assistant' && contains(m,turn.answer)) &&
        !(await call('workers')).some(w=>w.id===id && w.busy)
    })
  }
  async function release(file,turns) {
    await call('release',{id})
    assert.deepEqual(await call('workers'),[])
    // Inspect the committed database before any forced refresh or daemon shutdown can repair it.
    const db = new DatabaseSync(dbFile,{readOnly:true})
    try {
      assert.deepEqual(db.prepare('SELECT id FROM chats').all().map(r=>r.id),[id])
      const source = db.prepare(`SELECT s.file,s.row_json,f.digest FROM sources s
        JOIN files f ON f.chat=s.id AND f.sid=s.id WHERE s.id=?`).get(id)
      assert.equal(source?.file,file,'Release did not persist the active bucket and main journal')
      if (fs.existsSync(file)) assert.equal(source.digest,createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
        'Release did not commit the final journal bytes')
      const {row} = JSON.parse(source.row_json)
      assert.equal(row.id,id)
      assert.equal(path.relative(cwd,row.cwd),'')
      assert.equal(row.file,file)
    } finally { db.close() }
    const status = await call('conversationStorageStatus')
    assert.equal(status.primary,true)
    assert.equal(status.mode,'sqlite',status.error)
    assert.equal(status.file,dbFile)
    assert(!status.error,status.error)
    checkMessages(await call('transcript',{file}),turns)
    await daemon.closeAndReclaim()
    for (const dir of [sessions,path.join(oldHome,'.omp','agent','sessions')]) {
      const journals = fs.existsSync(dir) ? fs.readdirSync(dir,{recursive:true}).filter(f=>f.endsWith('.jsonl')) : []
      assert.deepEqual(journals,[],`Unexpected journal after idle sweep in ${dir}`)
    }
  }
  async function offline(file,turns) {
    assert(!fs.existsSync(file))
    checkMessages(await call('transcript',{file}),turns)
    assert(!fs.existsSync(file),'Offline transcript materialized a journal')
  }
  async function resume(file,turns) {
    const session = await call('connect',{id,sid:id,cwd})
    assert.equal(session.sid,id)
    assert.equal(session.state.sessionId,id)
    assert.equal(path.relative(file,session.state.sessionFile),'','FOMP did not open the HOME-relative journal')
    assert(fs.statSync(file).isFile())
    checkMessages(session.messages,turns)
  }
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    privateProfile(base,cwd,data,server.address().port)
    assert.equal(process.env.USERPROFILE,base,'Standalone package still replaces USERPROFILE. Sync the updated backend first.')
    assert.equal(process.env.HOME,base,'Standalone package still replaces HOME')
    fs.mkdirSync(temp)
    const system = path.join(base,'.omp')
    fs.mkdirSync(system)
    fs.writeFileSync(path.join(system,'sentinel'),id)

    // Reproduce the previous launch environment with the same private agent and SQL database.
    await start(oldHome)
    const created = await call('connect',{id,cwd})
    assert.equal(created.sid,id)
    await send(first)
    const state = await rpc('get_state')
    assert.equal(state.sessionId,id)
    const name = path.basename(state.sessionFile)
    const oldFile = path.join(sessions,absolute,name), newFile = path.join(sessions,relative,name)
    assert.equal(path.relative(oldFile,state.sessionFile),'','Expected a drive-qualified legacy bucket')
    assert(fs.statSync(oldFile).isFile())
    await release(oldFile,[first])

    await start(base)
    const rows = await call('history')
    assert.deepEqual(rows.map(r=>[r.id,r.file]),[[id,oldFile]])
    assert(!fs.existsSync(newFile))
    await offline(oldFile,[first])
    // Only native --resume should move the checked-out journal. Never rename the fixture.
    await resume(newFile,[first])
    assert(!fs.existsSync(oldFile),'Old journal survived native migration')
    await send(next)
    await release(newFile,[first,next])

    await start(base)
    await offline(newFile,[first,next])
    await resume(newFile,[first,next])
    await release(newFile,[first,next])
    assert(!fs.existsSync(oldFile))
    assert.deepEqual(fs.readdirSync(system),['sentinel'])
    assert.equal(fs.readFileSync(path.join(system,'sentinel'),'utf8'),id)
    if (modelError) throw modelError
  } catch (error) { throw modelError || error }
  finally {
    try { await daemon?.close() }
    finally {
      server.close()
      server.closeAllConnections()
      process.chdir(original)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:200})
    }
  }
}
main().then(()=>console.log('HOME resume passed: original ID, migrated SQL path and both turns survived restart'))
  .catch(error=>{console.error(error);process.exitCode=1})
