// node backend/agent-stream-smoke.cjs [--queue] — disposable Electron, daemon and native OMP task.
'use strict'
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path')
const {randomUUID}=require('node:crypto'),{once}=require('node:events')
const {setTimeout:delay}=require('node:timers/promises')
const exe=path.resolve(__dirname,'../.forge-runtime-standalone/runtime/omp/fomp.exe')
const follow='PROBE_FOLLOW',promoted='PROBE_PROMOTED',direct='PROBE_DIRECT'
const steering=[promoted,direct],delivery=[...steering,follow]
const markerPattern=new RegExp(delivery.join('|'),'g')
const markers=value=>value.match(markerPattern)||[]
const prompt='Delegate the offline stream test.'
const content=m=>typeof m.content==='string'?m.content:(m.content||[]).filter(p=>p.type==='text').map(p=>p.text).join('\n')
const users=messages=>messages.filter(m=>m.role==='user'&&m.attribution!=='agent').map(content)

// This entry point runs in the test desktop only. Observe real broker responses
// and incoming frames before the desktop filters them for individual windows.
function desktop(){
  const base=process.env.USERPROFILE
  assert(path.basename(base).startsWith('forge-agent-stream-')&&process.env.FORGE_DATA===path.join(base,'data'))
  assert.equal(process.env.FORGE_OMP,exe)
  for(const key of ['APPDATA','LOCALAPPDATA','TEMP','TMP'])assert.equal(path.dirname(process.env[key]),base)
  const connect=require('./client.cjs')
  const trace={levels:[],events:0,lifecycle:[],delivery:[]}
  require.cache[require.resolve('./client.cjs')].exports=send=>{
    const delayed=[]
    const client=connect(event=>{
      const f=event.frame
      if(f?.type==='subagent_event')trace.events++
      const step=f?.payload?.event
      if(step?.message?.role==='user')trace.delivery.push([step.type,step.messageId,step.message.timestamp,markers(content(step.message))])
      // Force the history page to win the race for this one user message.
      if(step?.message?.role==='user'&&content(step.message)===follow){delayed.push(event);return}
      if(f?.type==='subagent_lifecycle')trace.lifecycle.push(f.payload.status)
      send(event)
    })
    return async(method,p)=>{
      if(method==='rpc'&&p.cmd.type==='fixture_subagent_trace')return trace
      if(method==='rpc'&&p.cmd.type==='fixture_release_user'){
        const frames=delayed.splice(0)
        for(const frame of frames)send(frame)
        return frames.length
      }
      if(method==='rpc'&&p.cmd.type==='get_subagent_messages'){
        const page=await client(method,p)
        trace.delivery.push(['history',p.cmd.fromByte,page.nextByte,page.messages.filter(m=>m.role==='user').map(m=>[m.timestamp,markers(content(m))])])
        return page
      }
      if(method!=='rpc'||p.cmd.type!=='set_subagent_subscription')return client(method,p)
      const entry={id:p.id,level:p.cmd.level}
      trace.levels.push(entry)
      const result=await client(method,p)
      entry.confirmed=result.level
      return result
    }
  }
  require('./smoke-desktop.cjs')
}

