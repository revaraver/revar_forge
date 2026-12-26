'use strict'
// node backend/offline-command-ui-smoke.cjs — real standalone desktop, daemon and FOMP.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), {once} = require('node:events')
const {randomUUID} = require('node:crypto')
const {fileURLToPath} = require('node:url')
const pkg = path.resolve(__dirname,'../.forge-runtime-standalone')
const prefix = 'forge-offline-command-'

function hiddenHost() {
  const host = require('./smoke-host.cjs')
  const {app,session,ipcMain} = require('electron')
  const {HOME:base,FORGE_PRIVATE_ROOT,FORGE_DATA} = process.env
  assert(path.isAbsolute(base) && path.basename(base).startsWith(prefix))
  assert.equal(FORGE_PRIVATE_ROOT,base)
  assert.equal(FORGE_DATA,path.join(base,'data'))
  const desktop = path.join(FORGE_DATA,'desktop')
  fs.mkdirSync(desktop,{recursive:true})
  app.setPath('userData',desktop)
  app.setPath('sessionData',desktop)
  app.commandLine.appendSwitch('disable-background-networking')
  app.commandLine.appendSwitch('disable-component-update')
  app.once('ready',()=>{
    const dist = path.join(pkg,'dist-v2')
    session.defaultSession.webRequest.onBeforeRequest(({url},reply)=>{
      const target = new URL(url)
      const file = target.protocol==='file:' && !target.host && path.relative(dist,fileURLToPath(target))
      const local = file && !path.isAbsolute(file) && !file.startsWith('..')
      reply({cancel:!local && !['about:','data:','blob:'].includes(target.protocol)})
    })
  })
  // Hold the real catalog reply until the renderer has dispatched /compact.
  // This makes an unnecessary dependency on catalog completion deterministic.
  const gate = Promise.withResolvers()
  const handle = ipcMain.handle
  app.compactCalls = []
  app.releaseCatalog = gate.resolve
  ipcMain.handle = function(channel,handler) {
    if (channel !== 'forge-call') return handle.call(this,channel,handler)
    return handle.call(this,channel,async (event,method,params)=>{
      if (method !== 'rpc' || params.id !== process.env.COLD_COMPACT_ID) return handler(event,method,params)
      if (params.cmd.type === 'compact') {
        // The two-message fixture can be too short to compact. Count completed
        // attempts on either outcome before starting the next command.
        try { return await handler(event,method,params) }
        finally { app.compactCalls.push(params.cmd) }
      }
      const result = await handler(event,method,params)
      if (params.cmd.type === 'get_available_commands') await gate.promise
      return result
    })
  }
  try { host.start({standalone:true}) } finally { ipcMain.handle = handle }
}

