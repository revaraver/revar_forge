// node backend/switch-ui-smoke.cjs — use the existing renderer and two disposable OMP sessions.
'use strict'
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http')
const {once}=require('node:events'),{randomUUID}=require('node:crypto'),assert=require('node:assert/strict')
const launchDesktop=require('./smoke-launch.cjs'),{profile,respond,text}=require('./fuse-smoke.cjs')

function fixture(base,cwd,name,turns,compressed=false){
  const id=randomUUID(),title=`Switch ${name}`,marker=`HISTORY-${name}-${turns}`
  const dir=path.join(base,'.omp','agent','sessions','-project'),start=Date.now()-turns*2000-5000
  const timestamp=new Date(start).toISOString(),rows=[{type:'session',version:3,id,cwd,timestamp,title}]
  let parentId=null
  function add(message){
    const id=rows.length.toString(16).padStart(8,'0'),time=start+rows.length*1000
    rows.push({type:'message',id,parentId,timestamp:new Date(time).toISOString(),message:{...message,timestamp:time}})
    parentId=id
  }
  for(let i=1;i<=turns;i++){
    if(compressed && i===turns-10){
      const id=rows.length.toString(16).padStart(8,'0')
      rows.push({type:'compaction',id,parentId,method:'soft',firstKeptEntryId:rows.at(-2).id,
        timestamp:new Date(start+rows.length*1000).toISOString(),summary:'Fixture summary',tokensBefore:85000})
      parentId=id
    }
    add({role:'user',attribution:'user',content:`Question ${name} ${i}`})
    const value=i===turns?marker:`## Reply ${i}\n\n${'Example paragraph with **emphasis** and an inline `identifier`. '.repeat(24)}\n\n\`\`\`js\nconst step = ${i}\n\`\`\``
    const padding=compressed && i<turns-100?'\n\n'+('Archived example. '.repeat(1170))+(i===2?' EARLY-HISTORY-NEEDLE':''):''
    add({role:'assistant',content:[{type:'text',text:value+padding}],provider:'demo-local',model:'demo-root',api:'openai-completions',stopReason:'stop',
      usage:{input:1,output:1,totalTokens:2,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}})
  }
  fs.mkdirSync(dir,{recursive:true})
  const file=path.join(dir,timestamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl')
  fs.writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
  console.log(name,turns,'turns',fs.statSync(file).size,'bytes')
  return {id,title,marker,draft:''}
}

// Measure within the renderer, excluding Playwright's actionability checks and IPC latency.
async function select(page,session,label){
  const button=page.locator('.on-session .on-open').filter({hasText:session.title})
  const timing=await button.evaluateHandle((button,{marker,draft})=>{
    const result={}
    button.addEventListener('click',()=>{
      const start=performance.now()
      function frame(){
        const editor=document.querySelector('.primary-view .oc-compose textarea')
        if(result.historyMs==null){
          const rows=document.querySelectorAll('.primary-view .oc-assistant')
          for(let i=rows.length-1;i>=0;i--){
            const row=rows[i]
            if(!row.getClientRects().length)continue
            const rect=row.getBoundingClientRect()
            if(row.textContent.includes(marker)&&row.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2))){
              result.historyMs=Math.round(performance.now()-start)
              break
            }
          }
        }
        if(result.historyMs!=null&&editor?.getClientRects().length&&!editor.readOnly&&!editor.disabled&&editor.value===draft){
          result.readyMs=Math.round(performance.now()-start)
        }else requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
    },{once:true,capture:true})
    return result
  },session)
  await button.click()
  try{
    await page.waitForFunction(result=>result.readyMs!=null,timing)
    console.log(label,await timing.jsonValue())
  }catch(error){
    console.error(label,'expected visible reply and editable draft',session.marker,session.draft,await timing.jsonValue())
    throw error
  }finally{await timing.dispose()}
  assert.equal(await button.getAttribute('aria-current'),'page')
}

