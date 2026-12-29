'use strict'
// Installed renderer, hidden Electron host and synthetic frames. No broker or model.
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const {pathToFileURL}=require('node:url')
const {install}=require('./send-latency-ui-smoke.cjs')
async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-scroll-settle-'))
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
    const measurements=await page.evaluate(async id=>{
      const host=document.querySelector('.primary-view .oc-chat'),s=host.querySelector('.ot-scroll')
      const query=sel=>host.querySelector(sel),last=sel=>[...host.querySelectorAll(sel)].at(-1)
      const emit=event=>window.forge.emit({id,sid:id,...event}),rpc=frame=>emit({type:'rpc',frame})
      const paint=()=>new Promise(r=>requestAnimationFrame(r)),frames=async(n=4)=>{while(n--)await paint()}
      let now=Date.now(),jobs=[],fuse=false
      const prior=window.forge.call
      window.forge.call=(method,args)=>method==='jobs'?Promise.resolve(jobs):method==='fuseState'?Promise.resolve({enabled:fuse,groups:[],cost:0,strategy:'auto'}):prior(method,args)
      const message=message=>rpc({type:'message_end',messageId:String(++now),message:{timestamp:now,...message}})
      const body=()=>last('.ot-list > .ot-unit > .ot-content > .oc-assistant .oc-body')
      const delta=(el)=>el?.getBoundingClientRect().top-s.getBoundingClientRect().top
      const gap=()=>s.scrollHeight-s.clientHeight-s.scrollTop
      const marks=[]
      async function track(name,element,action,n=8){
        const snap=()=>[delta(element()),s.scrollTop,s.clientHeight,gap(),last('.ot-total')?.offsetHeight,last('.ot-runway')?.offsetHeight]
        const before=snap(),samples=[]
        action()
        while(n--){await paint();samples.push(snap())}
        const after=samples.at(-1),drift=Math.max(...samples.map(v=>Math.abs(v[0]-before[0])))
        marks.push({name,before,after,drift})
      }
      async function scenario(tag,lines,up,shelf=false,tools=15){
        query('.oc-jump')?.click();await frames()
        rpc({type:'agent_start'});message({role:'user',content:tag})
        const calls=Array.from({length:tools},(_,i)=>({type:'toolCall',id:tag+i,name:i?'read':'todo',arguments:i?{path:'file'+i+'.js'}:{op:'init'}}))
        if(tools){
          message({role:'assistant',stopReason:'toolUse',content:calls})
          message({role:'toolResult',toolName:'todo',toolCallId:tag+'0',content:'ok',details:{phases:[{name:'Steps',tasks:Array.from({length:4},(_,i)=>({status:'completed',content:'step'+i}))}]}})
        }
        const timestamp=++now,messageId=tag+'reply'
        const answer=(type,count)=>rpc({type,messageId,message:{role:'assistant',timestamp,content:[{type:'text',text:Array.from({length:count},(_,i)=>tag+' paragraph '+i).join('\n\n')}],stopReason:type==='message_end'?'stop':undefined}})
        answer('message_update',lines);await frames(7)
        if(up){s.scrollTop-=up;await frames()}
        // A reply far below the viewport is free to reflow. Measure the
        // visible paragraph the user scrolled back to, including its identity.
        const priorAnswer=[...s.querySelectorAll('[data-answer] .oc-body')].find(el=>delta(el)<0 && delta(el)+el.offsetHeight>0)
        const reading=delta(body())>=s.clientHeight ? ()=>priorAnswer : body
        if(!reading() || delta(reading())>=s.clientHeight)throw Error(tag+' missing visible text')
        if(shelf){
          await track(tag+' jobs appear',body,()=>{jobs=Array.from({length:12},(_,i)=>({jobId:'j'+i,title:'job '+i,status:'running'}));emit({type:'jobs'})},18)
          await track(tag+' jobs expand',body,()=>query('.ps-summary').click())
          await track(tag+' Fuse appears',body,()=>{fuse=true;emit({type:'fuse'})},18)
          await track(tag+' Fuse opens',body,()=>query('.fuse-summary').click())
          await track(tag+' queue',body,()=>rpc({type:'queue_update',followUp:Array.from({length:12},(_,i)=>'queued '+i)}))
          if(s.clientHeight<100 || s.getBoundingClientRect().bottom>query('.oc-footer').getBoundingClientRect().top+1)throw Error('shelves cover transcript')
          await track(tag+' queue drains',body,()=>rpc({type:'queue_update',followUp:[]}))
          await track(tag+' Fuse closes',body,()=>{fuse=false;emit({type:'fuse'})},18)
          await track(tag+' jobs close',body,()=>query('.ps-summary').click())
          await track(tag+' jobs end',body,()=>{jobs=[];emit({type:'jobs'})},18)
        }
        if(!up && lines>30){
          if(delta(body())<0 || delta(body())>50 || !query('.oc-jump'))throw Error(tag+' failed to hold reply start: '+delta(body()))
          await track(tag+' stream',reading,()=>answer('message_update',++lines))
        }
        if(up)await track(tag+' stream',reading,()=>answer('message_update',lines+1))
        await track(tag+' message_end',reading,()=>answer('message_end',lines+(up?1:0)))
        const visible=[...s.querySelectorAll('.ot-list > .ot-unit')].filter(e=>delta(e)<s.clientHeight&&delta(e)+e.offsetHeight>0).map(e=>[e.dataset.unit,Math.round(delta(e)),e.offsetHeight])
        await track(tag+' settle',reading,()=>{rpc({type:'agent_end',isTerminal:true});rpc({type:'session_settled'})})
        if(!reading().isConnected)throw Error(tag+' lost visible content')
        marks.at(-1).visible=visible
        if(up && !query('.oc-jump'))throw Error(tag+' lost manual scroll')
        if(!up && lines<=30 && gap()>2)throw Error(tag+' not at bottom')
        if(!up && lines>30 && (gap()<=2 || delta(body())<0 || delta(body())>50))throw Error(tag+' long answer scrolled past the start '+JSON.stringify(marks.slice(-3)))
        query('.oc-jump')?.click();await frames()
        if(gap()>2)throw Error(tag+' failed to resume')
      }
      await scenario('bottom-short',2,0)
      await scenario('bottom-long',42,0)
      await scenario('reading-short',3,115)
      await scenario('reading-small',3,42,false,2)
      await scenario('bottom-small',3,0,false,2)
      await scenario('reading-long',42,128,true)
      await scenario('plain',1,0,false,0)
      await scenario('deep-history',16,1200,false,4)
      rpc({type:'agent_start'});message({role:'user',content:'delayed'})
      message({role:'assistant',content:[{type:'thinking',summary:true,thinking:'visible thought'},{type:'text',text:'delayed fold'}],stopReason:'stop'})
      await frames(6)
      await track('thought settles and expires',body,()=>rpc({type:'session_settled'}),330)
      if(last('.ot-unit').querySelector('.oc-thinking > div'))throw Error('thought did not expire')
      return marks
    },id)
    // A new session has no preceding scroll range to absorb a collapsing panel.
    await page.addInitScript(()=>{
      const install=forge=>{
        const call=forge.call
        forge.call=async(...args)=>{
          const result=await call(...args)
          if(['offlineHistory','connect'].includes(args[0]))result.messages=result.messages.slice(-2)
          return result
        }
        return forge
      }
      if(window.forge)install(window.forge)
      else Object.defineProperty(window,'forge',{configurable:true,set(value){Object.defineProperty(window,'forge',{value:install(value),configurable:true,writable:true})}})
    })
    await page.reload()
    await chat.getByText('离线历史 39',{exact:true}).waitFor()
    await input.fill(text);await input.press('Enter');await page.waitForFunction(()=>window.sendTrace.done)
    measurements.push(await page.evaluate(async id=>{
      const rpc=frame=>window.forge.emit({id,sid:id,type:'rpc',frame})
      let n=Date.now()
      const message=message=>rpc({type:'message_end',messageId:String(++n),message:{timestamp:n,...message}})
      const frames=async()=>{for(let i=0;i<6;i++)await new Promise(r=>requestAnimationFrame(r))}
      rpc({type:'agent_start'});message({role:'user',content:'small history'})
      message({role:'assistant',stopReason:'toolUse',content:Array.from({length:6},(_,i)=>({type:'toolCall',name:'read',id:'x'+i,arguments:{path:'file'+i}}))})
      message({role:'assistant',stopReason:'stop',content:[{type:'text',text:'short answer'}]})
      await frames()
      const s=document.querySelector('.primary-view .ot-scroll')
      const sample=()=>[s.querySelector('[data-answer]:last-child').getBoundingClientRect().top,s.scrollTop,s.clientHeight,s.scrollHeight]
      const before=sample();rpc({type:'session_settled'});await frames();const after=sample()
      return {name:'short history settlement',before,after,drift:Math.abs(before[0]-after[0])}
    },id))
    for(const m of measurements)console.log(m.name,JSON.stringify(m.before),'->',JSON.stringify(m.after),'max',m.drift,JSON.stringify(m.visible||[]))
    assert.deepEqual(errors,[])
    assert.deepEqual(await page.evaluate(()=>window.sendTrace.errors),[])
    assert.deepEqual(measurements.filter(m=>m.drift>1).map(m=>m.name),[])
  }finally{
    if(app)await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:150})
  }
}
test().catch(error=>{console.error(error);process.exitCode=1})
