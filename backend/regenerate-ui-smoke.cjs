'use strict'
// node backend/regenerate-ui-smoke.cjs [--standalone] [--connected] [--fuse] [--restore]
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const http = require('node:http'), {once} = require('node:events'), {randomUUID} = require('node:crypto')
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
  let app, page, safe = false, confirmed = false, requests = 0, modelError, trace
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
    process.env.OMP_DAEMON_DIR = path.join(base,'daemon')
    fixture(id,cwd,dataDir)
    app = await launchDesktop(standalone ? {entry:__filename} : {})
    page = await app.firstWindow()
    page.setDefaultTimeout(15000)
    page.on('pageerror',e=>{if(errors.length<4) errors.push(e.message.slice(0,200))})
    const call = (method,params)=>page.evaluate(([method,params])=>window.forge.call(method,params),[method,params])
    const info = await call('info')
    assert.equal(info.dataDir,dataDir)
    assert.equal(info.home,base)
    if (standalone) assert.equal(info.standalone,true)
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
    const checkConnection = async()=>assert.deepEqual((await call('workers')).map(w=>w.sid),connected ? [id] : [])
    await undo.nth(2).waitFor()
    await checkConnection()
    assert.deepEqual(await visible(),history)
    await input.fill(draft)
    assert.equal(await input.inputValue(),draft)
    trace = await page.evaluateHandle(id=>{
      const events = [], reasons = []
      function record(list,item,limit) {
        if (item && item!==list.at(-1)) list.push(item)
        if (list.length>limit) list.shift()
      }
      window.forge.on(event=>{
        if (event.id!==id) return
        const f = event.frame || event
        record(events,[f.type,f.message?.role,f.message?.stopReason].filter(Boolean).join('/').slice(0,80),32)
        const reason = f.message?.errorMessage || f.error?.message || f.error || f.reason || (f.type==='notice' && f.message)
        if (reason) record(reasons,String(reason).slice(0,200),5)
      })
      new MutationObserver(()=>record(reasons,document.querySelector('.notice')?.textContent?.slice(0,200),5))
        .observe(document.body,{childList:true,subtree:true,characterData:true})
      return {events,reasons}
    },id)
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
    else await checkConnection()
    assert.equal(requests,0)
    confirmed = true
    await confirm.click()
    await dialog.waitFor({state:'hidden'})
    await chat.locator('.oc-assistant .oc-body').filter({hasText:answer}).waitFor({timeout:25000})
    await page.waitForFunction(async id=>(await window.forge.call('workers')).some(w=>w.sid===id && !w.busy),id,{polling:100})
    const rpc = type=>call('rpc',{id,cmd:{type}})
    const state = await rpc('get_state')
    assert.equal(state.sessionId,id)
    assert.equal(state.isSettled,true)
    const active = (await rpc('get_messages')).messages.filter(m=>['user','assistant'].includes(m.role))
    assert.deepEqual(active.map(m=>[m.role,typeof m.content==='string'?m.content:m.content.map(b=>b.text).join('')]),
      [['user',first],['assistant',kept],['user',target],['assistant',answer]])
    await chat.locator('.oc-stop').waitFor({state:'hidden'})
    assert.deepEqual(await visible(),[first,kept,target,answer])
    assert.equal(await input.inputValue(),draft)
    await chat.locator('.oc-send:enabled').waitFor()
    assert.equal(requests,1)
    assert.deepEqual(errors,[])
  } catch (error) {
    console.error({mode,requests,errors,...await trace?.jsonValue().catch(()=>({}))})
    throw modelError || error
  } finally {
    if (safe && !page.isClosed()) await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    await app?.close().catch(()=>{})
    server.close()
    server.closeAllConnections()
    process.chdir(original)
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:150})
  }
  if (modelError) throw modelError
  assert.equal(requests,1)
  console.log(`Regenerate UI (${standalone?'standalone SQLite':'development'}, ${mode}, fuse=${fuse}, restore=${restore}) passed: one request, first turn retained, second answer replaced, third turn excluded, draft unchanged`)
}

if (process.versions.electron) require('./smoke-host.cjs').start({standalone:true})
else test().catch(error=>{console.error(String(error.stack || error).slice(0,1300));process.exitCode=1})