// Synthetic RPC frames exercise public display flags independently of model support.
async function thinkingFrames(page,id){
  const emit=frame=>page.evaluate(({id,frame})=>window.forge.emit({id,type:'rpc',frame}),{id,frame})
  function assistant(){
    const timestamp=Date.now(),messageId=randomUUID()
    return (type,content,event)=>emit({type,messageId,message:{role:'assistant',timestamp,content},
      assistantMessageEvent:event && {type:event,contentIndex:content.length-1}})
  }
  const scope=page.locator('.primary-view'),list=scope.locator('.ot-list')
  const status=scope.locator('.oc-thinking-status').filter({hasText:'思考中'})
  const block=text=>({type:'text',text})
  async function checkOrder(...expected){
    const markers=new RegExp(expected.join('|'),'g')
    assert.deepEqual((await list.textContent()).match(markers),expected,'each block appears once in DOM order')
  }

  const original=assistant()
  const frame=(type,thinking,flags={})=>original(type,[{type:'thinking',thinking,...flags}],'thinking_delta')
  await emit({type:'agent_start'})
  await frame('message_start','INTERNAL-FIXTURE',{summary:false})
  await status.waitFor({timeout:3000})
  assert(!await scope.getByText('INTERNAL-FIXTURE').count())
  assert.equal(await scope.locator('.oc-status, .ot-process').count(),0,'no duplicate thinking or processing rows')
  for(const s of ['摘要甲','摘要甲乙']){
    await frame('message_update',s,{summary:true})
    await scope.locator('.oc-thinking > div').filter({hasText:s}).waitFor({timeout:3000})
    assert.equal(await scope.locator('.oc-thinking-status, .oc-status').count(),0)
  }
  await frame('message_update','',{narration:true})
  await frame('message_update','旁白首字',{narration:true})
  await scope.locator('.oc-markdown').getByText('旁白首字',{exact:true}).waitFor({timeout:3000})
  await frame('message_end','旁白已完成',{narration:true})
  await emit({type:'session_settled'})
  console.log('Private status, incremental public summary and narration OK')

  const empty=assistant(),hidden={type:'thinking',summary:false,thinking:'',duration:0}
  await emit({type:'agent_start'})
  await empty('message_start',[])
  await empty('message_update',[hidden],'thinking_start')
  await status.waitFor({timeout:3000})
  assert.equal(await scope.locator('.oc-thinking, .oc-status, .ot-work').count(),1,'only one live thinking row')
  await empty('message_update',[hidden],'thinking_end')
  await status.waitFor({state:'detached',timeout:3000})
  assert.equal(await scope.locator('.oc-thinking, .ot-work').count(),0,'no completed empty thought or work group')
  const progress=[hidden,block('空思考进度')],answer=[...progress,block('空思考正文')]
  await empty('message_update',progress,'text_delta')
  await list.getByText('空思考进度').waitFor({timeout:3000})
  assert.equal(await scope.locator('.oc-thinking, .ot-work').count(),0,'no empty thought alongside progress')
  await empty('message_update',answer,'text_delta')
  await list.getByText('空思考正文').waitFor({timeout:3000})
  await checkOrder('空思考进度','空思考正文')
  await empty('message_end',answer)
  await emit({type:'session_settled'})
  await scope.locator('.oc-status').waitFor({state:'detached',timeout:3000})
  assert.equal(await scope.locator('.oc-thinking, .oc-status, .ot-work').count(),0,'no leftover thinking or work rows')
  await checkOrder('空思考进度','空思考正文')

  const mixed=assistant(),intro=[block('时序进度')]
  const summary=[...intro,{type:'thinking',summary:true,thinking:'时序摘要'}]
  const complete=[...summary,block('时序正文')]
  await emit({type:'agent_start'})
  await mixed('message_start',intro)
  await list.getByText('时序进度').waitFor({timeout:3000})
  await mixed('message_update',summary,'thinking_delta')
  await list.locator('.oc-thinking > div').filter({hasText:'时序摘要'}).waitFor({timeout:3000})
  await checkOrder('时序进度','时序摘要')
  await mixed('message_update',summary,'thinking_end')
  await mixed('message_update',complete,'text_delta')
  await list.getByText('时序正文').waitFor({timeout:3000})
  await checkOrder('时序进度','时序摘要','时序正文')
  await mixed('message_end',complete)
  await emit({type:'session_settled'})
  await scope.locator('.oc-status').waitFor({state:'detached',timeout:3000})
  await checkOrder('时序进度','时序摘要','时序正文')
  console.log('Empty thinking cleanup and interleaved summary order OK')
}

