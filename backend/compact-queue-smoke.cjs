'use strict'
// Hidden desktop, disposable HOME/data/OMP session and loopback model.
// node backend/compact-queue-smoke.cjs (after npm run build). Never touch an
// existing broker, profile or service. Pass --auto for threshold compaction.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http')
const {once}=require('node:events'),{randomUUID}=require('node:crypto'),assert=require('node:assert/strict')
const {setTimeout:delay}=require('node:timers/promises')
const launchDesktop=require('./smoke-launch.cjs'),{profile,respond,text}=require('./fuse-smoke.cjs')

const MARKERS=['Q_FOLLOW_ONE','Q_STEER_TWO','Q_FOLLOW_THREE']
const auto=process.argv.includes('--auto')

function bounded(promise,ms,label){
  let timer
  return Promise.race([
    promise,
    new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(`Timed out: ${label}`)),ms)})
  ]).finally(()=>clearTimeout(timer))
}
function contentText(content){
  if(typeof content==='string')return content
  if(Array.isArray(content))return content.filter(part=>part?.type==='text').map(part=>part.text||'').join('')
  return ''
}
function assertOnceInOrder(text,markers,label){
  const positions=markers.map(marker=>{
    assert.equal(text.split(marker).length-1,1,`${label}: expected exactly one ${marker}`)
    return text.indexOf(marker)
  })
  for(let i=1;i<positions.length;i++)assert(positions[i]>positions[i-1],`${label}: ${markers[i]} is out of order`)
}