// Seed completed conversations before the private daemon imports its history.
// Neither fixture has ever been connected through the desktop.
function saveHistory(agent,cwd,title) {
  const id = randomUUID(), time = Date.now()-60000, timestamp = new Date(time).toISOString()
  const bucket = path.join(agent,'sessions','-project')
  fs.mkdirSync(bucket,{recursive:true})
  const answer = '已保存 '+id
  const rows = [
    {type:'session',version:3,id,cwd,timestamp,title},
    {type:'message',id:'00000001',parentId:null,timestamp,message:{role:'user',content:title,timestamp:time}},
    {type:'message',id:'00000002',parentId:'00000001',timestamp:new Date(time+100).toISOString(),
      message:{role:'assistant',content:[{type:'text',text:answer}],timestamp:time+100,stopReason:'stop',
        provider:'demo-local',model:'demo-root',api:'openai-completions',
        usage:{input:10,output:10,totalTokens:20,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}}
  ]
  fs.writeFileSync(path.join(bucket,timestamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
  return {id,title,answer}
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),prefix))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data')
  const agent = path.join(base,'home','.omp','agent')
  const requests = [], errors = [], feedback = [], messages = []
  let app, page, daemon, safe = false
  const server = http.createServer((req,res)=>{
    // FOMP probes the loopback provider's metadata with GET on startup.
    // No inference, prompt or title request may reach this endpoint.
    if (req.method !== 'GET') requests.push(`${req.method} ${req.url}`)
    res.writeHead(400).end()
  })
  try {
    for (const key of Object.keys(process.env)) {
      if (!/^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA)$/i.test(key)) delete process.env[key]
    }
    Object.assign(process.env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,
      TEMP:base,TMP:base,XDG_CONFIG_HOME:base,XDG_CACHE_HOME:base})
    const {privateProfile,openDaemon,until} = require('./empty-chat-smoke.cjs')
    const launchDesktop = require('./smoke-launch.cjs')
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const port = server.address().port
    privateProfile(base,cwd,dataDir,port)
    const file = path.join(agent,'models.yml')
    const {providers} = JSON.parse(fs.readFileSync(file,'utf8'))
    assert.deepEqual(Object.keys(providers),['demo-local'])
    assert.equal(providers['demo-local'].baseUrl,`http://127.0.0.1:${port}/v1`)
    // Prevent wire capability probes from counting as chat requests.
    providers['demo-local'].compat = {thinkingFormat:'openai',supportsReasoningEffort:true}
    fs.writeFileSync(file,JSON.stringify({providers}))
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off',motion:'reduce'}))
    const known = saveHistory(agent,cwd,'历史冷档查询')
    const unknown = saveHistory(agent,cwd,'未知命令草稿')
    const button = saveHistory(agent,cwd,'按钮冷档查询')
    const palette = saveHistory(agent,cwd,'面板冷档查询')
    const compact = saveHistory(agent,cwd,'首次回车压缩')
    daemon = await openDaemon(dataDir,({type,id,frame})=>{
      if (type!=='rpc') return
      if (frame.type==='message_start') messages.push([id,frame.message?.role])
      if ((frame.type==='extension_ui_request' && frame.method==='notify' || frame.type==='notice') && frame.message?.startsWith('当前分支冷档')) {
        feedback.push({id,message:frame.message})
      }
    })
    const {call} = daemon
    await call('titleSettings',{enabled:false,model:'demo-local/demo-root'})
    const history = await call('history')
    assert.deepEqual(history.map(row=>row.id).sort(),[known.id,unknown.id,button.id,palette.id,compact.id].sort())
    const env = {...process.env,HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,COLD_COMPACT_ID:compact.id}
    app = await launchDesktop({entry:__filename,env})
    page = await app.firstWindow()
    page.setDefaultTimeout(30000)
    page.on('pageerror',error=>errors.push(error.message))
    const info = await page.evaluate(()=>window.forge.call('info'))
    assert.equal(info.standalone,true)
    assert.equal(info.dataDir,dataDir)
    assert.equal(info.home,base)
    assert.equal(info.privateAgent,agent)
    assert.equal(info.ompPath,path.join(pkg,'runtime','omp','fomp.exe'))
    safe = true
    const chat = page.locator('.primary-view .oc-chat')
    const input = chat.locator('.oc-compose textarea[aria-label="消息"]:not([readonly])')
    const notice = page.locator('button.notice')
    async function openSaved({id,title,answer}) {
      await page.locator('.on-session .on-open').getByText(title,{exact:true}).click()
      await chat.locator('.oc-assistant').filter({hasText:answer}).waitFor()
      await input.waitFor()
      assert.equal(await input.inputValue(),'')
      assert(!(await call('workers')).some(worker=>worker.sid===id),'Opening saved history started a worker')
    }
    await openSaved(known)
    assert.deepEqual(await call('workers'),[])
    // Catch an erroneous rejection even if a later notification replaces it.
    const observed = await page.evaluateHandle(()=>{
      const notices = new Set()
      const observer = new MutationObserver(()=>{
        for (const node of document.querySelectorAll('button.notice,.oc-suggest-empty,.oc-suggest-error')) notices.add(node.textContent)
      })
      observer.observe(document.querySelector('main.layout'),{subtree:true,childList:true,characterData:true})
      return () => { observer.disconnect(); return [...notices] }
    })
    await input.fill('/forge-p0 冷档')
    await chat.getByRole('button',{name:'加载全部命令',exact:true}).waitFor()
    assert.deepEqual(await call('workers'),[],'Typing alone started a worker before Enter')
    await input.press('Enter')
    await notice.filter({hasText:'当前分支冷档'}).waitFor()
    const shown = await notice.innerText()
    assert.match(shown,/当前分支冷档 0 项/)
    assert(shown.replaceAll('\\','/').includes(`forge-milestones/${known.id}`),shown)
    assert.match(shown,/forge_recall milestone/)
    await until('command editor cleared',async()=>await input.inputValue()==='',5000)
    assert.deepEqual((await call('workers')).map(worker=>worker.sid),[known.id])
    assert.deepEqual(feedback,[{id:known.id,message:shown}])
    const notices = await observed.evaluate(stop=>stop())
    await observed.dispose()
    assert.doesNotMatch(notices.join('\n'),/没有这条命令|没有匹配的命令|原文未发送|会话未连接|未调用模型/)
    assert.deepEqual(requests,[])

    // Exercise the unknown command as the very first submission on another saved chat.
    await openSaved(unknown)
    const draft = '/forge-unknown-command  保留原文'
    await input.fill(draft)
    await input.press('Enter')
    await notice.filter({hasText:/没有这条命令.*原文未发送/}).waitFor()
    assert.equal(await input.inputValue(),draft)
    // A fuzzy match is not an explicit choice, even with a loaded catalog.
    await input.fill('/compac')
    await input.press('Enter')
    assert.equal(await input.inputValue(),'/compac')
    await input.press('Tab')
    assert.match(await input.inputValue(),/^\/compact\s*$/)
    await openSaved(button)
    await input.fill('/forge-p0 冷档')
    await chat.locator('.oc-send').click()
    await notice.filter({hasText:button.id}).waitFor()
    await until('button cleared original command',async()=>await input.inputValue()==='',5000)
    await openSaved(palette)
    await input.fill('保留草稿')
    await input.dispatchEvent('forge:commands')
    const search = chat.getByLabel('搜索命令')
    await search.fill('/forge-p0 冷档')
    await search.press('Enter')
    await notice.filter({hasText:palette.id}).waitFor()
    assert.equal(await input.inputValue(),'保留草稿')
    assert.deepEqual(feedback.map(row=>row.id),[known.id,button.id,palette.id])
    await openSaved(compact)
    await input.fill('/compact')
    await input.press('Enter')
    await until('cold compact before catalog reply',async()=>await input.inputValue()==='',15000)
    await until('compact RPC',()=>app.evaluate(({app})=>app.compactCalls.length>0),5000)
    await input.fill('/forge-p0 冷档')
    await input.press('Enter')
    await input.press('Enter')
    await app.evaluate(({app})=>app.releaseCatalog())
    await notice.filter({hasText:compact.id}).waitFor()
    await until('extension after compact',async()=>await input.inputValue()==='',5000)
    // Checkout may move the journal to FOMP's canonical workspace bucket.
    const current = await call('history')
    assert.deepEqual(current.map(row=>row.id).sort(),history.map(row=>row.id).sort())
    for (const row of current) {
      const transcript = await call('transcript',{file:row.file})
      assert.deepEqual(transcript.filter(m=>m.role==='user' || m.role==='assistant').map(m=>m.role),['user','assistant'])
    }
    assert.deepEqual(await app.evaluate(({app})=>app.compactCalls),[{type:'compact'}])
    assert.deepEqual(feedback.map(row=>row.id),[known.id,button.id,palette.id,compact.id])
  } catch (error) {
    if (safe && !page.isClosed()) console.error({requests,errors,feedback,messages},(await page.locator('body').innerText({timeout:1500}).catch(()=>'')).slice(-650))
    throw error
  } finally {
    try {
      try { await app?.close() } finally { await daemon?.close() }
    } finally {
      server.close()
      server.closeAllConnections()
      process.chdir(original)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:200})
    }
  }
  assert.deepEqual(requests,[])
  assert.deepEqual(messages,[])
  assert.deepEqual(errors,[])
}

if (process.versions.electron) hiddenHost()
else if (require.main===module) test().then(()=>console.log('Offline command UI smoke passed: cold compact, real archive feedback, preserved unknown commands and zero model requests'))
  .catch(error=>{console.error(error);process.exitCode=1})