async function queueInput(agent,until){
  const editor=agent.locator('.agent-controls textarea')
  const rows=agent.locator('.oc-queue > div')
  // A fast acknowledgement can hide an editor lock before the next Playwright call.
  const lock=await editor.evaluateHandle(node=>{
    const state={locked:false}
    const observer=new MutationObserver(()=>{state.locked=true})
    observer.observe(node,{attributes:true,attributeFilter:['disabled','readonly']})
    return {state,observer}
  })
  async function pending(steers,queued){
    const expected=[...steers.map(m=>['引导',m]),...queued.map(m=>['排队',m])]
    await until(`visible queue ${JSON.stringify(expected)}`,async()=>{
      const alert=agent.locator('.agent-error').first()
      if(await alert.isVisible())assert.fail(await alert.innerText())
      const actual=await rows.evaluateAll(nodes=>nodes.map(row=>[
        row.querySelector('small')?.innerText,row.querySelector('span')?.innerText
      ]))
      return JSON.stringify(actual)===JSON.stringify(expected)&&await editor.inputValue()===''&&
        !await agent.locator('.agent-controls .busy-dots').count()
    })
    for(let i=0;i<expected.length;i++)assert(await rows.nth(i).isVisible(),`hidden queue row ${expected[i]}`)
    assert(await editor.isEditable(),'pending messages disabled the subagent editor')
  }
  await editor.fill(follow);await editor.press('Enter')
  await pending([],[follow])
  await editor.fill(follow);await editor.press('Enter')
  await pending([],[follow,follow])
  assert(await rows.last().getByTitle('移出队列').isDisabled())
  await rows.first().getByTitle('移出队列').click()
  await pending([],[follow])
  await rows.first().getByTitle('从队列撤回并编辑').click()
  await until('restored queue draft',async()=>await editor.inputValue()===follow&&await rows.count()===0)
  await editor.press('Enter');await pending([],[follow])
  await editor.fill(promoted);await editor.press('Shift+Enter')
  assert.equal(await editor.inputValue(),promoted+'\n')
  assert.equal(await rows.count(),1,'Shift+Enter submitted the draft')
  await editor.press('Backspace');await editor.press('Enter')
  await pending([],[follow,promoted])
  await editor.press('Alt+Enter')
  await pending([promoted],[follow])
  await editor.fill(direct);await editor.press('Alt+Enter')
  await pending(steering,[follow])
  assert.equal(await lock.evaluate(({state,observer})=>{observer.disconnect();return state.locked}),false,'editor locked during submission')
  await lock.dispose()
  return pending
}

async function visibleUsers(agent,expected){
  const bubbles=agent.locator('.oc-user')
  for(const marker of expected)await bubbles.filter({hasText:marker}).waitFor({state:'visible'})
  assert.deepEqual(markers((await bubbles.allInnerTexts()).join('\n')),expected,'subagent user bubbles')
}

