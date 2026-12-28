'use strict'
// Hidden standalone desktop, private journal and idle OMP worker. Only replay renderer events.
const assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {randomUUID}=require('node:crypto')
const motionScreenshot=process.env.FORGE_MOTION_SCREENSHOT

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
    const status=chat.locator('.oc-status:visible').or(row.locator('.oc-message-actions .oc-reply-progress:visible'))
    await status.filter({hasText:label}).waitFor()
    await status.locator('.busy-dots').waitFor()
    assert(await stop.isVisible(),'stop must remain visible until settlement')
    assert.equal((await stamp(row))[1],'刚刚','live reply must show its message timestamp')
    assert.equal(await status.count(),1,'duplicate status underneath the live reply')
    if(label==='正在回复')assert.equal(await row.locator('[title="从此处创建分支"]:enabled').count(),0)
    await checkTimes()
  }

  const first='已启动后台检查',resumed='已收到结果，继续核对',final='全部检查完成'
  await message(answer(first))
  await running(assistant(first))
  const indicator=chat.locator('.oc-status,.oc-reply-progress').locator('.busy-dots')
  const width=await indicator.evaluate(el=>el.parentElement.getBoundingClientRect().width)
  // Measure the actual composited pixels, including the stylesheet, image load and DPI scaling.
  const ink=async()=>win.evaluate(async (w,box)=>{
    const rect=Object.fromEntries(Object.entries(box).map(([k,v])=>[k,Math.round(v)]))
    const image=await w.webContents.capturePage(rect,{stayHidden:true})
    const pixels=image.toBitmap(),n=Math.sqrt(pixels.length/4)
    const at=(x,y)=>{
      const off=4*(Math.floor(y*n/14)*n+Math.floor(x*n/14))
      return Math.abs(pixels[off+1]-pixels[1])
    }
    return {dots:[at(4.5,4.5),at(9.5,4.5),at(9.5,9.5),at(4.5,9.5)],
      rim:[at(1.75,7),at(7,1.75),at(12.25,7),at(7,12.25)]}
  },await indicator.boundingBox())
  const setMotion=async value=>{
    await page.locator('.on-footer').getByRole('button',{name:'设置',exact:true}).click()
    const panel=page.getByRole('dialog',{name:'工作台设置'})
    await panel.getByRole('button',{name:'常规',exact:true}).click()
    const motion=panel.getByRole('combobox',{name:'界面动效'})
    await motion.waitFor()
    assert.equal(await panel.getByText('运行指示器',{exact:true}).count(),0)
    if(value==='reduce'){
      const covered=await indicator.evaluate(el=>el.toDataURL())
      await page.waitForTimeout(330)
      assert.equal(await indicator.evaluate(el=>el.toDataURL()),covered,'covered reply should not animate under settings')
    }
    if(motionScreenshot && value==='reduce')await panel.screenshot({path:motionScreenshot})
    await motion.selectOption(value)
    await page.waitForFunction(value=>document.documentElement.dataset.motion===value,value)
    const options=await page.evaluate(()=>window.forge.call('desktopOptions'))
    assert.equal(options.motion,value)
    assert(!Object.hasOwn(options,'indicator'))
    await panel.locator('[title="关闭设置"]').click()
    await panel.waitFor({state:'hidden'})
  }
  const change=async()=>{
    const icon=await indicator.elementHandle()
    const before=await icon.evaluate(el=>el.toDataURL())
    await page.waitForFunction(({icon,before})=>icon.toDataURL()!==before,{icon,before},{timeout:2500})
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
  }
  await change()
  const spinning=await ink()
  assert(Math.max(...spinning.dots)<20 && spinning.rim.filter(v=>v>20).length>=2,JSON.stringify(spinning))
  await setMotion('reduce')
  await page.waitForTimeout(300)
  const ring=await ink()
  assert(Math.max(...ring.dots)<20 && ring.rim.filter(v=>v>20).length>=3,JSON.stringify(ring))
  await page.waitForTimeout(300)
  assert.deepEqual(await ink(),ring,'reduced motion must stay still')
  await setMotion('full')
  await change()
  await change()
  assert.equal(await indicator.evaluate(el=>el.parentElement.getBoundingClientRect().width),width)
  assert.equal(await indicator.evaluate(el=>el.getAnimations({subtree:true}).length),0)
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
  const words=assistant(resumed).locator('.oc-markdown p span')
  await words.first().waitFor({state:'attached'})
  await page.waitForFunction(row=>[...row.querySelectorAll('.oc-markdown p span')].every(node=>getComputedStyle(node).opacity==='1'),
    await assistant(resumed).elementHandle(),{timeout:1800})
  assert.equal((await words.allTextContents()).join(''),resumed)
  const progress=assistant(resumed).locator('.oc-reply-progress')
  const layout=await progress.evaluate(el=>{
    const rect=node=>node.getBoundingClientRect()
    const last=rect(el.previousElementSibling.lastElementChild), status=rect(el), dots=rect(el.querySelector('.busy-dots'))
    const time=rect(el.nextElementSibling.querySelector('time'))
    const centers=[last,status,dots,time].map(r=>r.y+r.height/2)
    return {before:status.left-last.right,after:time.left-status.right,spread:Math.max(...centers)-Math.min(...centers)}
  })
  assert(layout.before>=4 && layout.before<=12 && Math.abs(layout.before-layout.after)<1 && layout.spread<1,JSON.stringify(layout))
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
  assert.equal(await chat.locator('.oc-status,.oc-reply-progress').count(),0,'status remained after settlement')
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
  assert.equal(await chat.locator('.oc-status,.oc-reply-progress').count(),0)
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
    const preferences=path.join(dataDir,'desktop-options.json')
    fs.writeFileSync(preferences,JSON.stringify({acceleration:false,tray:false,bell:'off',indicator:'dots'}))
    daemon=await openDaemon(dataDir,()=>{})
    app=await launch({entry:__filename,env:{...process.env}})
    const page=await app.firstWindow(),errors=[]
    if(process.platform==='win32'){
      const rendering=await app.evaluate(({app})=>({
        disabled:app.commandLine.hasSwitch('disable-gpu'),accelerated:app.isHardwareAccelerationEnabled(),
        features:app.getGPUFeatureStatus()
      }))
      assert(rendering.disabled && !rendering.accelerated,JSON.stringify(rendering))
      for(const feature of ['gpu_compositing','rasterization','2d_canvas']){
        assert.match(rendering.features[feature],/^(disabled|unavailable)_software$/,JSON.stringify(rendering.features))
      }
      console.log('Windows software rendering',rendering.features.gpu_compositing,rendering.features.rasterization,rendering.features['2d_canvas'])
    }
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
    const saved=JSON.parse(fs.readFileSync(preferences,'utf8'))
    assert(!Object.hasOwn(saved,'indicator'))
    assert.equal(saved.bell,'off')
    assert.equal(saved.acceleration,false)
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
