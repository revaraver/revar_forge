'use strict'
// node backend/new-model-ui-smoke.cjs — existing standalone desktop, daemon and OMP.
// The project is a fixture. Only UI actions create chats, choose models and send.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), {once} = require('node:events')
const {randomUUID} = require('node:crypto')
const {fileURLToPath} = require('node:url')
const pkg = path.resolve(__dirname,'../.forge-runtime-standalone')
const prefix = 'forge-new-model-'
const provider = 'demo-local', defaultModel = 'demo-root'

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
  // Forces show:false, offscreen:true, no focus, taskbar, tray or native dialogs.
  host.start({standalone:true})
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),prefix))
  const screenshot = process.env.FORGE_MODEL_SHOT
  const cwd = path.join(base,'project'), dataDir = path.join(base,'data')
  const projectName = '离线模型记忆'
  let app, page, daemon, pending, modelError, safe = false
  const errors = [], requests = []
  const server = http.createServer(async(req,res)=>{
    if (req.method!=='POST') return res.writeHead(404).end()
    try {
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      const {respond,text} = require('./fuse-smoke.cjs')
      // No automatic naming, retries or advisor turns in this private profile.
      // Consume the first request, even when its model is wrong.
      const turn = pending
      pending = null
      requests.push(body.model)
      assert(turn,`Unexpected or duplicate model request: ${body.model}`)
      assert.equal(body.model,turn.model,`Wrong first request model for ${turn.id}`)
      assert.equal(body.reasoning_effort,turn.effort,`Wrong wire effort for ${turn.id}`)
      assert(body.messages.some(m=>m.role==='user' && JSON.stringify(m.content).includes(turn.prompt)),`Wrong prompt for ${turn.id}`)
      respond(res,body,text(turn.answer))
    } catch (error) {
      modelError ??= error
      res.writeHead(400).end()
    }
  })
  try {
    // Keep inherited credentials, provider endpoints, archive paths and broker
    // overrides out of both child processes. privateProfile pins the bundled exes.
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
    const agent = path.join(base,'home','.omp','agent')
    const read = file=>JSON.parse(fs.readFileSync(path.join(agent,file),'utf8'))
    const config = read('config.yml'), {providers} = read('models.yml')
    assert.equal(config.models.offline,true)
    config.defaultThinkingLevel = 'auto'
    // Pin the fixture's wire dialect. An unknown loopback host otherwise receives
    // arithmetic capability probes before the first real chat request.
    providers[provider].compat = {thinkingFormat:'openai',supportsReasoningEffort:true}
    for (const model of providers[provider].models) {
      if (model.id === defaultModel) continue
      model.reasoning = true
      model.thinking = {mode:'effort',efforts:model.id==='demo-worker'?['low','high']:['low','medium','high']}
    }
    fs.writeFileSync(path.join(agent,'config.yml'),JSON.stringify(config))
    fs.writeFileSync(path.join(agent,'models.yml'),JSON.stringify({providers}))
    assert.equal(config.modelRoles.default,`${provider}/${defaultModel}`)
    assert.deepEqual(Object.keys(providers),[provider])
    assert.equal(providers[provider].baseUrl,`http://127.0.0.1:${port}/v1`)
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off',motion:'reduce'}))
    daemon = await openDaemon(dataDir,()=>{})
    const {call} = daemon
    await call('titleSettings',{enabled:false,model:`${provider}/${defaultModel}`})
    assert.deepEqual(await call('history'),[])
    const {projectId} = await call('projectEdit',{action:'create',name:projectName,cwd})
    // The desktop keeps the fixture user home. Only FOMP uses the private agent.
    const env = {...process.env,HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base}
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
    await page.locator('.on-source').getByText('Forge',{exact:true}).waitFor()
    const chat = page.locator('.primary-view .oc-chat')
    const input = chat.locator('.oc-compose textarea[aria-label="消息"]:not([readonly])')
    const button = chat.locator('button.oc-model')
    const active = ()=>page.evaluate(()=>JSON.parse(localStorage.getItem('forge.last')))
    const settings = page.getByRole('dialog',{name:'工作台设置'})
    const scopes = settings.locator('.os-settings')
    const defaultButton = scopes.locator('.os-model button[aria-label="选择默认模型"]')
    const intensity = scopes.getByLabel('默认思考强度')
    const effortButton = chat.locator('button.oc-effort[title="推理强度"]')
    const auxiliary = name => scopes.getByLabel(name+'思考强度',{exact:true})
    const summaryLevel = auxiliary('压缩'), childLevel = auxiliary('普通子代理'), titleLevel = auxiliary('命名')
    const namingLevel = settings.locator('.pf-title').getByLabel('命名思考强度',{exact:true})
    async function saveLevel(select,level,readBack) {
      await select.selectOption(level,{timeout:6000})
      await until('stored '+level,async()=>await readBack()===(level || undefined) && await select.inputValue()===level,5000)
    }
    const savedTitleLevel = async()=> (await call('titleSettings')).thinkingLevel
    const savedLevel = (key,scope='global')=>async()=> (await call('scopeGet',{projectId,cwd}))[scope][key]
    async function checkLevels(levels) {
      await until('available thinking levels',async()=>{
        const values = await intensity.locator('option').evaluateAll(rows=>rows.map(row=>row.value))
        return JSON.stringify(values)===JSON.stringify(levels)
      },5000)
    }
    async function setLevel(level,scope) {
      await intensity.selectOption(level)
      await until('saved effort '+level,async()=>{
        const settings = await call('scopeGet',{projectId,cwd})
        return settings[scope].thinkingLevel===(level || undefined) && await intensity.inputValue()===level
      },5000)
    }
    const ids = []
    const workerModel = 'demo-worker', captainModel = 'demo-captain'
    const route = id=>({provider,id})
    async function noChat() {
      assert(!await active(),'Unexpected active chat while setting the default')
      assert.equal(await chat.count(),0)
      assert.deepEqual(await call('history'),[])
      assert.deepEqual(await call('workers'),[])
      assert.deepEqual(requests,[])
    }
    async function openSettings(scope) {
      await page.locator('.on-footer [title="设置"]').click()
      await settings.getByRole('button',{name:'配置与插件',exact:true}).click()
      if (scope==='项目') await scopes.locator('.os-project-choice').selectOption(projectId)
      await scopes.locator('.os-levels').getByRole('button',{name:scope,exact:true,pressed:true}).waitFor()
      await scopes.locator('.os-pages').getByRole('button',{name:'模型与上下文',exact:true}).click()
      await defaultButton.waitFor()
    }
    async function checkModelButtons(scope) {
      const expected = ['选择默认模型','选择普通子代理模型','选择压缩模型']
      if (scope==='全局') {
        await scopes.getByRole('button',{name:'选择命名模型',exact:true,disabled:false}).waitFor()
        expected.push('选择命名模型')
      }
      const buttons = await scopes.getByRole('button',{name:/^选择.*模型$/}).evaluateAll(rows=>rows.map((button,i)=>{
        const {left,top,bottom,width,height} = button.getBoundingClientRect()
        const field = button.closest('.os-field')
        const adjacent = !i || rows[i-1].closest('.os-field').nextElementSibling===field
        const row = field.getBoundingClientRect()
        return {label:button.getAttribute('aria-label'),left,top,bottom,width,height,adjacent,rowTop:row.top,rowBottom:row.bottom}
      }))
      assert.deepEqual(buttons.map(b=>b.label),expected)
      for (const [i,b] of buttons.entries()) {
        assert(b.width>0 && b.height>0 && b.adjacent,JSON.stringify(b))
        if (!i) continue
        const prev = buttons[i-1]
        assert(Math.abs(b.left-prev.left)<2 && b.top>=prev.bottom && Math.abs(b.rowTop-prev.rowBottom)<2,JSON.stringify({prev,b}))
      }
    }
    async function verifySaveAndClose(projectModel) {
      // Wait for persistence while settings are still open, without clicking Save.
      await until(`automatic save of ${projectModel || workerModel}`,async()=>{
        const {global,project} = await call('scopeGet',{projectId,cwd})
        return global.model?.id===workerModel && project.model?.id===projectModel
      },10000)
      await checkDefaults(projectModel)
      await settings.locator('button[title="关闭设置"]').click()
      await settings.waitFor({state:'hidden'})
    }
    async function checkDefaults(projectModel) {
      const {global,project,projectConfig} = await call('scopeGet',{projectId,cwd})
      assert.deepEqual(global.model,route(workerModel))
      assert.deepEqual(project.model,projectModel && route(projectModel))
      assert.deepEqual(projectConfig.model,route(projectModel || workerModel))
    }
    async function newChat() {
      const previous = ids.length ? await input.elementHandle() : null
      if (!previous) {
        await page.locator('.on-new button[aria-label="选择项目并新建 Forge 对话"]').click()
        const dialog = page.getByRole('dialog',{name:'选择新对话的项目'})
        await dialog.locator('.on-options .on-choice').filter({hasText:projectName}).click()
        assert.equal(await dialog.locator('.os-create-template select').inputValue(),'')
        await dialog.getByRole('button',{name:'新建对话',exact:true}).click()
        await dialog.waitFor({state:'hidden'})
      } else {
        await page.locator('.on-new').getByRole('button',{name:'新建对话',exact:true}).click()
        // forge.last changes before React unmounts the old model button.
        await previous.waitForElementState('hidden')
        await previous.dispose()
      }
      await input.waitFor()
      const id = await active()
      assert(id && !ids.includes(id),'New chat reused a previous session')
      ids.push(id)
      let rows
      await until(`new chat ${id} in history`,async()=>{
        rows = await call('history')
        return rows.some(row=>row.id===id)
      },10000)
      assert.deepEqual(rows.map(row=>row.id).sort(),[...ids].sort())
      const row = rows.find(row=>row.id===id)
      assert.equal(row.source,'omp')
      assert.equal(row.cwd,cwd)
      assert.equal((await call('projectTree')).members['sid:'+id],projectId)
      assert.deepEqual(await call('transcript',{file:row.file}),[])
      assert.equal(await input.inputValue(),'')
      return id
    }
    async function displayed(id,model) {
      await button.getByText(model,{exact:true}).waitFor({timeout:10000})
      assert.equal(await active(),id)
      assert.equal((await button.innerText()).trim(),model)
      assert.equal((await button.getAttribute('title')).split(' · ')[0],`${provider}/${model}`)
    }
    async function choose(trigger,model) {
      await trigger.click()
      const picker = page.locator('.model-picker')
      await picker.getByLabel('全局搜索模型').fill(model)
      const option = picker.locator(`button[title="${provider}/${model}"]`)
      assert.notEqual(await option.getAttribute('aria-current'),'true')
      await option.click()
      await picker.waitFor({state:'hidden'})
    }
    async function existingChat(id,model) {
      await displayed(id,model)
      const state = await call('rpc',{id,cmd:{type:'get_state'}})
      assert.equal(state.sessionId,id)
      assert.equal(state.model.provider,provider)
      assert.equal(state.model.id,model)
    }
    async function sendAndCheck(id,model,turn=1,effort='high') {
      await displayed(id,model)
      const expected = {low:'低',medium:'中',high:'高'}[effort]
      await effortButton.filter({hasText:expected}).waitFor({timeout:5000})
      const prompt = 'FIRST'+randomUUID().replaceAll('-','')
      const answer = 'ACK'+randomUUID().replaceAll('-','')
      await input.fill(prompt)
      await chat.locator('.oc-send:enabled').waitFor()
      await displayed(id,model)
      pending = {id,model,prompt,answer,effort}
      await input.press('Enter')
      await until(`first request and settled worker for ${id}`,async()=>{
        if (modelError) throw modelError
        if (pending) return false
        const worker = (await call('workers')).find(w=>w.id===id)
        if (!worker || worker.busy) return false
        assert.equal(worker.sid,id)
        assert(!worker.fuseRootSid)
        const state = await call('rpc',{id,cmd:{type:'get_state'}})
        if (!state.isSettled) return false
        assert.equal(state.sessionId,id)
        assert.equal(state.model.provider,provider)
        assert.equal(state.model.id,model)
        assert.equal(state.configuredThinkingLevel || state.thinkingLevel,effort)
        return true
      })
      await chat.locator('.oc-assistant .oc-body').filter({hasText:answer}).waitFor()
      const {messages} = await call('rpc',{id,cmd:{type:'get_messages'}})
      const users = messages.filter(m=>m.role==='user')
      assert.equal(users.length,turn)
      assert(JSON.stringify(users.at(-1).content).includes(prompt))
      assert(messages.some(m=>m.role==='assistant' && JSON.stringify(m.content).includes(answer)))
      await displayed(id,model)
      console.log('Chat displayed and sent with',model,effort,'in',id)
    }

    await noChat()
    const fixed = {enabled:false,model:`${provider}/${defaultModel}`}
    const following = {...fixed,followCurrent:true}
    const titleButton = settings.locator('.pf-title').getByRole('button',{name:'选择命名模型',exact:true,disabled:false})
    async function openNaming() {
      await page.locator('.on-footer [title="设置"]').click()
      await settings.getByRole('button',{name:'对话命名',exact:true}).click()
      await titleButton.waitFor()
    }
    async function checkNamingAndClose(expected) {
      await titleButton.waitFor()
      assert.deepEqual(await call('titleSettings'),expected)
      await settings.locator('button[title="关闭设置"]').click()
      await settings.waitFor({state:'hidden'})
    }
    await openNaming()
    await titleButton.click()
    await page.locator('button[aria-label="跟随当前对话模型"]').click()
    await page.locator('.model-picker').waitFor({state:'hidden'})
    assert.equal(await namingLevel.count(),0)
    await checkNamingAndClose(following)
    await openNaming()
    assert.deepEqual(await call('titleSettings'),following)
    assert.equal(await settings.locator('.pf-title code').innerText(),'跟随当前对话模型')
    await choose(titleButton,defaultModel)
    await checkNamingAndClose(fixed)
    await noChat()
    assert.equal((await call('scopeGet',{})).global.model,undefined)
    await openSettings('全局')
    const originals = scopes.getByRole('switch',{name:'压缩后注入用户原话',exact:true})
    const resetOriginals = scopes.getByRole('button',{name:'压缩后注入用户原话 · 恢复默认',exact:true})
    async function checkOriginals(setting) {
      await until(`原话注入默认值 ${setting}`,async()=>{
        const {global} = await call('scopeGet',{})
        return global.originalTurns===setting && await originals.getAttribute('aria-checked')===String(setting===true)
      },5000)
    }
    await checkOriginals(undefined)
    await originals.click()
    await checkOriginals(true)
    if (screenshot) await originals.locator('xpath=ancestor::*[contains(@class,"os-field")][1]').screenshot({path:screenshot+'.originals.png'})
    await settings.locator('button[title="关闭设置"]').click()
    await openSettings('项目')
    assert.equal(await originals.count(),0)
    await scopes.locator('.os-levels').getByRole('button',{name:'全局',exact:true}).click()
    await checkOriginals(true)
    await originals.click()
    await checkOriginals(false)
    await resetOriginals.click()
    await checkOriginals(undefined)
    await noChat()
    console.log('Global original-turn setting: off by default, saved, reopened, global only, disabled and reset without a chat')
    await scopes.getByText('该模型没有可调的思考档位。').first().waitFor({timeout:6000})
    const subagentButton=scopes.getByRole('button',{name:'选择普通子代理模型',exact:true})
    assert.match(await subagentButton.innerText(),/沿用父模型/)
    await subagentButton.click()
    const followParent=page.locator('.model-picker').getByRole('button',{name:'沿用父模型',exact:true})
    assert.equal(await followParent.getAttribute('aria-pressed'),'true')
    await page.locator('.model-picker').getByTitle(`${provider}/${captainModel}`,{exact:true}).waitFor()
    await page.locator('.model-picker').getByTitle('关闭模型选择').click()
    await noChat()
    await choose(defaultButton,captainModel)
    await checkLevels(['','auto','off','low','medium','high'])
    await setLevel('medium','global')
    await choose(defaultButton,workerModel)
    await checkLevels(['','medium','auto','off','low','high'])
    assert.equal(await intensity.inputValue(),'medium')
    assert.equal((await call('scopeGet',{projectId,cwd})).global.thinkingLevel,'medium')
    assert.match(await intensity.locator('option:checked:disabled').innerText(),/中.*medium.*不可用/)
    await scopes.getByRole('alert').filter({hasText:'不支持已选的「中 · medium」'}).waitFor()
    assert.match(await intensity.locator('option').first().innerText(),/默认.*自动/)
    const row = await scopes.locator('.os-model-row:has([aria-label="默认思考强度"])').evaluate(el=>{
      const model=el.querySelector('button').getBoundingClientRect(), effort=el.querySelector('select').getBoundingClientRect()
      return {width:el.clientWidth,overflow:el.scrollWidth>el.clientWidth,beside:model.right<effort.left && Math.abs(model.top-effort.top)<4}
    })
    assert(!row.overflow && row.beside,JSON.stringify(row))
    const narrow = await scopes.evaluate(el=>{
      const previous=el.style.width
      try {
        el.style.width='385px'
        const group=el.querySelector('.os-model-row'), model=group.querySelector('button').getBoundingClientRect(), effort=group.querySelector('select').getBoundingClientRect()
        return {overflow:group.scrollWidth>group.clientWidth,below:model.bottom<=effort.top,visible:effort.width>115}
      } finally { el.style.width=previous }
    })
    assert.deepEqual(narrow,{overflow:false,below:true,visible:true})
    console.log('Model and effort layout',row,narrow)
    await defaultButton.click()
    const popup=page.locator('.model-picker')
    await popup.getByLabel('默认思考强度').selectOption('low')
    await until('popup changed default',async()=>await intensity.inputValue()==='low',5000)
    await popup.getByTitle('关闭模型选择').click()
    await setLevel('high','global')
    await verifySaveAndClose()
    await noChat()
    await sendAndCheck(await newChat(),workerModel)

    const manual = await newChat()
    await displayed(manual,workerModel)
    await choose(button,captainModel)
    await displayed(manual,captainModel)
    await checkDefaults()
    await effortButton.click()
    await chat.locator('.oc-pop-effort button').filter({hasText:'low'}).click()
    await sendAndCheck(manual,captainModel,1,'low')
    await checkDefaults()
    await page.reload()
    await input.waitFor()
    await existingChat(manual,captainModel)
    await openNaming()
    await titleButton.click()
    const namingPicker=page.locator('.model-picker')
    await namingPicker.getByText(`当前对话 · ${provider}/${captainModel}`,{exact:true}).waitFor({timeout:6000})
    await namingPicker.getByTitle('关闭模型选择').click()
    await checkNamingAndClose(fixed)
    await checkDefaults()
    // A renderer reload keeps the worker alive. Also exercise OMP's real --resume.
    await call('release',{id:manual})
    await page.reload()
    await input.waitFor()
    await displayed(manual,captainModel)
    assert(!(await call('workers')).some(w=>w.id===manual))
    await sendAndCheck(manual,captainModel,2,'low')
    await checkDefaults()

    const inherited = await newChat()
    await sendAndCheck(inherited,workerModel)
    await openSettings('项目')
    await choose(defaultButton,captainModel)
    await checkLevels(['','auto','off','low','medium','high'])
    assert.match(await intensity.locator('option').first().innerText(),/继承全局.*高/)
    await setLevel('medium','project')
    await verifySaveAndClose(captainModel)
    await existingChat(inherited,workerModel)

    const overridden = await newChat()
    await sendAndCheck(overridden,captainModel,1,'medium')
    await openSettings('项目')
    await setLevel('','project')
    await scopes.getByRole('button',{name:'默认模型 · 恢复继承',exact:true}).click()
    await verifySaveAndClose()
    await existingChat(overridden,captainModel)
    const parent = await newChat()
    await sendAndCheck(parent,workerModel)
    assert.equal(read('config.yml').defaultThinkingLevel,'auto')
    await openSettings('全局')
    await checkLevels(['','auto','off','low','high'])
    assert.equal(await intensity.inputValue(),'high')
    await setLevel('auto','global')
    await setLevel('','global')
    await verifySaveAndClose()
    await checkDefaults()

    // Reopen the entire settings dialog so picker state cannot mask a failed save.
    const parentOption = popup.locator(`button[title="${provider}/${workerModel}"]`)
    const childOption = popup.locator(`button[title="${provider}/${captainModel}"]`)
    async function checkPicker(trigger,follow,following) {
      await trigger.click()
      assert.equal(await follow.getAttribute('aria-pressed'),String(following))
      assert.equal(await childOption.getAttribute('aria-current'),String(!following))
    }
    async function selectCaptain() {
      await parentOption.waitFor()
      await popup.getByLabel('全局搜索模型').fill(captainModel)
      await parentOption.waitFor({state:'hidden'})
      await childOption.click()
      await popup.waitFor({state:'hidden'})
    }
    const compactionButton = scopes.getByRole('button',{name:'选择压缩模型',exact:true})
    const followCurrent = popup.getByRole('button',{name:'沿用当前对话模型',exact:true})
    const fixedCompaction = `${provider}/${captainModel}`
    const before = await call('scopeGet',{id:parent,cwd})
    assert.equal(before.config.compactionModel,undefined)
    async function checkCompaction(globalModel,projectModel) {
      const effective = projectModel ?? globalModel
      const label = effective===fixedCompaction ? fixedCompaction : '沿用当前对话模型'
      await compactionButton.getByText(label,{exact:true}).waitFor()
      const {global,project,projectConfig,config} = await call('scopeGet',{id:parent,cwd})
      assert.equal(global.compactionModel,globalModel)
      assert.equal(project.compactionModel,projectModel)
      assert.equal(projectConfig.compactionModel,effective)
      assert.deepEqual(config,effective ? {...before.config,compactionModel:effective} : before.config)
    }
    await openSettings('全局')
    if (screenshot) await scopes.locator('.os-models').screenshot({path:screenshot})
    await checkModelButtons('全局')
    await checkCompaction()
    await checkPicker(compactionButton,followCurrent,true)
    await selectCaptain()
    await checkCompaction(fixedCompaction)
    assert.equal(await childLevel.count(),0)
    await saveLevel(summaryLevel,'medium',savedLevel('compactionThinkingLevel'))
    await compactionButton.click()
    await saveLevel(popup.getByLabel('压缩思考强度',{exact:true}),'low',savedLevel('compactionThinkingLevel'))
    await popup.getByTitle('关闭模型选择').click()
    await saveLevel(summaryLevel,'medium',savedLevel('compactionThinkingLevel'))
    await choose(subagentButton,workerModel)
    await saveLevel(childLevel,'high',savedLevel('subagentThinkingLevel'))
    assert.deepEqual(await childLevel.locator('option').evaluateAll(rows=>rows.map(row=>row.value)),['','auto','off','low','high'])
    const titlePicker = scopes.getByRole('button',{name:'选择命名模型',exact:true})
    await choose(titlePicker,captainModel)
    await saveLevel(titleLevel,'low',savedTitleLevel)
    assert.equal(await intensity.inputValue(),'')
    const layout=await scopes.locator('.os-models').evaluate(el=>Array.from(el.querySelectorAll('select[aria-label$="思考强度"]'),s=>{
      const rect=s.getBoundingClientRect(), parent=el.getBoundingClientRect()
      return rect.width>100 && rect.right<=parent.right && rect.left>=parent.left
    }))
    assert.deepEqual(layout,[true,true,true,true])
    const compactLayout=await scopes.evaluate(el=>{
      const previous=el.style.width
      try {
        el.style.width='385px'
        return [...el.querySelectorAll('.os-model-row')].every(row=>{
          const button=row.querySelector('button').getBoundingClientRect(), select=row.querySelector('select').getBoundingClientRect()
          return row.scrollWidth<=row.clientWidth && button.bottom<=select.top && select.width>115
        })
      } finally { el.style.width=previous }
    })
    assert(compactLayout,'窄窗口模型或档位溢出')
    if (screenshot) await scopes.locator('.os-models').screenshot({path:screenshot+'.levels.png'})
    await verifySaveAndClose()
    await openNaming()
    assert.equal(await namingLevel.inputValue(),'low')
    await saveLevel(namingLevel,'off',savedTitleLevel)
    await checkNamingAndClose({...fixed,model:fixedCompaction,thinkingLevel:'off'})
    await openSettings('全局')
    assert.equal(await titleLevel.inputValue(),'off')
    assert.equal(await childLevel.inputValue(),'high')
    assert.equal(await summaryLevel.inputValue(),'medium')
    await saveLevel(titleLevel,'',savedTitleLevel)
    await choose(titlePicker,defaultModel)
    await subagentButton.click()
    await followParent.click()
    await popup.waitFor({state:'hidden'})
    assert.equal(await childLevel.count(),0)
    assert.equal(await savedLevel('subagentThinkingLevel')(),undefined)
    await scopes.getByRole('button',{name:'普通子代理模型 · 恢复默认',exact:true}).click()
    await until('reset child route',async()=>!await savedLevel('subagentModel')(),5000)
    await verifySaveAndClose()
    await openSettings('项目')
    await checkModelButtons('项目')
    assert.match(await summaryLevel.locator('option:checked').innerText(),/继承.*中/)
    await saveLevel(summaryLevel,'high',savedLevel('compactionThinkingLevel','project'))
    await saveLevel(summaryLevel,'',savedLevel('compactionThinkingLevel','project'))
    await verifySaveAndClose()
    await openSettings('全局')
    await saveLevel(summaryLevel,'',savedLevel('compactionThinkingLevel'))
    await verifySaveAndClose()
    await openSettings('项目')
    await checkCompaction(fixedCompaction)
    await checkPicker(compactionButton,followCurrent,false)
    await followCurrent.click()
    await popup.waitFor({state:'hidden'})
    await checkCompaction(fixedCompaction,'parent')
    assert.equal(await summaryLevel.count(),0)
    await verifySaveAndClose()
    await openSettings('项目')
    await checkPicker(compactionButton,followCurrent,true)
    await popup.getByTitle('关闭模型选择').click()
    await scopes.getByRole('button',{name:'压缩模型 · 恢复继承',exact:true}).click()
    await checkCompaction(fixedCompaction)
    await verifySaveAndClose()
    await openSettings('全局')
    await scopes.getByRole('button',{name:'压缩模型 · 恢复默认',exact:true}).click()
    await checkCompaction()
    await verifySaveAndClose()
    assert.deepEqual(await call('titleSettings'),fixed)

    async function openSubagentPicker(inherit) {
      await openSettings('全局')
      await checkPicker(subagentButton,followParent,inherit)
    }
    async function closeAndCheckParent(expected) {
      await popup.waitFor({state:'hidden'})
      assert.equal((await call('scopeGet',{id:parent,cwd})).config.subagentModel ?? 'parent',expected)
      await settings.locator('button[title="关闭设置"]').click()
      await settings.waitFor({state:'hidden'})
      await existingChat(parent,workerModel)
      await checkDefaults()
    }
    await existingChat(parent,workerModel)
    await openSubagentPicker(true)
    await selectCaptain()
    await closeAndCheckParent(`${provider}/${captainModel}`)
    await openSubagentPicker(false)
    await followParent.click()
    await closeAndCheckParent('parent')
    await openSubagentPicker(true)
    await popup.getByTitle('关闭模型选择').click()
    await closeAndCheckParent('parent')
  } catch (error) {
    if (safe && !page.isClosed()) {
      const body = await page.locator('body').innerText({timeout:1500}).catch(()=>'')
      console.error({requests,errors},body.slice(-650))
    }
    throw modelError || error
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
  if (modelError) throw modelError
  assert.deepEqual(requests,['demo-worker','demo-captain','demo-captain','demo-worker','demo-captain','demo-worker'])
  assert.deepEqual(errors,[])
}

if (process.versions.electron) hiddenHost()
else if (require.main===module) test().then(()=>console.log('New model UI smoke passed, including grouped model controls, global defaults, manual selection, reload, project inheritance, compaction and subagent model selection'))
  .catch(error=>{console.error(error);process.exitCode=1})