async function test(){
  const original=process.cwd()
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-compact-queue-'))
  const dataDir=path.join(base,'data'),cwd=path.join(base,'project'),id=randomUUID()
  let app,page,safe=false,compactionArmed=false,summarySeen=false,promptRequests=0,failure
  const errors=[]
  const paused=Promise.withResolvers(),release=Promise.withResolvers()

  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST'){res.writeHead(404);res.end();return}
    try{
      let body='';for await(const chunk of req)body+=chunk
      const b=JSON.parse(body)
      const hasTools=!!b.tools?.length
      if(!compactionArmed){
        // Session titles already exist in the fixture, so this is only a guard.
        if(!hasTools)return respond(res,b,text('压缩队列测试'))
        promptRequests++
        return respond(res,b,text('REPLY_'+promptRequests))
      }
      if(!summarySeen){
        assert.equal(b.max_tokens??b.max_completion_tokens,24576,'expected a summary request')
        assert.equal(b.model,'demo-worker')
        assert.equal(b.reasoning_effort,'low')
        assert(JSON.stringify(b.messages).includes('本节只输出新增'))
        summarySeen=true
        paused.resolve()
        await release.promise
        return respond(res,b,text('## P0 长期硬约束与未完成目标\n无\n\n## 当前进展与决策\n已压缩历史。\n\n## 续接所需信息\n无\n\n## 下一步\n处理排队消息。'))
      }
      // The first request after arming is the compaction summary, whether or
      // not OMP includes tool definitions in that request.
      if(!hasTools)return respond(res,b,text('压缩队列测试'))
      assert.equal(b.model,'demo-root')
      assert.notEqual(b.reasoning_effort,'low','summary effort leaked into queued messages')
      promptRequests++
      respond(res,b,text('REPLY_'+promptRequests))
    }catch(error){failure=error;if(!res.headersSent)res.writeHead(500);res.end()}
  })

  const call=(method,params)=>page.evaluate(([m,p])=>window.forge.call(m,p),[method,params])
  const rpc=(type,fields={})=>call('rpc',{id,cmd:{type,...fields}})
  const getState=()=>bounded(rpc('get_state'),5000,'get_state blocked by compact')
  const chip=(type,text)=>page.locator('.oc-queue > div').filter({has:page.getByText(text,{exact:true})}).filter({has:page.getByText(type,{exact:true})})
  const queuedOrder=()=>page.locator('.oc-queue > div > span').allInnerTexts()

  async function untilState(check,label,timeout=15000){
    const deadline=Date.now()+timeout
    let state
    while(Date.now()<deadline){
      state=await getState()
      if(check(state))return state
      await delay(120)
    }
    throw Error(`${label} timed out: ${JSON.stringify({isCompacting:state?.isCompacting,isStreaming:state?.isStreaming,isSettled:state?.isSettled,queue:state?.queuedMessages})}`)
  }
  async function waitQueue(steering,followUp){
    await page.waitForFunction(({steering,followUp})=>{
      const rows=[...document.querySelectorAll('.oc-queue > div')]
      const pair=row=>[row.querySelector('small')?.textContent,row.querySelector('span')?.textContent]
      const steeringRows=rows.filter(row=>pair(row)[0]==='引导').map(row=>pair(row)[1])
      const followRows=rows.filter(row=>pair(row)[0]==='排队').map(row=>pair(row)[1])
      return JSON.stringify(steeringRows)===JSON.stringify(steering)&&JSON.stringify(followRows)===JSON.stringify(followUp)
    },{steering,followUp},{polling:100})
  }
  async function open(){
    safe=false
    app=await launchDesktop()
    page=await app.firstWindow()
    page.setDefaultTimeout(17000)
    page.on('pageerror',error=>errors.push(error.message))
    assert.equal((await call('info')).dataDir,dataDir)
    safe=true
    await page.evaluate(id=>localStorage.setItem('forge.last',JSON.stringify(id)),id)
    await page.reload()
    await page.locator('.oc-compose textarea:not([readonly])').waitFor()
    assert.deepEqual(await call('workers'),[])
    await call('connect',{id,sid:id,cwd})
    await page.locator('.primary-view [title="释放当前会话给 CLI"]').waitFor()
  }

  try{
    server.listen(0,'127.0.0.1')
    await bounded(once(server,'listening'),5000,'loopback model listen')
    const agent=path.join(base,'.omp','agent')
    const ext=path.join(agent,'extensions')
    fs.mkdirSync(ext,{recursive:true})
    require('esbuild').buildSync({entryPoints:[path.join(__dirname,'forge-compaction.ts')],platform:'node',format:'esm',
      bundle:true,external:['@oh-my-pi/*'],outfile:path.join(ext,'forge-compaction.ts')})
    // esbuild starts a persistent service in the current directory. Finish
    // bundling before profile() switches to the disposable Windows project.
    profile(base,cwd,dataDir,server.address().port)
    const catalog=path.join(agent,'models.yml'),models=JSON.parse(fs.readFileSync(catalog,'utf8'))
    const provider=models.providers['demo-local']
    provider.compat={thinkingFormat:'openai',supportsReasoningEffort:true}
    Object.assign(provider.models.find(m=>m.id==='demo-worker'),{reasoning:true,thinking:{mode:'effort',efforts:['low','high']}})
    fs.writeFileSync(catalog,JSON.stringify(models))
    require('./scopes.cjs')({dataDir,broadcast(){}}).scopeUpdate({scope:'global',patch:{
      compactionModel:'demo-local/demo-worker',compactionThinkingLevel:'low'}})
    const configPath=path.join(agent,'config.yml'),config=JSON.parse(fs.readFileSync(configPath,'utf8'))
    Object.assign(config.compaction,{enabled:auto,thresholdTokens:auto?60000:100000,methodOrder:['soft'],summaryMaxTokens:24576,keepRecentTokens:1400,idleEnabled:false,asyncEnabled:false})
    fs.writeFileSync(configPath,JSON.stringify(config))
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))

    const bucket=path.join(agent,'sessions','-project'),stamp=new Date(Date.now()-60000).toISOString()
    fs.mkdirSync(bucket,{recursive:true})
    const entries=[{type:'session',version:3,id,cwd,timestamp:stamp,title:'压缩队列测试'}]
    let parentId=null
    function add(row){
      const entryId=entries.length.toString(16).padStart(8,'0')
      entries.push({id:entryId,parentId,timestamp:new Date(Date.now()-50000+entries.length*100).toISOString(),...row})
      parentId=entryId
    }
    for(let i=0;i<12;i++){
      const time=Date.now()-30000+i*100
      add({type:'message',message:{role:'user',content:`历史任务 ${i} 保持离线 `+'alpha beta gamma delta '.repeat(350),timestamp:time}})
      add({type:'message',message:{role:'assistant',content:[{type:'text',text:'历史回复 '+i}],provider:'demo-local',model:'demo-root',api:'openai-completions',timestamp:time+10,stopReason:'stop',usage:{input:95000,output:10,totalTokens:95010,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}})
    }
    const file=path.join(bucket,stamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl')
    fs.writeFileSync(file,entries.map(entry=>JSON.stringify(entry)).join('\n')+'\n')

    await open()
    compactionArmed=true
    if(auto)void rpc('prompt',{message:'AUTO_TRIGGER'}).catch(e=>{failure=e})
    else {
      await page.locator('.oc-compose .oc-usage').click()
      const compactButton=page.locator('.oc-stats button').filter({hasText:'压缩上下文'})
      await compactButton.click()
    }
    await bounded(paused.promise,20000,'compaction summary request did not arrive')
    await page.locator('.oc-compression[data-status="running"] .occ-stage').waitFor()
    await untilState(state=>state.isCompacting===true,'compaction did not become active')
    console.log('Compaction active, checking keyboard input')
    await assert.rejects(bounded(rpc('new_session'),3000,'branch switch stuck behind compaction'),/切换分支/)

    const editor=page.locator('.oc-compose textarea')
    await editor.fill(MARKERS[0]);await editor.press('Enter')
    await chip('排队',MARKERS[0]).waitFor()
    await page.waitForFunction(()=>document.querySelector('.oc-compose textarea')?.value==='')
    await editor.press('Alt+Enter')
    await chip('引导',MARKERS[0]).waitFor()
    await chip('排队',MARKERS[0]).waitFor({state:'hidden'})
    await editor.fill(MARKERS[1]);await editor.press('Alt+Enter')
    await chip('引导',MARKERS[1]).waitFor()
    await editor.fill(MARKERS[2]);await editor.press('Enter')
    await chip('排队',MARKERS[2]).waitFor()
    await waitQueue([MARKERS[0],MARKERS[1]],[MARKERS[2]])
    await page.locator('.oc-queue').waitFor({state:'visible'})
    assert.deepEqual(await queuedOrder(),MARKERS)
    const during=await getState()
    assert.equal(during.isCompacting,true,'compaction ended before queue assertions')
    assert.deepEqual(during.queuedMessages?.steering,[MARKERS[0],MARKERS[1]])
    assert.deepEqual(during.queuedMessages?.followUp,[MARKERS[2]])
    assert.equal(promptRequests,0,'queued prompts reached the model before compaction ended')

    console.log('Queue visible, reloading during compaction')
    await page.reload()
    await page.locator('.oc-compose textarea:not([readonly])').waitFor()
    await page.locator('.oc-compression[data-status="running"] .occ-stage').waitFor()
    for(const [type,marker] of [['引导',MARKERS[0]],['引导',MARKERS[1]],['排队',MARKERS[2]]])await chip(type,marker).waitFor()
    await waitQueue([MARKERS[0],MARKERS[1]],[MARKERS[2]])
    assert.deepEqual(await queuedOrder(),MARKERS)
    const reloaded=await untilState(state=>state.isCompacting===true&&JSON.stringify(state.queuedMessages?.steering)===JSON.stringify([MARKERS[0],MARKERS[1]])&&JSON.stringify(state.queuedMessages?.followUp)===JSON.stringify([MARKERS[2]]),'compaction queue did not survive reload')
    assert.equal(reloaded.isCompacting,true)
    assert.equal(promptRequests,0,'queued prompts were replayed during reload')

    if(process.argv.includes('--stop')){
      await page.locator('.oc-stop').click()
      await page.waitForFunction(markers=>markers.every(marker=>document.querySelector('.oc-compose textarea')?.value.includes(marker)),MARKERS)
      assertOnceInOrder(await editor.inputValue(),MARKERS,'restored draft')
      assert.equal(promptRequests,0)
      await waitQueue([],[])
      console.log('Stopped, all queued messages restored to editor')
      return
    }
    console.log('Queue restored, releasing summary')
    release.resolve()
    const deadline=Date.now()+25000
    let entriesNow
    while(true){
      if(Date.now()>deadline)throw Error('queued prompts were not admitted after compaction')
      const state=await getState()
      entriesNow=(await rpc('get_entries')).entries||[]
      const queue=state.queuedMessages||{}
      const users=entriesNow.filter(entry=>entry.type==='message'&&entry.message?.role==='user')
      const joined=users.map(entry=>contentText(entry.message.content)).join('\n')
      if(!state.isCompacting&&!state.isStreaming&&state.isSettled!==false&&
         !(queue.steering?.length||queue.followUp?.length)&&MARKERS.every(marker=>joined.includes(marker)))break
      await delay(150)
    }
    const settled=await getState()
    assert.equal(settled.isCompacting,false)
    assert.deepEqual(settled.queuedMessages?.steering??[],[])
    assert.deepEqual(settled.queuedMessages?.followUp??[],[])
    await page.waitForFunction(()=>document.querySelectorAll('.oc-queue > div').length===0)

    const lastCompaction=entriesNow.findLastIndex(entry=>entry.type==='compaction')
    assert(lastCompaction>=0,'no compaction entry')
    const users=entriesNow.filter(entry=>entry.type==='message'&&entry.message?.role==='user')
    // OMP may merge queued prompts into one user entry; each marker must still
    // appear once and strictly in the original send order.
    assertOnceInOrder(users.map(entry=>contentText(entry.message.content)).join('\n'),MARKERS,'journal user messages')
    for(const marker of MARKERS){
      const owner=entriesNow.findIndex(entry=>entry.type==='message'&&entry.message?.role==='user'&&contentText(entry.message.content).includes(marker))
      assert(owner>lastCompaction,`${marker} was not recorded after the compaction entry`)
    }

    await page.waitForFunction(markers=>{
      const rendered=[...document.querySelectorAll('.oc-user')].map(node=>node.innerText).join('\n')
      return markers.every(marker=>rendered.includes(marker))
    },MARKERS,{polling:100})
    const rendered=await page.locator('.oc-user').allInnerTexts()
    const renderedText=rendered.join('\n')
    assertOnceInOrder(renderedText,MARKERS,'rendered user messages')
    for(const marker of MARKERS)assert.equal(await page.locator('.oc-user').filter({hasText:marker}).count(),1,`expected one rendered user bubble containing ${marker}`)

    // Final reload verifies the transcript is persisted once, not replayed.
    await page.reload()
    await page.locator('.oc-compose textarea:not([readonly])').waitFor()
    await page.waitForFunction(markers=>{
      const rendered=[...document.querySelectorAll('.oc-user')].map(node=>node.innerText).join('\n')
      return markers.every(marker=>rendered.includes(marker))
    },MARKERS,{polling:100})
    const afterReload=await page.locator('.oc-user').allInnerTexts()
    assertOnceInOrder(afterReload.join('\n'),MARKERS,'reloaded user messages')
    const finalState=await getState()
    assert.equal(finalState.isCompacting,false)
    assert.deepEqual(finalState.queuedMessages?.steering??[],[])
    assert.deepEqual(finalState.queuedMessages?.followUp??[],[])
    assert(promptRequests>=1,'queued prompts never reached the model')
    if(failure)throw failure
    assert.deepEqual(errors,[])
    console.log(auto?'Auto':'Manual','compaction queue OK: visible steering/follow-up survived reload, admitted once in order after OMP merge, no replay')
  }catch(error){
    console.error('test failure',error)
    if(safe&&page&&!page.isClosed())console.error(errors,(await page.locator('body').innerText().catch(()=>'')).slice(-700))
    throw error
  }finally{
    release.resolve()
    if(safe&&page&&!page.isClosed()){
      for(const worker of await call('workers').catch(()=>[]))if(worker.busy)await call('workerControl',{id:worker.id,sid:worker.sid,pid:worker.pid,interrupt:true,action:'close'}).catch(()=>{})
      await call('shutdown').catch(()=>{})
    }
    if(app)await app.close().catch(()=>{})
    process.chdir(original)
    server.close();server.closeAllConnections()
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:180})
  }
}

test().then(()=>process.exit(0),error=>{console.error(error);process.exit(1)})
