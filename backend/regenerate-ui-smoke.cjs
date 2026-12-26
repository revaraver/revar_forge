'use strict'
// node backend/regenerate-ui-smoke.cjs [--standalone] [--connected] [--fuse] [--restore]
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const http = require('node:http'), {once} = require('node:events'), {randomUUID} = require('node:crypto')
const {fileURLToPath} = require('node:url')
const launchDesktop = require('./smoke-launch.cjs')
const {profile,respond,text} = require('./fuse-smoke.cjs')

const connected = process.argv.includes('--connected')
const standalone = process.argv.includes('--standalone')
const fuse = process.argv.includes('--fuse'), restore = process.argv.includes('--restore')
const title = '重新生成历史提问'
const first = '第一轮提问 Q173', kept = '第一轮回答 A173'
const target = '第二轮原始提问 Q284', replaced = '第二轮旧回答 A284'
const later = '第三轮提问 Q395', discarded = '第三轮回答 A395'
const draft = '另有未发送的草稿 D406', answer = '重新生成的回答 R517'
const turns = [[first,kept],[target,replaced],[later,discarded]]
const history = turns.flat()

function hiddenHost() {
  const host = require('./smoke-host.cjs')
  const {app,session} = require('electron')
  const {HOME:base,FORGE_PRIVATE_ROOT,FORGE_DATA} = process.env
  assert(path.isAbsolute(base) && path.basename(base).startsWith('forge-regenerate-'))
  assert.equal(FORGE_DATA,path.join(base,'data'))
  if (FORGE_PRIVATE_ROOT) assert.equal(FORGE_PRIVATE_ROOT,base)
  const desktop = path.join(FORGE_DATA,'desktop')
  fs.mkdirSync(desktop,{recursive:true})
  app.setPath('userData',desktop)
  app.setPath('sessionData',desktop)
  app.commandLine.appendSwitch('disable-background-networking')
  app.commandLine.appendSwitch('disable-component-update')
  app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')
  app.once('ready',()=>{
    const dist = path.resolve(__dirname,'..',FORGE_PRIVATE_ROOT ? '.forge-runtime-standalone' : '.','dist-v2')
    session.defaultSession.webRequest.onBeforeRequest(({url},reply)=>{
      const target = new URL(url)
      const file = target.protocol==='file:' && !target.host && path.relative(dist,fileURLToPath(target))
      const local = file && !path.isAbsolute(file) && !file.startsWith('..')
      reply({cancel:!local && !['about:','data:','blob:'].includes(target.protocol)})
    })
  })
  host.start({standalone:!!FORGE_PRIVATE_ROOT})
}