async function test(){
  process.env.FORGE_OMP=exe // fuse-smoke captures the executable at import time.
  const launchDesktop=require('./smoke-launch.cjs'),{profile,respond,text,tools,call}=require('./fuse-smoke.cjs')
  const queue=process.argv.includes('--queue')
  assert(fs.statSync(exe).isFile(),`missing standalone FOMP: ${exe}`)
  const original=process.cwd(),base=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'forge-agent-stream-'))
  const cwd=path.join(base,'project'),dataDir=path.join(base,'data'),id=randomUUID()
  let app,page,safe=false,closing=false,dispatched=false,child=false,finish,error,requests=0
  let reads=0,steered=false,delivered=false
  const readToken=`READ_OK_${randomUUID()}`
  function readCall(){
    const file=`probe-${++reads}.txt`
    fs.writeFileSync(path.join(cwd,file),`${readToken}_${reads}`)
    return call(`call_read_${reads}`,'read',{i:'读取测试文件',path:file})
  }
  // Hold a real streaming response open while Playwright operates the child page.
  function hold(res,b,value){
    assert.equal(b.stream,true)
    assert(!finish,'overlapping child streams')
    const header={id:`chatcmpl-${randomUUID()}`,model:b.model,object:'chat.completion.chunk',created:Math.floor(Date.now()/1000)}
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    const chunk=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({...header,choices:[{index:0,delta,finish_reason}]})+'\n\n')
    chunk(text(value))
    finish=delta=>{
      finish=null
      if(delta)chunk(delta)
      chunk({},delta?.tool_calls?'tool_calls':'stop')
      res.end('data: [DONE]\n\n')
    }
  }
  function queueTurn(res,b){
    assert(!finish&&!delivered,'unexpected extra child request')
    // Each request replays the entire conversation. Check its ordered user prefix
    // independently so replay is not counted as a second delivery.
    const received=markers(users(b.messages).join('\n'))
    if(steered){
      assert.deepEqual(received,delivery,'expected exactly one follow-up after steering')
      delivered=true
      return hold(res,b,'FINAL_PROBE')
    }
    const result=b.messages.find(m=>m.role==='tool'&&m.tool_call_id===`call_read_${reads}`)
    assert(result&&content(result).includes(`${readToken}_${reads}`),`missing native read result ${reads}`)
    if(reads===1&&received.length===1){
      // In one-at-a-time mode a second tool boundary admits the direct steer.
      assert.deepEqual(received,[promoted],'the promoted message must arrive first')
      return respond(res,b,tools(readCall()))
    }
    assert.deepEqual(received,steering,'only steering belongs in the tool loop')
    steered=true
    hold(res,b,'STEERING_RECEIVED')
  }
  const server=require('node:http').createServer(async(req,res)=>{
    if(req.method!=='POST'){res.writeHead(404);res.end();return}
    try{
      let body='';for await(const part of req)body+=part
      const b=JSON.parse(body)
      if(closing)return respond(res,b,text('Stopped'))
      if(!b.tools?.length)return respond(res,b,text('Offline title'))
      assert(++requests<=8,'unexpected request loop')
      if(queue&&b.model!=='demo-worker')assert.deepEqual(markers(JSON.stringify(b.messages)),[],'child input reached parent model')
      if(!dispatched){
        assert(b.tools.some(t=>t.function.name==='task'))
        dispatched=true
        return respond(res,b,tools(call('call_child','task',{context:'Offline test. Do not edit files.',
          tasks:[{name:'Probe',effort:'hi',task:'STREAM_PROBE_CHILD',solutionSpace:'One short answer.'}]})))
      }
      if(!child&&b.messages.some(m=>m.role==='user'&&JSON.stringify(m.content).includes('STREAM_PROBE_CHILD'))){
        assert.equal(b.model,'demo-worker');assert.equal(b.reasoning_effort,'high')
        child=true
        if(queue)assert(b.tools.some(t=>t.function.name==='read'),'Probe needs the native read tool')
        return hold(res,b,'LIVE_PROBE')
      }
      if(queue&&b.model==='demo-worker')return queueTurn(res,b)
      respond(res,b,text('Parent response'))
    }catch(e){error??=e;if(!res.headersSent)res.writeHead(400);res.end()}
  })
  const invoke=(win,method,p)=>win.evaluate(([method,p])=>window.forge.call(method,p),[method,p])
  const rpc=(type,params)=>invoke(page,'rpc',{id,cmd:{type,...params}})
  const view=(win,token,active=true)=>invoke(win,'agentView',{id,token,active})
  const trace=()=>rpc('fixture_subagent_trace')
  async function until(label,ready){
    const deadline=Date.now()+15000
    do{
      if(error)throw error
      if(await ready())return
      await delay(40)
    }while(Date.now()<deadline)
    assert.fail(`${label} timed out: ${JSON.stringify({requests,child,reads,steered,delivered,trace:await trace()})}`)
  }
  async function levels(...expected){
    await until('OMP subscription acknowledgement',async()=>{
      const entries=(await trace()).levels
      return entries.length>=expected.length&&entries.every(e=>e.confirmed)
    })
    assert.deepEqual((await trace()).levels,expected.map(level=>({id,level,confirmed:level})))
  }
  const completed=async()=>{
    const t=await trace()
    return t.lifecycle.length>=2&&(await invoke(page,'workers')).some(w=>w.id===id&&!w.busy)
  }
  async function checkQueue(agentId){
    const agent=page.locator('.primary-view .agent-conversation')
    assert.equal(await agent.getAttribute('data-child-conversation-id'),agentId)
    const pending=await queueInput(agent,until)
    const state=await rpc('forge_subagent_queue',{subagentId:agentId,action:'state'})
    assert.deepEqual(state.steering,steering)
    assert.deepEqual(state.followUp,[follow])
    assert.deepEqual(markers((await agent.locator('.oc-user').allInnerTexts()).join('\n')),[],'drafts rendered before delivery')

    // Continue LIVE_PROBE with a tool call in the same assistant message. A stop
    // here would also allow the follow-up queue to drain and weaken the test.
    finish({tool_calls:[{index:0,...readCall()}]})
    await until('steering after native read',()=>steered)
    await pending([],[follow])
    await visibleUsers(agent,steering)
    finish()
    await until('follow-up after steering stop',()=>delivered)
    await pending([],[])
    await page.getByRole('button',{name:'刷新子代理'}).click()
    await visibleUsers(agent,delivery)
    assert((await rpc('fixture_release_user'))>=2,'expected live start/end after history')
    finish()
    await until('parent completion',completed)
    await agent.locator('.agent-controls').waitFor({state:'detached'})
    assert.equal(await agent.locator('.oc-queue > div').count(),0)
    await visibleUsers(agent,delivery)
    const history=await rpc('get_subagent_messages',{subagentId:agentId,fromByte:0})
    assert.deepEqual(users(history.messages).filter(value=>markers(value).length),delivery,'subagent user history')
    assert(history.messages.some(m=>m.role==='assistant'&&content(m).includes('FINAL_PROBE')))
    const parent=await rpc('get_messages')
    assert(users(parent.messages).some(value=>value.includes(prompt)),'missing parent prompt')
    assert.deepEqual(markers(JSON.stringify(parent.messages)),[],'child input leaked into the parent conversation')
    assert.ifError(error)
    console.log(`Subagent keyboard queue, promotion, steering before follow-up, visible user history and parent isolation OK (${reads} native reads)`)
  }
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');profile(base,cwd,dataDir,server.address().port)
    const temp=path.join(base,'temp')
    Object.assign(process.env,{FORGE_OMP:exe,APPDATA:path.join(base,'roaming'),LOCALAPPDATA:path.join(base,'local'),
      TEMP:temp,TMP:temp,TMPDIR:temp,OMP_DAEMON_DIR:path.join(base,'daemon'),OMP_DAEMON_IDLE_GRACE_MS:'1000'})
    for(const dir of [process.env.APPDATA,process.env.LOCALAPPDATA,temp])fs.mkdirSync(dir,{recursive:true})
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    const modelFile=path.join(base,'.omp','agent','models.yml'),models=JSON.parse(fs.readFileSync(modelFile))
    for(const model of models.providers['demo-local'].models){
      model.reasoning=true
      model.thinking={mode:'effort',efforts:['low','medium','high']}
    }
    fs.writeFileSync(modelFile,JSON.stringify(models))
    const cfg=path.join(base,'.omp','agent','config.yml'),config=JSON.parse(fs.readFileSync(cfg))
    config.task.enableEffort=true
    fs.writeFileSync(cfg,JSON.stringify(config))
    app=await launchDesktop({entry:__filename})
    page=await app.firstWindow()
    assert.equal((await invoke(page,'info')).dataDir,dataDir);safe=true
    await invoke(page,'scopeUpdate',{scope:'global',patch:{subagentModel:'demo-local/demo-worker'}})
    assert.equal((await invoke(page,'connect',{id,cwd})).sid,id)
    const opened=app.waitForEvent('window',{timeout:10000})
    await invoke(page,'pop',{id,session:{id,sid:id,cwd,source:'omp'},tab:{kind:'agent',key:'agent'}})
    const pop=await opened
    await pop.waitForLoadState('domcontentloaded')
    assert.equal((await invoke(pop,'info')).dataDir,dataDir)
    await levels()
    await view(page,'main');await view(pop,'pop')
    await page.evaluate(id=>{localStorage.setItem('forge.last',JSON.stringify(id));localStorage.setItem('forge.runningExpanded.'+id,'true')},id)
    await page.reload();await levels('events')
    page.setDefaultTimeout(10000)
    await page.locator('.primary-view .oc-compose textarea').waitFor()
    const live=await pop.evaluateHandle(id=>{
      const state={}
      window.forge.on(({id:parent,frame:f})=>{
        if(parent!==id||!f)return
        if(f.type==='subagent_lifecycle'&&f.status==='running')state.started=f.subagentId
        if(f.type==='subagent_event'&&f.event?.type==='message_update'&&JSON.stringify(f.event.message).includes('LIVE_PROBE'))state.live=f.subagentId
      })
      return state
    },id)
    await rpc('prompt',{message:prompt})
    await until('visible child stream',async()=>{const s=await live.jsonValue();return s.live&&s.live===s.started})
    const agentId=(await live.jsonValue()).live
    assert((await rpc('get_subagents')).subagents.some(a=>a.id===agentId))
    const card=page.locator('.ps-main').filter({hasText:agentId})
    await card.locator('.agent-model').filter({hasText:'demo-worker'}).waitFor()
    assert.equal(await card.locator('.agent-effort').innerText(),'高 · high')
    assert(await card.evaluate(el=>el.scrollWidth<=el.clientWidth && el.offsetHeight<40))
    const narrow = async on => page.locator('.primary-view').evaluate((el,on)=>el.style.flex=on?'0 0 360px':'',on)
    await narrow(true)
    assert(await card.evaluate(el=>el.scrollWidth<=el.clientWidth && el.offsetHeight<40))
    assert.match(await card.getAttribute('title'),/demo-local\/demo-worker/)
    await narrow(false)
    const parentDraft=page.locator('.primary-view .oc-chat .oc-compose textarea').first()
    if(queue)await parentDraft.fill('保留父会话草稿')
    await card.click()
    const title=page.locator('.titlebar .agent-path')
    await title.getByText(agentId,{exact:true}).waitFor()
    assert.equal(await page.locator('.agent-header').count(),0)
    const footer=page.locator('.agent-controls')
    await footer.locator('.agent-model').filter({hasText:'demo-worker'}).waitFor()
    assert.equal(await footer.locator('.agent-effort').innerText(),'高 · high')
    assert.equal(await page.getByRole('button',{name:'刷新子代理'}).count(),1)
    if(queue){
      try { await checkQueue(agentId) } catch(e) { console.log(JSON.stringify((await trace()).delivery)); throw e }
      await title.getByRole('button',{name:'返回主会话'}).click()
      await title.waitFor({state:'detached'})
      await page.locator('.primary-view .oc-assistant').getByText('Parent response',{exact:true}).first().waitFor()
      assert.equal(await parentDraft.inputValue(),'保留父会话草稿')
      await pop.close();await levels('events','progress')
      return
    }
    await narrow(true)
    for(const bar of [page.locator('.titlebar'),footer])assert(await bar.evaluate(el=>el.scrollWidth<=el.clientWidth))
    await title.getByRole('button',{name:'返回主会话'}).click()
    await narrow(false)
    await card.waitFor();await title.waitFor({state:'detached'})
    console.log('Agent breadcrumb, live model and reasoning, single-row list and return OK')
    await pop.close();await levels('events','progress')
    const before=(await trace()).events
    assert(before>0)
    finish({content:' FINAL_PROBE'})
    await until('lightweight completion',completed)
    assert.equal((await trace()).events,before,'broker still streamed after the last window closed')
    const history=await rpc('get_subagent_messages',{subagentId:agentId,fromByte:0})
    assert.match(JSON.stringify(history.messages),/FINAL_PROBE/)
    await view(page,'first');await view(page,'second');await view(page,'first',false)
    await levels('events','progress','events')
    await page.reload();await levels('events','progress','events','progress')
    assert.ifError(error)
    console.log('Native task stream, retained viewer, last close, history and last reload OK')
  }finally{
    closing=true
    try{
      finish?.()
      if(safe&&!page.isClosed()){
        for(const w of await invoke(page,'workers').catch(()=>[]))if(w.busy)await invoke(page,'workerControl',{id:w.id,sid:w.sid,pid:w.pid,action:'close',interrupt:true}).catch(()=>{})
        await invoke(page,'shutdown').catch(()=>{})
      }
    }finally{
      if(app)await app.close().catch(()=>{})
      server.close();server.closeAllConnections();process.chdir(original)
      try{
        // A failed renderer cannot ask its detached broker to quit. Only contact
        // the broker in this run's disposable profile, never a system instance.
        if(fs.existsSync(path.join(dataDir,'broker.json'))){
          assert.equal(require('./locations.cjs').dataDir,dataDir)
          const bridge=require('./client.cjs')(()=>{})
          for(const w of await bridge('workers'))if(w.busy)await bridge('release',{id:w.id,expected:w,interrupt:true})
          await bridge('shutdown')
        }
      }finally{
        await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:150})
      }
    }
  }
}
if(process.versions.electron)desktop()
else test().catch(error=>{console.error(error);process.exitCode=1})
