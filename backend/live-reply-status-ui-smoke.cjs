'use strict'
// Hidden standalone desktop, private journal and idle OMP worker. Only replay renderer events.
const assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {randomUUID}=require('node:crypto')

const answer=text=>({role:'assistant',stopReason:'stop',content:[{type:'text',text}]})
function seedHistory(base,cwd,id){
  const dir=path.join(base,'home/.omp/agent/sessions/-project'),start=Date.now()-9000000
  const timestamp=new Date(start).toISOString()
  const rows=[{type:'session',version:3,id,cwd,timestamp,title:'实时答复状态'}]
  for(const message of [
    {role:'user',attribution:'user',content:[{type:'text',text:'上一轮问题'}]},
    {...answer('上一轮答复'),provider:'demo-local',model:'demo-root',api:'openai-completions',
      usage:{input:1,output:1,totalTokens:2,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}
  ]){
    const at=start+rows.length*1000
    rows.push({type:'message',id:String(rows.length).padStart(8,'0'),parentId:rows.length===1?null:rows.at(-1).id,
      timestamp:new Date(at).toISOString(),message:{...message,timestamp:at}})
  }
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,timestamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
}

async function replay(app,page,worker){
  const win=await app.browserWindow(page),{id}=worker
  const emit=event=>win.evaluate((window,event)=>window.webContents.send('forge-event',event),{id,sid:id,...event})
  const rpc=frame=>emit({type:'rpc',frame})
  const message=message=>rpc({type:'message_end',messageId:randomUUID(),message:{...message,timestamp:Date.now()}})
  const chat=page.locator('.primary-view .oc-chat'),stop=chat.locator('.oc-compose .oc-stop')
  const assistant=text=>chat.locator('.oc-assistant').filter({hasText:text})
  const history=assistant('上一轮答复'),question=chat.locator('.oc-user').filter({hasText:'本轮问题'})
  const stamp=async row=>{
    const [title,text,clock]=await row.locator('time').evaluate(el=>[el.title,el.innerText,new Date(el.dateTime).toTimeString().slice(0,8)])
    const suffix=' · '+clock
    assert(text.endsWith(suffix),`时间应包含本地时分秒 ${clock}，实际显示 ${text}`)
    return [title,text.slice(0,-suffix.length)]
  }
  const previous=await stamp(history)
  await emit({...worker,type:'worker',busy:true})
  await rpc({type:'agent_start'})
  await message({role:'user',attribution:'user',content:'本轮问题'})
  await stop.waitFor()
  const user=await stamp(question)
  assert.equal(user[1],'刚刚')
  const undo=question.locator('.ot-undo')
  assert(await undo.evaluate(button=>button.disabled && Number(getComputedStyle(button).opacity)<1 &&
    button.checkVisibility({opacityProperty:true,visibilityProperty:true})),'忙时回退应常显、置灰且不可用')
  async function checkTimes(){
    assert.deepEqual(await stamp(history),previous,'previous answer time changed')
    assert.deepEqual(await stamp(question),user,'current question time changed')
  }
  async function running(row,label='正在处理'){
    await row.waitFor()
    const status=chat.locator('.oc-status:visible').or(row.locator('.oc-message-actions .ot-shimmer:visible'))
    await status.filter({hasText:label}).waitFor()
    assert(await stop.isVisible(),'stop must remain visible until settlement')
    assert.equal((await stamp(row))[1],'刚刚','live reply must show its message timestamp')
    assert.equal(await status.count(),1,'duplicate status underneath the live reply')
    if(label==='正在回复')assert.equal(await row.locator('[title="从此处创建分支"]:enabled').count(),0)
    await checkTimes()
  }

  const first='已启动后台检查',resumed='已收到结果，继续核对',final='全部检查完成'
  await message(answer(first))
  await running(assistant(first))
  await rpc({type:'agent_end',isTerminal:false,awaitingAsyncWork:true,messages:[]})
  await running(assistant(first),'后台任务运行中')
  assert(await chat.locator('.oc-status').getByText('查看任务').isVisible())
  await rpc({type:'agent_start'})
  await message({role:'custom',customType:'async-result',display:true,attribution:'agent',content:'<system-notice>检查结果已送达</system-notice>'})
  await chat.locator('.oc-job-notice').waitFor()
  const messageId=randomUUID(),timestamp=Date.now()
  const stream={role:'assistant',timestamp,content:[{type:'thinking',summary:true,thinking:'核对回放记录',duration:1},{type:'text',text:resumed}]}
  await rpc({type:'message_update',messageId,message:stream,assistantMessageEvent:{type:'text_delta',contentIndex:1,delta:resumed}})
  await running(assistant(resumed),'正在回复')
  assert.equal((await stamp(assistant(first)))[1],'刚刚')
  await rpc({type:'message_end',messageId,message:{...stream,stopReason:'stop'}})
  await running(assistant(resumed))
  await message(answer(final))
  await running(assistant(final))
  const markers=[first,'后台任务结果',resumed,final]
  assert.deepEqual((await chat.locator('.ot-list').textContent()).match(new RegExp(markers.join('|'),'g')),markers,'async wake changed the message order')

  await rpc({type:'session_settled'})
  await stop.waitFor({state:'detached'})
  for(const text of [first,resumed,final])assert.equal((await stamp(assistant(text)))[1],'刚刚',text)
  await checkTimes()
  assert.equal(await chat.locator('.oc-status,.ot-shimmer').count(),0,'status remained after settlement')
  assert(await assistant(final).getByTitle('从此处创建分支').isEnabled())
  const footer=label=>assistant(label).locator('.oc-message-actions')
  assert.deepEqual(await footer(first).locator('button').evaluateAll(buttons=>buttons.map(button=>button.title)),['复制','收藏消息'])
  const timeLeft=label=>footer(label).locator('time').evaluate(el=>el.getBoundingClientRect().left)
  assert.equal(await timeLeft(first),await timeLeft(final),'中间回复与可创建分支的答复时间应对齐')
  await emit({...worker,type:'worker',busy:false})
  await question.locator('.ot-undo:enabled').waitFor()
  assert(await undo.evaluate(button=>getComputedStyle(button).opacity==='1'),'空闲后回退应恢复正常亮度')
  await rpc({type:'agent_start'})
  await message({role:'user',attribution:'user',content:'再看一次'})
  await message(answer('等待最后一项任务'))
  await rpc({type:'agent_end',isTerminal:false,awaitingAsyncWork:true})
  const last=assistant('等待最后一项任务')
  await running(last,'后台任务运行中')
  await rpc({type:'prompt_result',sessionSettled:true,status:'completed'})
  await stop.waitFor({state:'detached'})
  assert.equal((await stamp(last))[1],'刚刚')
  assert.equal(await chat.locator('.oc-status,.ot-shimmer').count(),0)
}

async function test(){
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-live-reply-'))
  const cwd=path.join(base,'project'),dataDir=path.join(base,'data'),id=randomUUID()
  const {privateProfile,openDaemon}=require('./empty-chat-smoke.cjs')
  const launch=require('./smoke-launch.cjs')
  let app,daemon
  try{
    Object.assign(process.env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base})
    privateProfile(base,cwd,dataDir,1)
    seedHistory(base,cwd,id)
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    daemon=await openDaemon(dataDir,()=>{})
    app=await launch({entry:__filename,env:{...process.env}})
    const page=await app.firstWindow(),errors=[]
    page.setDefaultTimeout(12000)
    page.on('pageerror',error=>errors.push(error.message))
    assert.equal((await page.evaluate(()=>window.forge.call('info'))).dataDir,dataDir)
    await page.addInitScript(id=>{
      if(sessionStorage.getItem('exit-seeded'))return
      sessionStorage.setItem('exit-seeded','1')
      localStorage.setItem('forge.last',JSON.stringify(id))
      localStorage.setItem('forge.activity.v1',JSON.stringify([[id,Date.now(),false,true,false,'OMP 进程已退出 (1073807364)','execution']]))
    },id)
    await page.reload()
    const history=page.locator('.primary-view .oc-assistant').filter({hasText:'上一轮答复'})
    await history.waitFor()
    const row=page.locator('.on-session.active .on-open'),failed=row.locator('.os-failed')
    await failed.waitFor()
    await row.click()
    await failed.waitFor({state:'detached'})
    await page.waitForFunction(id=>!JSON.parse(localStorage.getItem('forge.activity.v1')).some(r=>r[0]===id&&r[3]),id)
    assert.deepEqual(await daemon.call('workers'),[],'acknowledging the old exit must not start a worker')
    await daemon.call('connect',{id,sid:id,cwd})
    const worker=(await daemon.call('workers')).find(w=>w.id===id)
    assert.equal(worker.busy,false)
    await page.reload()
    await history.waitFor()
    assert.equal(await failed.count(),0,'the old exit returned after reload')
    await replay(app,page,worker)
    assert.deepEqual(errors,[])
    console.log('Live reply status passed through background wait, async wake and settlement')
  }finally{
    try{await app?.close()}finally{
      try{await daemon?.close()}finally{process.chdir(original);await fs.promises.rm(base,{recursive:true,force:true,maxRetries:20,retryDelay:200})}
    }
  }
}
if(process.versions.electron)require('./smoke-host.cjs').start(process.env.FORGE_UPDATE_SMOKE_ROOT?{release:true,releaseRoot:process.env.FORGE_UPDATE_SMOKE_ROOT}:{standalone:true})
else test().catch(error=>{console.error(error.stack);process.exitCode=1})