function fixture(id,cwd,dataDir) {
  const agent = standalone ? path.join(process.env.FORGE_PRIVATE_ROOT,'home','.omp','agent') : process.env.PI_CODING_AGENT_DIR
  const bucket = path.join(agent,'sessions','-project')
  const file = path.join(agent,'config.yml'), config = JSON.parse(fs.readFileSync(file,'utf8'))
  config.models = {offline:true}
  config.advisor = {enabled:false}
  fs.writeFileSync(file,JSON.stringify(config))
  fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off',motion:'reduce'}))
  const start = Date.now()-60000, timestamp = new Date(start).toISOString()
  const rows = [{type:'session',version:3,id,cwd,timestamp,title}]
  let parentId = null
  function add(message) {
    const time = start+rows.length*500, entryId = rows.length.toString(16).padStart(8,'0')
    rows.push({type:'message',id:entryId,parentId,timestamp:new Date(time).toISOString(),message:{...message,timestamp:time}})
    parentId = entryId
  }
  for (const [question,reply] of turns) {
    add({role:'user',attribution:'user',content:question})
    add({role:'assistant',content:[{type:'text',text:reply}],stopReason:'stop',provider:'demo-local',model:'demo-root',api:'openai-completions',
      usage:{input:1,output:1,totalTokens:2,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}})
  }
  if (restore) {
    const {keyOf,snapshot} = require('./change-files.cjs')
    const db = require('./change-store.cjs')(dataDir), sample = path.join(cwd,'sample.txt')
    const timestamp = rows[3].message.timestamp
    try {
      fs.writeFileSync(sample,'before\n')
      const before = snapshot(sample)
      fs.writeFileSync(sample,'after\n')
      db.record({sid:id,project:keyOf(cwd),timestamp,time:timestamp+10,turn:String(timestamp),title,tool:'edit'},sample,before,snapshot(sample))
    } finally { db.close() }
  }
  fs.mkdirSync(bucket,{recursive:true})
  fs.writeFileSync(path.join(bucket,timestamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
}

function transcript(messages) {
  return messages.filter(m=>['user','assistant'].includes(m.role)).map(m=>[
    m.role,typeof m.content==='string' ? m.content : m.content.map(b=>b.text).join('')
  ])
}

// OMP may wrap user text in additional context. Count fixture text across all roles,
// including duplicates in one message, without logging the system prompt.
function checkRequest(body) {
  assert.equal(body.model,'demo-root')
  const found = []
  for (const {role,content} of body.messages) {
    const raw = JSON.stringify(content)
    for (const value of [...history,draft,answer]) {
      for (let n=raw.split(value).length-1;n>0;n--) found.push([role,value])
    }
  }
  assert.deepEqual(found,[['user',first],['assistant',kept],['user',target]])
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-regenerate-'))
  const dataDir = path.join(base,'data'), cwd = path.join(base,'project'), id = randomUUID()
  const mode = connected ? 'connected' : 'offline', errors = []
  let app, page, safe = false, confirmed = false, requests = 0, modelError, trace, pid
  // Hold the local response until the branch is open. Even a fast machine
  // must fork while the source is working, then receive its reply offscreen.
  const reply = Promise.withResolvers()
  const server = http.createServer(async(req,res)=>{
    if (req.method!=='POST') return res.writeHead(404).end()
    try {
      requests++
      assert(confirmed,'Model request before confirmation')
      assert.equal(requests,1,'Duplicate model request')
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      checkRequest(body)
      if (restore) assert.equal(fs.readFileSync(path.join(cwd,'sample.txt'),'utf8'),'before\n')
      await reply.promise
      respond(res,body,text(answer))
    } catch (error) {
      modelError ??= error
      res.writeHead(400).end()
    }
  })
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    Object.assign(process.env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base})
    const setup = standalone ? require('./empty-chat-smoke.cjs').privateProfile : profile
    setup(base,cwd,dataDir,server.address().port)
    Object.assign(process.env,{OMP_DAEMON_DIR:path.join(base,'daemon'),HERMES_HOME:path.join(base,'hermes-home'),
      TEMP:base,TMP:base,TMPDIR:base,XDG_CONFIG_HOME:base,XDG_CACHE_HOME:base,
      HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost'})
    fixture(id,cwd,dataDir)
    app = await launchDesktop({entry:__filename})
    page = await app.firstWindow()
    page.setDefaultTimeout(15000)
    page.on('pageerror',e=>{if(errors.length<4) errors.push(e.message.slice(0,200))})
    const call = (method,params)=>page.evaluate(([method,params])=>window.forge.call(method,params),[method,params])
    const info = await call('info')
    assert.equal(info.dataDir,dataDir)
    assert.equal(info.home,base)
    assert.equal(info.standalone,standalone)
    safe = true
    await call('titleSettings',{enabled:false,model:'demo-local/demo-root'})
    if (fuse) {
      const scope = {scope:'session',id,sid:id,cwd}
      const {config} = await call('fuseSettings',scope)
      await call('fuseSettings',{...scope,save:{...config,enabled:true}})
      assert.equal((await call('fuseState',scope)).enabled,true)
    }
    if (connected) {
      await call('connect',{id,sid:id,cwd})
      await page.reload()
    }
    await page.locator('.welcome .rec').filter({hasText:title}).click()
    const chat = page.locator('.primary-view .oc-chat'), undo = chat.locator('.ot-undo')
    const input = chat.locator('.oc-compose textarea:not([readonly])')
    const messages = chat.locator('.oc-user .oc-body, .oc-assistant .oc-body')
    const visible = async()=>(await messages.allInnerTexts()).map(s=>s.trim())
    async function checkConnection(live=connected) {
      const workers = await call('workers')
      if (!live) return assert.deepEqual(workers,[])
      assert.deepEqual(workers.map(w=>[w.id,w.sid]),[[id,id]],'Expected only the source worker')
      const [worker] = workers
      assert(worker.pid>0)
      pid ??= worker.pid
      assert.equal(worker.pid,pid,'Source worker was replaced')
      return worker
    }
    await undo.nth(2).waitFor()
    await checkConnection()
    assert.deepEqual(await visible(),history)
    await input.fill(draft)
    assert.equal(await input.inputValue(),draft)
    trace = await page.evaluateHandle(({id,kept})=>{
      const events = [], reasons = [], pids = []
      const result = {events,reasons,pids,closed:false,watch:'',gap:''}
      function record(list,item,limit) {
        if (item && item!==list.at(-1)) list.push(item)
        if (list.length>limit) list.shift()
      }
      window.forge.on(event=>{
        if (event.id!==id) return
        if (event.type==='worker') {
          if (event.closed) result.closed = true
          if (event.pid) record(pids,event.pid,8)
        }
        const f = event.frame || event
        record(events,[f.type,f.message?.role,f.message?.stopReason].filter(Boolean).join('/').slice(0,80),32)
        const reason = f.message?.errorMessage || f.error?.message || f.error || f.reason || (f.type==='notice' && f.message)
        if (reason) record(reasons,String(reason).slice(0,200),5)
      })
      new MutationObserver(()=>record(reasons,document.querySelector('.notice')?.textContent?.slice(0,200),5))
        .observe(document.body,{childList:true,subtree:true,characterData:true})
      // Observe rendered frames, not individual mutations within a React commit.
      function paint() {
        if (result.watch && !result.gap) {
          const row = document.querySelector('.primary-view .oc-assistant .oc-body')
          if (!row?.checkVisibility({visibilityProperty:true,opacityProperty:true}) || !row.innerText.includes(kept)) {
            result.gap = `${result.watch} hid the retained reply`
          }
        }
        requestAnimationFrame(paint)
      }
      requestAnimationFrame(paint)
      return result
    },{id,kept})
    const watch = stage=>trace.evaluate((t,stage)=>{t.watch=stage},stage)
    const waitDraft = value=>page.waitForFunction(value=>{
      const editor = document.querySelector('.primary-view .oc-compose textarea:not([readonly])')
      return editor?.value===value && !!document.querySelector('.primary-view .oc-send:enabled')
    },value)
    await undo.nth(1).click()
    const dialog = page.locator('dialog.ot-rewind[open]')
    assert((await dialog.locator('option:checked').textContent()).includes(target),'Wrong question selected')
    if (restore) {
      await dialog.locator('.ot-restore input').check()
      await dialog.locator('.ot-file-list label').filter({hasText:'sample.txt'}).waitFor()
    }
    await dialog.getByRole('button',{name:'重新生成…'}).click()
    const confirm = dialog.getByRole('button',{name:restore?'恢复文件并重新发送':'确认重新发送',exact:true})
    await confirm.waitFor()
    if (restore) assert.equal(fs.readFileSync(path.join(cwd,'sample.txt'),'utf8'),'after\n')
    await checkConnection(connected || restore)
    assert.equal(requests,0)
    await watch('retry')
    confirmed = true
    await confirm.click()
    await dialog.waitFor({state:'hidden'})
    await chat.locator('.oc-stop:enabled').waitFor({timeout:25000})
    await messages.filter({hasText:replaced}).waitFor({state:'detached'})
    await waitDraft(draft)
    assert.deepEqual(await visible(),[first,kept,target])
    if (!requests) await once(server,'request',{signal:AbortSignal.timeout(15000)})
    assert.equal(requests,1)
    assert.equal((await checkConnection(true)).busy,true)
    assert(await undo.nth(1).isDisabled(),'In-place rewind enabled during retry')
    await watch('')
    const fork = chat.locator('.oc-assistant').filter({hasText:kept}).locator('button[title="从此处创建分支"]')
    await fork.click()
    await chat.locator('.oc-stop').waitFor({state:'detached'})
    await input.waitFor()
    assert.deepEqual(await visible(),[first,kept],'Assistant fork must include the chosen reply and stop there')
    assert.equal(await input.inputValue(),'','Source draft leaked into the assistant branch')
    assert.equal((await checkConnection(true)).busy,true,'Fork interrupted the source')
    let child
    if (standalone) {
      const branches = (await call('history')).filter(row=>row.parent===id)
      assert.equal(branches.length,1,'Expected one persisted branch')
      const [branch] = branches
      assert.notEqual(branch.id,id)
      assert.equal(branch.cwd,cwd)
      const snapshot = await call('connect',{id:branch.id,sid:branch.id,cwd})
      assert.equal(snapshot.sid,branch.id)
      assert.equal(snapshot.state.sessionId,branch.id)
      assert.deepEqual(transcript(snapshot.messages),[['user',first],['assistant',kept]])
      const workers = await call('workers')
      assert.equal(workers.length,2)
      const source = workers.find(w=>w.id===id && w.sid===id)
      child = workers.find(w=>w.id===branch.id && w.sid===branch.id)
      assert.equal(source?.pid,pid,'Connecting the branch replaced the source')
      assert.equal(source.busy,true,'Connecting the branch interrupted the source')
      assert(child?.pid>0 && child.pid!==pid,'The branch must own an independent process')
      assert.equal(child.busy,false)
      console.log(`Standalone branch PID ${child.pid} opened with the source PID ${pid} still busy`)
    }
    reply.resolve()
    await page.waitForFunction(async id=>(await window.forge.call('workers')).some(w=>w.sid===id && !w.busy),id,{polling:100,timeout:25000})
    await input.waitFor()
    assert.deepEqual(await visible(),[first,kept],'Source reply changed the branch')
    assert.equal(await input.inputValue(),'')
    await page.locator('.on-session:not(.active) .on-open').click()
    await chat.locator('.oc-assistant .oc-body').filter({hasText:answer}).waitFor({timeout:25000})
    await waitDraft(draft)
    if (child) {
      const branch = await call('rpc',{id:child.id,cmd:{type:'get_messages'}})
      assert.deepEqual(transcript(branch.messages),[['user',first],['assistant',kept]])
      await call('release',{id:child.id,expected:child})
    }
    await checkConnection(true)
    const rpc = type=>call('rpc',{id,cmd:{type}})
    const state = await rpc('get_state')
    assert.equal(state.sessionId,id)
    assert.equal(state.isSettled,true)
    assert.deepEqual(transcript((await rpc('get_messages')).messages),
      [['user',first],['assistant',kept],['user',target],['assistant',answer]])
    await chat.locator('.oc-stop').waitFor({state:'hidden'})
    assert.deepEqual(await visible(),[first,kept,target,answer])
    assert.equal(await input.inputValue(),draft)
    await undo.nth(1).click()
    assert((await dialog.locator('option:checked').textContent()).includes(target))
    await watch('edit')
    await dialog.getByRole('button',{name:'回退并重新编辑',exact:true}).click()
    await dialog.waitFor({state:'hidden'})
    await waitDraft(`${draft}\n\n${target}`)
    assert.deepEqual(await visible(),[first,kept])
    assert.deepEqual(transcript((await rpc('get_messages')).messages),[['user',first],['assistant',kept]])
    await checkConnection(true)
    const result = await trace.jsonValue()
    assert.equal(result.gap,'',result.gap)
    assert.equal(result.closed,false,'Source worker closed during navigation')
    assert.deepEqual(result.pids,[pid],'Worker identity changed during navigation')
    assert.equal(requests,1)
    assert.deepEqual(errors,[])
  } catch (error) {
    console.error({mode,requests,errors,...await trace?.jsonValue().catch(()=>({}))})
    throw modelError || error
  } finally {
    reply.resolve()
    if (safe && !page.isClosed()) await page.evaluate(async()=>{
      // A failed UI assertion may leave the local model request in progress.
      // The isolated broker refuses shutdown while a worker is busy.
      const workers = await window.forge.call('workers')
      await Promise.allSettled(workers.filter(w=>w.busy).map(w=>
        window.forge.call('release',{id:w.id,expected:w,interrupt:true})))
      await window.forge.call('shutdown')
    }).catch(()=>{})
    await app?.close().catch(()=>{})
    server.close()
    server.closeAllConnections()
    process.chdir(original)
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:150})
  }
  if (modelError) throw modelError
  assert.equal(requests,1)
  console.log(`Regenerate UI (${standalone?'standalone SQLite':'development'}, ${mode}, fuse=${fuse}, restore=${restore}) passed: one request, PID ${pid} retained, busy assistant fork isolated, retry and edit kept history and draft`)
}

if (process.versions.electron) hiddenHost()
else test().catch(error=>{console.error(String(error.stack || error).slice(0,1300));process.exitCode=1})
