'use strict'
// node backend/managed-effort-ui-smoke.cjs — standalone desktop, daemon and FOMP, loopback Responses only.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), {once} = require('node:events')
const {randomUUID} = require('node:crypto')
const {fileURLToPath} = require('node:url')
const pkg = path.resolve(__dirname,'../.forge-runtime-standalone')
const prefix = 'forge-managed-effort-'
const provider = 'magpie', model = 'group/managed-effort', route = `${provider}/${model}`
const native = ['low','medium','high','xhigh','max']
const other = 'group/native-only'
const catalog = JSON.stringify({object:'list',data:[model,other].map(id=>({id,object:'model',name:id,
  reasoning_levels:id===model?[...native,'ultra','persistent']:native,context:128000,output:32768}))})

function hiddenHost() {
  const host = require('./smoke-host.cjs')
  const {app,session} = require('electron')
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
  host.start({standalone:true})
}

function configure(agent,port) {
  const file = path.join(agent,'config.yml')
  const config = JSON.parse(fs.readFileSync(file,'utf8'))
  assert.equal(config.models.offline,true)
  assert.equal(config.advisor.enabled,false)
  assert.equal(config.retry.enabled,false)
  config.modelRoles = {default:route,fast:route,tiny:route,task:route}
  config.defaultThinkingLevel = 'high'
  fs.writeFileSync(file,JSON.stringify(config))
  // Only the gateway catalog knows about the two additional effort levels.
  // As in the installed adapter, a group can omit native_endpoints while
  // using a different protocol from the provider default in models.yml.
  const rows = [model,other].map(id=>`      - id: ${id}
        name: ${id}
        api: openai-responses
        contextWindow: 128000
        maxTokens: 32768
        input: [text]
        reasoning: true
        thinking: {mode: effort, efforts: [${native.join(', ')}]}`)
  fs.writeFileSync(path.join(agent,'models.yml'),`providers:
  magpie:
    api: openai-completions
    apiKey: offline
    baseUrl: http://127.0.0.1:${port}/v1
    models:
${rows.join('\n')}
`)
}

