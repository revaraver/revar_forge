'use strict'
// Installed renderer, hidden Electron host and synthetic frames. No broker or model.
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const {pathToFileURL}=require('node:url')
const {install}=require('./send-latency-ui-smoke.cjs')
async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-turn-progress-'))
  const cwd=path.join(base,'project'),id=randomUUID(),text='测试连接'
  const dist=process.env.FORGE_SEND_DIST || path.resolve(__dirname,'../.forge-runtime-standalone/dist-v2')
  const env={...process.env,HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,XDG_CONFIG_HOME:base,
    FORGE_DATA:path.join(base,'data'),FORGE_OMP:path.join(base,'no-omp.exe'),FORGE_SEND_DIST:dist,NODE_OPTIONS:''}
  delete env.ELECTRON_RUN_AS_NODE
  let app
  try{
    fs.mkdirSync(cwd)
    app=await require('./smoke-launch.cjs')({entry:require.resolve('./send-latency-ui-smoke.cjs'),env})
    const page=await app.firstWindow(),errors=[]
    page.setDefaultTimeout(6500)
    page.on('pageerror',error=>errors.push(error.message))
    await page.addInitScript(install,{base,cwd,id,file:path.join(base,id+'.jsonl'),text,reply:'模拟连接就绪',connectMs:100})
    await page.goto(pathToFileURL(path.join(dist,'index.html')).href)
    const chat=page.locator('.primary-view .oc-chat'),input=chat.locator('.oc-compose textarea:not([readonly])')
    await chat.getByText('离线历史 39',{exact:true}).waitFor()
    await input.fill(text)
    await input.press('Enter')
    await page.waitForFunction(()=>window.sendTrace.done)
    const emit=event=>page.evaluate(event=>window.forge.emit(event),{id,sid:id,...event})
    const rpc=frame=>emit({type:'rpc',frame})
    let now=Date.now()
    const message=message=>rpc({type:'message_end',messageId:randomUUID(),message:{...message,timestamp:++now}})
    const phases=(count,done)=>[{name:'Tasks',tasks:Array.from({length:count},(_,i)=>({
      content:(count===3?'旧任务':'本轮任务')+(i+1),status:i<done?'completed':i===done?'in_progress':'pending'
    }))}]
    await page.evaluate(stale=>{
      const prior=window.forge.call
      window.forge.call=async(method,args)=>{
        const result=await prior(method,args)
        if(method==='rpc' && args.cmd.type==='get_state')return {...result,todoPhases:stale,isStreaming:true,isSettled:false}
        return result
      }
    },phases(3,3))
    await rpc({type:'session_info_update'})
    await rpc({type:'agent_start'})
    await message({role:'user',content:'本轮四项'})
    const frame=()=>page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))))
    const call=(id,name='todo',args={})=>({type:'toolCall',id,name,arguments:args})
    async function todo(done){
      const toolCallId='todo-'+done,toolName='todo'
      await message({role:'assistant',stopReason:'toolUse',content:[call(toolCallId,toolName,{op:done?'done':'init'})]})
      await frame()
      if(!done)assert.equal(await chat.getByText('旧任务1',{exact:true}).count(),0,'stale checklist shown before first result')
      const result={content:[{type:'text',text:'ok'}],details:{op:done?'done':'init',phases:phases(4,done)}}
      await rpc({type:'tool_execution_end',toolCallId,toolName,result})
      await frame()
      const beforeEcho=await progress()
      await message({role:'toolResult',toolName,toolCallId,...result})
      await frame()
      const afterEcho=await progress()
      console.log({done,beforeEcho,afterEcho})
      const expected=[4,done,done<4?done+1:0,'本轮任务1']
      assert.deepEqual(beforeEcho,expected)
      assert.deepEqual(afterEcho,expected)
      if(done<4){
        const icon=chat.locator('.ps-live .ps-item[aria-current=step] .busy-dots')
        // The list translates during entry. Sample its final untransformed bounds.
        await icon.evaluate(el=>Promise.all(el.closest('.ps-list').getAnimations().map(a=>a.finished)))
        const box=await icon.boundingBox()
        assert.equal(box.width,14)
        assert.equal(box.height,box.width)
        assert.equal(await icon.evaluate(el=>getComputedStyle(el).color===getComputedStyle(el.closest('.ps-plan')).color),true)
      }
    }
    async function checkIndicators(motion){
      await emit({type:'desktopOptions',value:{motion}})
      await page.waitForFunction(mode=>document.documentElement.dataset.motion===mode,motion)
      await frame()
      const panel=chat.locator('.ot-total').filter({has:page.locator('.ps-live')})
      const icons=panel.locator('.ps-item[aria-current=step] .busy-dots,.ot-focus-bar > .busy-dots')
      assert.equal(await icons.count(),2)
      assert.equal(await panel.locator('.ps-item:not([aria-current]) .busy-dots').count(),0)
      const samples=await icons.evaluateAll(async icons=>{
        const pairs=[]
        const sample=()=>icons.map(el=>el.toDataURL())
        let previous=sample()
        const end=performance.now()+1100
        while(performance.now()<end){
          await new Promise(resolve=>requestAnimationFrame(resolve))
          const pair=sample()
          if(pair.some((image,i)=>image!==previous[i]))pairs.push(pair)
          previous=pair
        }
        return pairs
      })
      if(motion==='reduce')assert.equal(samples.length,0,'Both indicators must stay still')
      else {
        assert(samples.length>=8 && samples.length<=13,`Observed ${samples.length} updates`)
        for(let i=0;i<2;i++)assert.equal(new Set(samples.map(pair=>pair[i])).size,samples.length,'Both indicators must animate on the same clock')
      }
      const image=await panel.screenshot()
      if(process.env.FORGE_PROGRESS_SCREENSHOT && motion==='full')fs.writeFileSync(process.env.FORGE_PROGRESS_SCREENSHOT,image)
      const panelBox=await panel.boundingBox(),boxes=await icons.evaluateAll(nodes=>nodes.map(el=>el.getBoundingClientRect().toJSON()))
      const pixels=await app.evaluate(({nativeImage},{png,panelBox,boxes})=>{
        const bitmap=nativeImage.createFromBuffer(Buffer.from(png,'base64')),data=bitmap.toBitmap()
        const {width,height}=bitmap.getSize()
        return boxes.map(box=>{
          const at=(x,y)=>{
            const col=Math.floor((box.left-panelBox.x+box.width*x/14)*width/panelBox.width)
            const row=Math.floor((box.top-panelBox.y+box.height*y/14)*height/panelBox.height)
            return data[4*(row*width+col)+1]
          }
          const ink=(x,y)=>Math.abs(at(x,y)-at(0,0))
          return {dots:[ink(4.5,4.5),ink(9.5,4.5),ink(4.5,9.5),ink(9.5,9.5)],rim:[ink(1.75,7),ink(7,1.75),ink(12.25,7),ink(7,12.25)]}
        })
      },{png:image.toString('base64'),panelBox,boxes})
      const [todo,summary]=pixels
      assert(Math.min(...todo.dots)>5 && Math.max(...todo.rim)<15,JSON.stringify(pixels))
      assert(Math.max(...summary.dots)<20 && summary.rim.filter(v=>v>20).length>=2,JSON.stringify(pixels))
      console.log('Todo four dots + progress ring',motion,samples.length,pixels)
    }
    const progress=()=>chat.locator('.ps-live .ps-item').evaluateAll(rows=>[rows.length,rows.filter(el=>el.dataset.status==='completed').length,rows.findIndex(el=>el.getAttribute('aria-current')==='step')+1,rows[0]?.innerText])
    for(let i=0;i<=4;i++){
      if(i===2){
        await emit({type:'compaction',record:{id:'mid',status:'done',ended:now,anchor:now,summary:'待办期间压缩'}})
        await chat.locator('[data-unit="c:mid"]').waitFor()
        assert.deepEqual(await progress(),[4,1,2,'本轮任务1'],'checklist while waiting for the next tool')
        assert.equal(await chat.locator('.ps-chip').count(),0)
        await message({role:'assistant',stopReason:'toolUse',content:[call('resume','read',{path:'after.txt'})]})
        await frame()
        assert.deepEqual(await progress(),[4,1,2,'本轮任务1'])
        assert.equal(await chat.locator('.ps-chip').count(),0)
      }
      await todo(i)
      if(i===0)await checkIndicators('reduce')
      if(i===1)await checkIndicators('full')
    }
    await message({role:'assistant',stopReason:'stop',content:[{type:'text',text:'待办结束'}]})
    await rpc({type:'session_settled'})
    await frame()
    const chip=chat.locator('.ps-chip')
    assert.deepEqual(await chip.allInnerTexts(),['4/4 步'])
    await chip.click()
    assert.equal(await chat.locator('.ps-history .ps-item[data-status=completed]').count(),4)
    await chip.click()
    await rpc({type:'agent_start'})
    await message({role:'user',content:'测试阅读时间'})
    await message({role:'assistant',stopReason:'toolUse',content:[call('prior','read',{path:'first.txt'})]})
    await message({role:'toolResult',toolName:'read',toolCallId:'prior',content:'done'})
    await frame()
    assert.equal(await chat.locator('.ps-live,.ot-tray-working').count(),0)
    const thought={type:'thinking',summary:true,thinking:'需要停留五秒的公开摘要'}
    const stamp=++now
    const send=(type,event,content)=>rpc({type,messageId:'thinking',assistantMessageEvent:{type:event,contentIndex:0},message:{role:'assistant',content,timestamp:stamp,stopReason:type==='message_end'?'toolUse':undefined}})
    await send('message_update','thinking_delta',[thought])
    const read=chat.locator('.oc-thinking > div').filter({hasText:thought.thinking})
    await read.waitFor()
    await send('message_update','thinking_end',[thought])
    await frame()
    await page.evaluate(text=>{
      const start=performance.now(), report=window.checkReading={}
      function sample(){
        const el=[...document.querySelectorAll('.oc-thinking > div')].find(n=>n.textContent.includes(text))
        const ms=Math.round(performance.now()-start)
        if(!el){report.closed=ms;return}
        const r=el.getBoundingClientRect(),v=el.closest('.ot-tray')?.getBoundingClientRect()
        if(v && (r.top<v.top-1 || r.bottom>v.bottom+1)) report.clipped??=ms
        if(!el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))) report.obscured??=ms
        if(ms<7200)requestAnimationFrame(sample)
      }
      sample()
    },thought.thinking)
    const many=Array.from({length:18},(_,i)=>call('later'+i,'read',{path:`sample-${i}.txt`}))
    await send('message_end','done',[thought,...many])
    await frame()
    await message({role:'assistant',content:[{...thought,thinking:'下一段公开摘要'},{type:'text',text:'最终回复'}],stopReason:'stop'})
    await rpc({type:'session_settled'})
    await page.waitForFunction(()=>window.checkReading.closed!=null,null,{timeout:7800})
    const measurement=await page.evaluate(()=>window.checkReading)
    console.log('reading',measurement)
    assert.deepEqual(errors,[])
    assert.deepEqual(await page.evaluate(()=>window.sendTrace.errors),[])
    assert(measurement.closed>=4900 && measurement.closed<6400)
    assert.equal(measurement.clipped,undefined)
    assert.equal(measurement.obscured,undefined)

    const down=chat.getByTitle('回到底部',{exact:true}), outer=chat.locator('.ot-scroll')
    const gap=box=>box.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop)
    const backToEnd=async(...boxes)=>{
      await down.click()
      await down.waitFor({state:'hidden'})
      await frame()
      for(const box of [outer,...boxes])assert(await gap(box)<=2,`未滚到底部 ${box}`)
    }
    await page.mouse.move(0,0)
    await frame()
    await rpc({type:'agent_start'})
    await message({role:'user',content:'保留滚动位置'})
    const work=prefix=>Array.from({length:32},(_,i)=>call(prefix+i,'read',{path:`${prefix}-${i}.txt`}))
    await message({role:'assistant',stopReason:'toolUse',content:work('previous')})
    await message({role:'assistant',stopReason:'stop',content:[{type:'text',text:'上一轮完成'}]})
    await rpc({type:'session_settled'})
    await chat.getByText('上一轮完成',{exact:true}).waitFor()
    const prior=chat.locator('.ot-total').last(), toggle=prior.locator('.ot-focus-bar')
    await prior.locator('.ot-focus-bar[aria-expanded=false]').waitFor()
    await toggle.click()
    const oldTray=prior.locator('.ot-tray')
    await oldTray.waitFor()
    await oldTray.evaluate(el=>{el.scrollTop=0})
    await backToEnd(oldTray)
    await oldTray.evaluate(el=>{el.scrollTop=0})
    await down.waitFor()
    assert(await gap(oldTray)>20)
    const oldKey=await prior.evaluate(el=>el.closest('[data-unit]').dataset.unit)
    await rpc({type:'agent_start'})
    await message({role:'user',content:'末轮内部滚动'})
    await message({role:'assistant',stopReason:'toolUse',content:work('tail')})
    const tray=chat.locator('.ot-tray').last(),old=chat.locator(`[data-unit="${oldKey}"] .ot-tray`)
    await tray.getByText('tail-31.txt',{exact:false}).first().waitFor()
    await frame()
    if(await down.isVisible())await backToEnd(tray)
    assert(await gap(outer)<=2 && await gap(tray)<=2)
    assert(await gap(old)>20,'不能滚动前一轮')
    // Locator.hover() scrolls ancestors to center a clipped tray. Put the
    // pointer in its visible portion without changing the reading position.
    const point=await tray.evaluate(el=>{
      const box=el.getBoundingClientRect(),view=el.closest('.ot-scroll').getBoundingClientRect()
      const x=box.left+box.width/2,y=(Math.max(view.top,box.top)+Math.min(view.bottom,box.bottom))/2
      if(!el.contains(document.elementFromPoint(x,y)))throw Error('未命中末轮过程列表')
      return {x,y}
    })
    await page.mouse.move(point.x,point.y)
    await frame()
    assert(await gap(outer)<=2,'悬停不应改变外层位置')
    await page.mouse.wheel(0,-180)
    // Chromium can deliver the wheel in several increments. The jump button
    // appears at 2px, before the requested wheel movement has finished.
    await page.waitForFunction(el=>el.scrollHeight-el.clientHeight-el.scrollTop>20,await tray.elementHandle())
    await down.waitFor()
    const outerGap=await gap(outer),trayGap=await gap(tray)
    assert(outerGap<=2 && trayGap>20,`只滚动内层时也要显示回底按钮，外层 ${outerGap}px，内层 ${trayGap}px`)
    if(process.env.FORGE_TRAY_SCREENSHOT)await chat.screenshot({path:process.env.FORGE_TRAY_SCREENSHOT,animations:'disabled'})
    await backToEnd(tray)
    await message({role:'assistant',stopReason:'toolUse',content:[call('after-jump','read',{path:'follow.txt'})]})
    await frame()
    assert(await gap(tray)<=2,'点击后应跟随新步骤')
    await tray.evaluate(el=>{el.scrollTop=0})
    await outer.evaluate(el=>{el.scrollTop-=200})
    await down.waitFor()
    assert(await gap(outer)>20 && await gap(tray)>20)
    await backToEnd(tray)
    assert(await gap(old)>20)
    await message({role:'assistant',stopReason:'stop',content:[{type:'text',text:'```txt\n'+'line\n'.repeat(100)+'```'}]})
    await rpc({type:'session_settled'})
    const code=chat.locator('.oc-code pre').last()
    await code.waitFor()
    await code.evaluate(el=>{el.scrollTop=0})
    assert(await gap(code)>20)
    await backToEnd(code)
    assert.deepEqual(errors,[])
    assert.deepEqual(await page.evaluate(()=>window.sendTrace.errors),[])
    console.log('回到底部已覆盖历史过程、末轮上滚、双层滚动、新步骤跟随和回复代码块')
  }finally{
    if(app)await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:150})
  }
}
test().catch(error=>{console.error(error);process.exitCode=1})