async function unreadFrames(page,session,worker){
  const {id,title}=session,marker='BACKGROUND-REPLY-COMPLETE'
  const button=page.locator('.on-session .on-open').filter({hasText:title})
  const dot=button.locator('.os-unread'),next=page.locator('.forge-nav .os-next')
  assert.equal(await button.getAttribute('aria-current'),null)
  assert.equal(worker.id,id);assert.equal(worker.busy,false)
  const signals=await page.evaluateHandle(async()=>{
    const seen={tones:0,notices:0}
    window.Notification=class { static permission='granted'; constructor(){seen.notices++} }
    localStorage.setItem('forge.notify','true')
    window.forge.on(e=>{if(e.type==='completionTone')seen.tones++})
    await window.forge.call('setDesktopOption',{bell:'tone'})
    return seen
  })
  async function emit(event){
    // emit crosses IPC. Wait for delivery and a renderer paint before checking absence.
    await page.evaluate(event=>new Promise((resolve,reject)=>{
      const off=window.forge.on(e=>{
        if(e.id!==event.id||e.type!==event.type||e.frame?.type!==event.frame?.type)return
        off();clearTimeout(timer)
        requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))
      })
      const timer=setTimeout(()=>{off();reject(Error('Missing broadcast: '+(event.frame?.type||event.type)))},3000)
      window.forge.emit(event)
    }),{id,...event})
  }
  async function running(event){
    await emit(event)
    const stage=event.frame?.type||event.changed?.[0].status||event.type
    assert.equal(await button.locator('.os-busy').count(),1,stage+' must keep A running')
    assert.equal(await dot.count(),0,stage+' marked A unread')
    assert.deepEqual(await next.allTextContents(),[],stage+' changed the unread count')
    assert.deepEqual(await signals.jsonValue(),{tones:0,notices:0},stage+' alerted too early')
  }
  const rpc=frame=>running({type:'rpc',frame})
  await running({type:'worker',...worker,busy:true})
  await rpc({type:'agent_start'})
  for(const status of ['completed','failed']){
    await running({type:'jobs',changed:[{jobId:'job-'+status,title:'Background '+status,status}]})
  }
  await rpc({type:'subagent_lifecycle',subagentId:'child',status:'failed',error:'Child failed'})
  await rpc({type:'agent_end',isTerminal:false,awaitingAsyncWork:true,messages:[]})
  const message={role:'assistant',timestamp:Date.now(),content:[{type:'text',text:marker}],stopReason:'stop'}
  await rpc({type:'message_end',messageId:randomUUID(),message})
  await rpc({type:'agent_end',isTerminal:true,awaitingAsyncWork:false,messages:[message]})
  await rpc({type:'session_settled'})
  await emit({type:'worker',...worker,busy:false})
  await dot.waitFor({timeout:3000})
  assert.equal(await button.locator('.os-busy').count(),0)
  assert.deepEqual(await next.allTextContents(),['1 未读'])
  await emit({type:'rpc',frame:{type:'prompt_result',status:'completed',sessionSettled:true,agentInvoked:true}})
  await emit({type:'rpc',frame:{type:'session_settled'}})
  assert.deepEqual(await signals.jsonValue(),{tones:1,notices:1},'one notification and tone per completed reply')
  await select(page,{...session,marker},'Read background reply in A')
  await dot.waitFor()
  assert.deepEqual(await next.allTextContents(),[])
  // Simulate a focused document without foregrounding a native desktop window.
  const focusSession=await page.context().newCDPSession(page)
  await focusSession.send('Emulation.setFocusEmulationEnabled',{enabled:true})
  await page.waitForFunction(()=>document.hasFocus()&&!document.hidden)
  await dot.waitFor({state:'detached',timeout:3500})
  await emit({type:'worker',...worker,busy:true})
  await emit({type:'rpc',frame:{type:'agent_start'}})
  await emit({type:'rpc',frame:{type:'message_end',messageId:randomUUID(),message:{...message,timestamp:Date.now()}}})
  await emit({type:'rpc',frame:{type:'agent_end',isTerminal:true,yielded:true,messages:[message]}})
  await emit({type:'rpc',frame:{type:'prompt_result',status:'completed',sessionSettled:true,agentInvoked:true}})
  await emit({type:'worker',...worker,busy:false})
  await emit({type:'rpc',frame:{type:'session_settled'}})
  assert.deepEqual(await signals.jsonValue(),{tones:2,notices:1},'focused reply only rings once')
  await dot.waitFor()
  await dot.waitFor({state:'detached',timeout:3500})
  await focusSession.detach()
  await signals.dispose()
  console.log('Settled idle reply only, one tone, background unread cleared on return, focused reply stays read')
}