function respond(res,answer) {
  const response = {id:'resp_'+randomUUID(),object:'response',model,created_at:Math.floor(Date.now()/1000)}
  const item = {id:'msg_'+randomUUID(),type:'message',role:'assistant',status:'in_progress',content:[]}
  const part = {type:'output_text',text:'',annotations:[]}
  const position = {item_id:item.id,output_index:0,content_index:0}
  let sequence_number = 0
  function send(type,data) {
    type = 'response.'+type
    res.write(`event: ${type}\ndata: ${JSON.stringify({type,sequence_number:sequence_number++,...data})}\n\n`)
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  send('created',{response:{...response,status:'in_progress',output:[]}})
  send('output_item.added',{output_index:0,item})
  send('content_part.added',{...position,part})
  send('output_text.delta',{...position,delta:answer})
  part.text = answer
  send('output_text.done',{...position,text:answer})
  send('content_part.done',{...position,part})
  item.content.push(part)
  item.status = 'completed'
  send('output_item.done',{output_index:0,item})
  send('completed',{response:{...response,status:'completed',output:[item],usage:{input_tokens:20,output_tokens:10,total_tokens:30}}})
  res.end()
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),prefix))
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data')
  const agent = path.join(base,'home','.omp','agent'), projectName = '离线推理强度'
  let app, page, daemon, pending, failure, safe = false, catalogs = 0
  const requests = [], errors = []
  const server = http.createServer(async(req,res)=>{
    if (req.method==='GET' && req.url==='/v1/models') {
      catalogs++
      return res.writeHead(200,{'Content-Type':'application/json'}).end(catalog)
    }
    if (req.method!=='POST') return res.writeHead(404).end()
    try {
      // Reserve the turn on arrival. A retry must never hide a wrong first request.
      const turn = pending
      pending = null
      assert(turn,`Unexpected POST ${req.url}`)
      assert.equal(req.url,'/v1/responses')
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      requests.push(body.reasoning?.effort)
      assert.equal(body.model,model)
      assert.equal(body.stream,true)
      assert(body.input.some(item=>item.role==='user' && JSON.stringify(item.content).includes(turn.prompt)),
        `Wrong user input on POST ${requests.length}`)
      assert.equal(body.reasoning?.effort,turn.effort,`Wrong reasoning.effort on POST ${requests.length}`)
      respond(res,turn.answer)
    } catch (error) {
      failure ??= error
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  try {
    for (const key of Object.keys(process.env)) {
      if (!/^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA)$/i.test(key)) delete process.env[key]
    }
    Object.assign(process.env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,
      TEMP:base,TMP:base,XDG_CONFIG_HOME:base,XDG_CACHE_HOME:base,XDG_DATA_HOME:base,XDG_STATE_HOME:base})
    const {privateProfile,openDaemon,until} = require('./empty-chat-smoke.cjs')
    const launchDesktop = require('./smoke-launch.cjs')
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const port = server.address().port
    privateProfile(base,cwd,dataDir,port)
    configure(agent,port)
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off',motion:'reduce'}))
    daemon = await openDaemon(dataDir,()=>{})
    const {call} = daemon
    await call('titleSettings',{enabled:false,model:route})
    await call('scopeUpdate',{scope:'global',patch:{model:{provider,id:model}}})
    assert.deepEqual(await call('history'),[])
    await call('projectEdit',{action:'create',name:projectName,cwd})
    const env = {...process.env,HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base}
    app = await launchDesktop({entry:__filename,env})
    page = await app.firstWindow()
    page.setDefaultTimeout(12000)
    page.on('pageerror',error=>errors.push(error.message))
    const info = await page.evaluate(()=>window.forge.call('info'))
    assert.equal(info.standalone,true)
    assert.equal(info.dataDir,dataDir)
    assert.equal(info.home,base)
    assert.equal(info.privateAgent,agent)
    assert.equal(info.ompPath,path.join(pkg,'runtime','omp','fomp.exe'))
    safe = true

    await page.locator('.on-source').getByText('Forge',{exact:true}).waitFor()
    await page.locator('.on-new button[aria-label="选择项目并新建 Forge 对话"]').click()
    const dialog = page.getByRole('dialog',{name:'选择新对话的项目'})
    await dialog.locator('.on-options .on-choice').filter({hasText:projectName}).click()
    await dialog.getByRole('button',{name:'新建对话',exact:true}).click()
    await dialog.waitFor({state:'hidden'})
    const chat = page.locator('.primary-view .oc-chat')
    const input = chat.locator('.oc-compose textarea[aria-label="消息"]:not([readonly])')
    const trigger = chat.locator('button.oc-effort[title="推理强度"]')
    const menu = chat.locator('.oc-pop-effort')
    const option = effort=>menu.locator('button').filter({has:page.getByText(effort,{exact:true})})
    const active = ()=>page.evaluate(()=>JSON.parse(localStorage.getItem('forge.last')))
    await input.waitFor()
    const id = await active()
    assert(id)
    await chat.locator('button.oc-model').getByText(model,{exact:true}).waitFor()
    assert.deepEqual(await call('workers'),[])

    async function selected(effort) {
      await trigger.click()
      await option(effort).locator('svg.lucide-check').waitFor({timeout:4000})
      assert.equal(await menu.locator('button:has(svg.lucide-check)').count(),1)
      await trigger.click()
      await menu.waitFor({state:'hidden'})
    }
    async function choose(effort) {
      await trigger.click()
      await option(effort).click()
      await menu.waitFor({state:'hidden'})
      await selected(effort)
    }
    async function send(effort) {
      assert.equal(await active(),id)
      const prompt = 'ASK'+randomUUID().replaceAll('-',''), answer = 'ACK'+randomUUID().replaceAll('-','')
      await input.fill(prompt)
      await chat.locator('.oc-send:enabled').waitFor()
      const count = requests.length+1
      pending = {prompt,answer,effort}
      await input.press('Enter')
      await until(`POST ${count} with ${effort} and settled worker`,async()=>{
        if (failure) throw failure
        if (requests.length<count) return false
        const worker = (await call('workers')).find(w=>w.id===id)
        if (!worker || worker.busy) return false
        assert.equal(worker.sid,id)
        const state = await call('rpc',{id,cmd:{type:'get_state'}})
        if (!state.isSettled) return false
        assert.equal(state.sessionId,id)
        assert.equal(state.model.provider,provider)
        assert.equal(state.model.id,model)
        return true
      })
      await chat.locator('.oc-assistant .oc-body').filter({hasText:answer}).waitFor()
      return answer
    }
    async function reopen(effort,answer) {
      await call('release',{id})
      await page.reload()
      await input.waitFor()
      assert.equal(await active(),id)
      await chat.locator('.oc-assistant .oc-body').filter({hasText:answer}).waitFor()
      // Exercise offline journal parsing (including configuration_update) before
      // any RPC can start a worker or reapply the selected level.
      await selected(effort)
      assert.deepEqual(await call('workers'),[])
    }

    await choose('ultra')
    assert(catalogs>0,'Missing GET /v1/models')
    assert.deepEqual(requests,[])
    await reopen('ultra',await send('ultra'))
    await send('ultra')
    page.setDefaultTimeout(5000)
    await require('./managed-effort-fuse-ui-smoke.cjs')(page,route,`${provider}/${other}`,native)
    await choose('max')
    await reopen('max',await send('max'))
  } catch (error) {
    if (safe && !page.isClosed()) {
      const body = await page.locator('body').innerText({timeout:1500}).catch(()=>'')
      const state = await page.evaluate(async()=>{
        const id=JSON.parse(localStorage.getItem('forge.last'))
        const {configuredThinkingLevel,thinkingLevel,effortError}=await window.forge.call('rpc',{id,cmd:{type:'get_state'}})
        return {configuredThinkingLevel,thinkingLevel,effortError}
      }).catch(e=>e.message)
      console.error({catalogs,requests,errors,state},body.slice(-650))
    }
    throw failure || error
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
  if (failure) throw failure
  assert.deepEqual(requests,['ultra','ultra','max'])
  assert.deepEqual(errors,[])
}

if (process.versions.electron) hiddenHost()
else if (require.main===module) test().then(()=>console.log('Managed effort UI smoke passed (ultra, resumed ultra, max)'))
  .catch(error=>{console.error(error);process.exitCode=1})
