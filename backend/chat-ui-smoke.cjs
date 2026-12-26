'use strict'
// Hidden Electron, real daemon + OMP, synthetic model on loopback only.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http')
const {once} = require('node:events'), {randomUUID} = require('node:crypto'), assert = require('node:assert/strict')

function seedArchive(root,sid,messages) {
  const {DatabaseSync} = require('node:sqlite')
  fs.mkdirSync(path.join(root,'conversations'),{recursive:true})
  const db = new DatabaseSync(path.join(root,'conversation_summaries.db'))
  try {
    db.exec(`CREATE TABLE conversation_summaries(conversation_id PRIMARY KEY, title);
      CREATE TABLE conversations_fts(conversation_id, chunk_index, user_step_byte_offsets, agent_step_byte_offsets, user_body, agent_body)`)
    db.prepare('INSERT INTO conversation_summaries VALUES (?,?)').run(sid,'归档历史测试')
    db.prepare('INSERT INTO conversations_fts VALUES (?,?,?,?,?,?)').run(sid,0,'[[0,0]]','[[1,0]]',messages[0].text,messages[1].text)
  } finally {db.close()}
  const raw = new DatabaseSync(path.join(root,'conversations',sid+'.db'))
  try {raw.exec('CREATE TABLE steps(idx, step_type, step_payload)')} finally {raw.close()}
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-contact-'))
  const screenshot = process.env.FORGE_CHAT_SCREENSHOT && path.resolve(process.env.FORGE_CHAT_SCREENSHOT)
  const dataDir = path.join(base,'data'), cwd = path.join(base,'project'), id = randomUUID()
  const archiveId = randomUUID(), archivePrompt = `请查询 ${archiveId} 的历史`
  const archived = [{role:'user',text:'归档中的问题'},{role:'assistant',text:`归档答复 ${randomUUID()}`}]
  const launchDesktop = require('./smoke-launch.cjs'), {respond,text,tools,call} = require('./fuse-smoke.cjs')
  const {privateProfile,openDaemon} = require('./empty-chat-smoke.cjs')
  const workerIds = new Set()
  let app, page, daemon, error, target, stage = 0, requests = 0
  let readingArchive = false
  const gate = Promise.withResolvers(), started = Promise.withResolvers(), order = []
  const invoke = (action,fields) => tools(call('chat_'+stage++, 'forge_chat',{action,waitSeconds:0,...fields}))
  const errors = [], server = http.createServer(async(req,res)=>{
    if (req.method !== 'POST') {res.writeHead(404); res.end(); return}
    try {
      let body = ''
      req.setEncoding('utf8')
      for await (const chunk of req) body += chunk
      const b = JSON.parse(body)
      if (!b.tools?.length) return respond(res,b,text('隔离会话'))
      assert(++requests <= 16)
      const msg = b.messages.at(-1), last = JSON.stringify(msg)
      if (msg.role === 'tool') {
        const value = JSON.parse(msg.content)
        assert(!value.error,value.error)
        if (readingArchive) {
          assert.equal(value.source,'agy')
          assert.equal(value.sessionId,'agy:'+archiveId)
          assert.deepEqual(value.messages,archived)
          assert.equal(value.link,undefined)
          assert.equal(value.ticket,undefined)
          assert.deepEqual((await daemon.call('workers')).map(w=>w.sid),[id])
          return respond(res,b,text('ARCHIVE_DONE'))
        }
        if (stage === 1) {
          target = value.sessionId
          await started.promise
          return respond(res,b,invoke('steer',{sessionId:target,message:'TARGET_STEER',readHistory:false,listen:false}))
        }
        assert.equal(value.sessionId,target)
        if (stage === 2) return respond(res,b,invoke('send',{sessionId:target,message:'TARGET_QUEUE',readHistory:false}))
        if (stage === 3) {
          gate.resolve()
          return respond(res,b,invoke('wait',{ticket:value.ticket,waitSeconds:15}))
        }
        if (stage === 5) {
          assert.equal(value.messages.at(-1).text,'TARGET_REPLY')
          assert.equal(value.ticket,undefined)
          assert.deepEqual(await page.evaluate(()=>window.forge.call('workers').then(rows=>rows.map(w=>w.sid))),[id])
          return respond(res,b,invoke('send',{sessionId:target,message:'TARGET_REOPEN',waitSeconds:15}))
        }
        assert.equal(value.status,'completed')
        assert.equal(value.reply,stage===4?'TARGET_REPLY':'REOPENED_REPLY')
        return respond(res,b,text(stage===4?'SOURCE_DONE':'REOPENED_DONE'))
      }
      if (last.includes('SOURCE_CREATE')) {
        assert(b.tools.some(t=>t.function.name === 'forge_chat'),'missing chat tool in command mode')
        return respond(res,b,invoke('create',{title:'联系测试',message:'TARGET_MESSAGE',listen:false}))
      }
      if (last.includes('SOURCE_REOPEN')) return respond(res,b,invoke('history',{sessionId:target}))
      if (last.includes(archivePrompt)) {
        assert.equal(msg.role,'user')
        readingArchive = true
        return respond(res,b,tools(call('archive_history','forge_chat',{action:'history',sessionId:archiveId})))
      }
      assert(last.includes(`session://${id}`),last.slice(-250))
      const marker = last.match(/TARGET_(MESSAGE|STEER|QUEUE|REOPEN)/)?.[1]
      order.push(marker)
      if (marker==='MESSAGE') {started.resolve();await gate.promise}
      return respond(res,b,text({MESSAGE:'FIRST',STEER:'SECOND',QUEUE:'TARGET_REPLY',REOPEN:'REOPENED_REPLY'}[marker]))
    } catch(e) {error ??= e;res.writeHead(400);res.end()}
  })
  try {
    for (const key of Object.keys(process.env)) {
      if (!/^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA)$/i.test(key)) delete process.env[key]
    }
    Object.assign(process.env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,
      TEMP:base,TMP:base,XDG_CONFIG_HOME:base,XDG_CACHE_HOME:base})
    server.listen(0,'127.0.0.1');await once(server,'listening')
    privateProfile(base,cwd,dataDir,server.address().port)
    if (process.argv.includes('--installed')) fs.writeFileSync(path.join(dataDir,'scopes.json'),JSON.stringify({global:{approvalMode:'yolo'},projects:{},sessions:{},templates:[]}))
    // privateProfile clears inherited archive settings. Both children must see the fixture.
    process.env.FORGE_AGY_ARCHIVE = path.join(base,'archive')
    seedArchive(process.env.FORGE_AGY_ARCHIVE,archiveId,archived)
    const modelsFile = path.join(base,'home','.omp','agent','models.yml')
    const models = JSON.parse(fs.readFileSync(modelsFile,'utf8'))
    models.providers['demo-local'].compat = {thinkingFormat:'openai',supportsReasoningEffort:true}
    fs.writeFileSync(modelsFile,JSON.stringify(models))
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    daemon = await openDaemon(dataDir,event=>{
      if (event.type==='worker' && !event.closed) workerIds.add(event.sid)
    })
    await daemon.call('titleSettings',{enabled:false,model:'demo-local/demo-root'})
    app = await launchDesktop({entry:__filename})
    page = await app.firstWindow();page.setDefaultTimeout(15000);page.on('pageerror',e=>errors.push(e.message))
    const info = await page.evaluate(()=>window.forge.call('info'))
    assert.equal(info.dataDir,dataDir)
    assert.equal(info.standalone,true)
    assert.equal(info.privateAgent,path.join(base,'home','.omp','agent'))
    await page.evaluate(async({id,cwd})=>{
      await window.forge.call('connect',{id,cwd})
      localStorage.setItem('forge.last',JSON.stringify(id))
    },{id,cwd})
    await page.reload()
    const chat = page.locator('.primary-view'), input = chat.locator('.oc-compose textarea:not([readonly])')
    async function checkArchive(){
      assert.deepEqual((await daemon.call('workers')).map(w=>w.sid),[id])
      workerIds.clear()
      await input.fill(archivePrompt);await input.press('Enter')
      await chat.getByText('ARCHIVE_DONE',{exact:true}).first().waitFor({timeout:25000})
      const work = chat.locator('.ot-total').last(), toggle = work.locator('.ot-process')
      if (await toggle.getAttribute('aria-expanded')==='false') await toggle.click()
      const card = work.locator('.oc-tool-line').filter({hasText:'agy:'+archiveId})
      await card.waitFor()
      assert.match(await card.innerText(),/Antigravity 只读/)
      assert.equal(await card.getByRole('link',{name:'查看对话'}).count(),0)
      assert.equal(await card.locator('[data-forge-ref^="session://"]').count(),0)
      assert.deepEqual((await daemon.call('workers')).map(w=>w.sid),[id])
      assert.deepEqual([...workerIds],[id])
      assert.deepEqual(errors,[])
      assert.ifError(error)
      console.log('AGY history by bare UUID returned archived messages without a session link or target worker')
    }
    if (process.argv.includes('--archive-only')) return await checkArchive()
    const prompt='SOURCE_CREATE 新开对话并联系它'
    await input.fill(prompt);await input.press('Enter')
    await chat.getByText('SOURCE_DONE',{exact:true}).first().waitFor({timeout:30000})
    async function checkFooter(role,content){
      const row=chat.locator('.oc-message.oc-'+role).filter({hasText:content}).first()
      const fork=row.locator('button[title="从此处创建分支"]')
      const expected=content.replace(/\s/g,'').length
      const count=row.locator('.oc-message-actions').getByText(new RegExp(`^${expected}\\s*字$`))
      await count.waitFor();await fork.waitFor()
      await row.locator(role==='user'?'.ot-undo':'.ot-undo-answer').waitFor()
      const visible=await row.evaluate(el=>{
        if(el.closest('.ot-unit').matches(':hover,:focus-within')) throw Error('检查消息操作时鼠标和焦点应在消息外')
        return [...el.querySelectorAll('.oc-message-actions button')]
          .filter(button=>button.querySelector('svg')?.checkVisibility({opacityProperty:true,visibilityProperty:true}))
          .map(button=>({title:button.title, ...button.getBoundingClientRect().toJSON()}))
      })
      assert.deepEqual(visible.map(button=>button.title),['复制','从此处创建分支','收藏消息',role==='user'?'回到这条消息之前':'回到这条回复之后'],content)
      for(let i=1;i<visible.length;i++){
        const gap=visible[i].left-visible[i-1].right
        assert(gap>=0 && gap<=4 && visible[i].top===visible[0].top,`${role} actions separated by ${gap}px`)
      }
      const a=visible.at(-1),b=await count.boundingBox()
      assert(Math.abs(a.y+a.height/2-b.y-b.height/2)<3,`${role} count must follow actions on the same line`)
      assert(await count.evaluate(el=>el.checkVisibility({opacityProperty:true,visibilityProperty:true})))
      const time=row.locator('.oc-message-actions time')
      assert(await time.evaluate(el=>el.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
        el.innerText.endsWith(' · '+new Date(el.dateTime).toTimeString().slice(0,8))))
      const clock=await time.boundingBox()
      assert(clock.x>=a.right+6 && clock.x+clock.width<=b.x && Math.abs(clock.y-b.y)<3,`${role} relative and exact time before count`)
    }
    await checkFooter('user',prompt)
    await checkFooter('assistant','SOURCE_DONE')
    await input.fill('未发送的草稿')
    const link = chat.locator('.oc-tool-line').getByRole('link',{name:'查看对话'}).first()
    for (let i=0;i<3 && !await link.count();i++) await chat.locator('.ot-process[aria-expanded="false"]').first().click()
    assert.match(await link.getAttribute('data-forge-ref'),/^session:\/\/[0-9a-f-]{36}$/)
    await link.click()
    await chat.getByText('TARGET_REPLY',{exact:true}).first().waitFor()
    await chat.locator(`.oc-system [data-forge-ref="session://${id}"]`).first().click()
    await chat.getByText('SOURCE_DONE',{exact:true}).first().waitFor()
    assert.equal(await input.inputValue(),'未发送的草稿')
    assert.deepEqual(order,['MESSAGE','STEER','QUEUE'])
    await page.evaluate(async target=>window.forge.call('release',{id:target}),target)
    await input.fill('SOURCE_REOPEN 先读历史再继续联系刚才的对话');await input.press('Enter')
    await chat.getByText('REOPENED_DONE',{exact:true}).first().waitFor({timeout:25000})
    assert.deepEqual(order,['MESSAGE','STEER','QUEUE','REOPEN']);assert.deepEqual(errors,[])
    await page.mouse.move(0,0)
    await checkFooter('assistant','SOURCE_DONE')
    await checkFooter('user',prompt)
    await checkFooter('assistant','REOPENED_DONE')
    const previous=chat.locator('.oc-assistant').filter({hasText:'SOURCE_DONE'}).first().locator('.oc-message-actions')
    const before=await previous.boundingBox()
    await previous.hover()
    assert(await previous.locator('button').evaluateAll(buttons=>buttons.every(button=>button.checkVisibility({opacityProperty:true,visibilityProperty:true}))))
    assert.deepEqual(await previous.boundingBox(),before)
    await page.mouse.move(0,0)
    if (screenshot) await chat.locator('.ot-scroll').screenshot({path:screenshot,animations:'disabled'})

    await page.evaluate(target=>window.forge.call('release',{id:target}),target)
    await checkArchive()
    assert.deepEqual(order,['MESSAGE','STEER','QUEUE','REOPEN'])
    console.log('Message actions, times and counts visible without hover, including previous turns')
    console.log('Chat UI OK: create, busy steer + queue, wait, links, draft, read history with no target worker, offline resume by ID')
  } catch(e) {throw error || (errors.length ? Error(errors[0]) : e)}
  finally {
    gate.resolve();started.resolve()
    try {
      try {await app?.close()} finally {await daemon?.close()}
    } finally {
      process.chdir(original);server.close();server.closeAllConnections()
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:150})
    }
  }
}
if (process.versions.electron) require('./smoke-host.cjs').start(process.env.FORGE_UPDATE_SMOKE_ROOT?{release:true,releaseRoot:process.env.FORGE_UPDATE_SMOKE_ROOT}:{standalone:true})
else test().catch(e=>{console.error(e.stack.slice(0,1100));process.exitCode=1})