async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-switch-')),original=process.cwd()
  const dataDir=path.join(base,'data'),cwd=path.join(base,'project'),errors=[]
  let app,page,safe=false,stream,requests=0
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST'){res.writeHead(404);res.end();return}
    let body='';for await(const part of req)body+=part
    const b=JSON.parse(body)
    if(!b.tools?.length)return respond(res,b,text('Test title'))
    if(++requests===1)return respond(res,b,text('WORKER-READY'))
    if(requests>2)return respond(res,b,text('Unexpected replay'))
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    stream=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'switch-stream',model:b.model,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})+'\n\n')
    stream({role:'assistant',content:'STREAM-START'})
    stream.end=()=>{stream({},'stop');res.end('data: [DONE]\n\n')}
  })
  const call=(method,params)=>page.evaluate(([m,p])=>window.forge.call(m,p),[method,params])
  const workers=()=>call('workers')
  const pids=new Map()
  async function checkWorkers(...sessions){
    const rows=await workers()
    assert.equal(rows.length,sessions.length)
    for(const {id,title} of sessions){
      const w=rows.find(w=>w.id===id)
      assert.equal(w?.sid,id);assert(w.pid>0)
      if(!pids.has(id)){pids.set(id,w.pid);console.log(title,'PID',w.pid)}
      assert.equal(w.pid,pids.get(id),title+' restarted')
    }
  }
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');profile(base,cwd,dataDir,server.address().port)
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    const b=process.argv.includes('--long')?fixture(base,cwd,'B',1800,true):fixture(base,cwd,'B',400)
    const a=fixture(base,cwd,'A',3)
    app=await launchDesktop()
    page=await app.firstWindow();page.setDefaultTimeout(20000);page.on('pageerror',e=>errors.push(e.message))
    assert.equal((await call('info')).dataDir,dataDir);safe=true
    console.log('Renderer',await page.locator('script[type=module][src]').first().getAttribute('src'))
    const editor=page.locator('.primary-view .oc-compose textarea:visible')
    const reply=content=>page.locator('.primary-view .oc-assistant:visible').getByText(content,{exact:true})
    await select(page,a,'Open A');await checkWorkers()
    a.draft='A short draft';await editor.fill(a.draft)
    await select(page,b,'A -> B cold');await checkWorkers()
    b.draft='B long draft';await editor.fill(b.draft)
    await select(page,a,'B -> A warm');await checkWorkers()
    await select(page,b,'A -> B warm');await checkWorkers()
    const lifecycle=event=>fs.readFileSync(path.join(dataDir,'desktop-lifecycle.log'),'utf8').trim().split('\n').map(JSON.parse).filter(row=>row.event===event)
    const opened=()=>lifecycle('history-opened'),connects=()=>lifecycle('connected')
    assert(opened().find(row=>row.id===b.id.slice(-8)).messages >= (process.argv.includes('--long')?3600:800))
    const scroll=page.locator('.primary-view .oc-scroll')
    const first=()=>scroll.locator('.ot-unit').first().getAttribute('data-unit')
    const before=await first()
    await scroll.evaluate(node=>{node.scrollTop=0})
    await page.waitForFunction(key=>document.querySelector('.primary-view .ot-unit')?.dataset.unit!==key,before)
    await page.locator('.primary-view .oc-jump').click()
    await reply(b.marker).waitFor()
    if(process.argv.includes('--long')) {
      const boundary=opened().find(row=>row.id===b.id.slice(-8)).deferred
      assert(boundary>3300,'pre-compaction history must be deferred')
      const startIndex=async()=>Number((await first()).split(':')[1])
      for(let n=0;n<30 && await startIndex()>=boundary;n++) {
        const key=await first()
        await scroll.evaluate(node=>{node.scrollTop=0})
        await page.waitForFunction(key=>document.querySelector('.primary-view .ot-unit')?.dataset.unit!==key,key,{timeout:4000})
      }
      const older=await startIndex()
      assert(older<boundary && older>2800,'scroll must load an earlier page without reading all history')
      await editor.press('Control+f')
      await page.getByLabel('查找当前对话').fill('EARLY-HISTORY-NEEDLE')
      await page.locator('.ot-find span').filter({hasText:'1 / 1'}).waitFor()
      const found=scroll.locator('[data-unit="m:3"]')
      await found.waitFor()
      assert((await found.innerText()).includes('EARLY-HISTORY-NEEDLE'))
      assert((await scroll.locator('.ot-unit').count())<=120)
      await page.getByLabel('查找当前对话').press('Escape')
      await page.locator('.primary-view .oc-jump').click()
      await reply(b.marker).waitFor()
      console.log('Paged history, upward scroll and complete search OK',{boundary,older})
      if(process.argv.includes('--revisit')){
        for(let i=1;i<=3;i++){
          await select(page,a,'Release earlier pages')
          await select(page,b,'Search on return '+i)
          await editor.press('Control+f')
          await page.getByLabel('查找当前对话').fill('EARLY-HISTORY-NEEDLE')
          await page.locator('.ot-find span').filter({hasText:'1 / 1'}).waitFor()
          await found.waitFor()
          await page.getByLabel('查找当前对话').press('Escape')
          await page.locator('.primary-view .oc-jump').click()
          await reply(b.marker).waitFor()
        }
      }
    }
    await checkWorkers()
    await select(page,a,'B -> A warm repeat');await checkWorkers()
    await editor.fill('Start worker from composer')
    await editor.press('Enter')
    await reply('WORKER-READY').waitFor()
    await page.waitForFunction(async id=>(await window.forge.call('workers')).find(w=>w.id===id)?.busy===false,a.id,{polling:100})
    await checkWorkers(a);assert.equal(requests,1)
    assert.deepEqual(connects().map(row=>row.id),[a.id.slice(-8)],'only the prompted session opens a worker connection')
    a.draft='A short draft';await editor.fill(a.draft)
    await call('rpc',{id:a.id,cmd:{type:'prompt',message:'Start offline stream'}})
    await reply('STREAM-START').waitFor()
    await select(page,b,'Leave streaming A');await checkWorkers(a)
    const received=await page.evaluateHandle(id=>{
      const state={}
      const off=window.forge.on(e=>{
        if(e.id===id&&e.type==='rpc'&&e.frame.type==='message_update'&&e.frame.message?.content.some(c=>c.type==='text'&&c.text.includes('BACKGROUND'))){state.seen=true;off()}
      })
      return state
    },a.id)
    stream({content:' BACKGROUND'})
    await page.waitForFunction(state=>state.seen,received);await received.dispose()
    assert.equal(await reply('STREAM-START BACKGROUND').count(),0)
    a.marker='STREAM-START BACKGROUND'
    await select(page,a,'Return to streaming A');await checkWorkers(a)
    stream({content:' RESUMED'})
    const final=reply('STREAM-START BACKGROUND RESUMED')
    await final.waitFor();stream.end()
    await page.waitForFunction(async id=>(await window.forge.call('workers')).find(w=>w.id===id)?.busy===false,a.id,{polling:100})
    await final.waitFor();assert.equal(await editor.inputValue(),a.draft)
    await checkWorkers(a);assert.equal(requests,2);assert.deepEqual(errors,[])
    await select(page,b,'Leave A for unread check');await checkWorkers(a)
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().forEach(w=>w.webContents.setAudioMuted(true)))
    await unreadFrames(page,a,(await workers()).find(w=>w.id===a.id))
    await thinkingFrames(page,a.id)
    await checkWorkers(a);assert.equal(requests,2)
    assert.deepEqual(errors,[])
    assert.equal(connects().length,1,'warm switches must reuse the only prompted session')
    assert.equal(opened().filter(row=>row.id===b.id.slice(-8)).length,1,'cold offline history opens were logged once per session')
    console.log('Offline history without workers, one composed worker, drafts, PIDs, background stream and completion OK')
  }catch(error){
    if(safe&&!page.isClosed())console.error(errors,await page.evaluate(()=>({search:document.querySelector('.ot-find')?.innerText,input:document.querySelector('.ot-find input')?.value,unit:document.querySelector('.ot-unit')?.dataset.unit,first:document.querySelector('.oc-scroll')?.innerText.slice(0,135)})))
    throw error
  }finally{
    if(safe&&!page.isClosed()){
      for(const w of await workers().catch(()=>[]))if(w.busy)await call('workerControl',{id:w.id,sid:w.sid,pid:w.pid,interrupt:true,action:'close'}).catch(()=>{})
      await call('shutdown').catch(()=>{})
    }
    if(app)await app.close().catch(()=>{})
    process.chdir(original);server.close();server.closeAllConnections()
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:5,retryDelay:140})
  }
}
test().then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})
