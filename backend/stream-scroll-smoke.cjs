// Live Electron chat, synthetic RPC frames only. No shell commands or model requests.
'use strict'
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {randomUUID}=require('node:crypto'),assert=require('node:assert/strict')
const launchDesktop=require('./smoke-launch.cjs'),{profile}=require('./fuse-smoke.cjs')

async function test(){
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-scroll-'))
  const id=randomUUID(),cwd=path.join(base,'project'),dataDir=path.join(base,'data'),errors=[]
  let app,page,safe=false
  try{
    for(const key of Object.keys(process.env))if(key.startsWith('FORGE_'))delete process.env[key]
    profile(base,cwd,dataDir,1)
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    app=await launchDesktop()
    page=await app.firstWindow();page.setDefaultTimeout(7000);page.on('pageerror',e=>errors.push(e.message))
    assert.equal((await page.evaluate(()=>window.forge.call('info'))).dataDir,dataDir);safe=true
    await page.evaluate(async({id,cwd})=>{
      await window.forge.call('connect',{id,cwd})
      localStorage.setItem('forge.last',JSON.stringify(id))
    },{id,cwd});await page.reload()
    await page.locator('.primary-view .oc-compose textarea:not([readonly])').waitFor()
    const emit=frame=>page.evaluate(({id,frame})=>window.forge.emit({type:'rpc',id,frame}),{id,frame})
    const callId='scroll-test',time=Date.now()
    const assistant=(messageId,type,content)=>emit({messageId,type,message:{role:'assistant',content,timestamp:time+messageId}})
    async function check(name,selector,update){
      const box=page.locator('.primary-view '+selector)
      let text=''
      async function append(n,lines,paused=false){
        const marker=`LATEST_${n}`
        const chunk='sample text for a new line of work\n'.repeat(lines)+marker+'\n'
        text+=chunk
        await update(n,text,chunk)
        await box.filter({hasText:marker}).waitFor()
        const state=await box.evaluate((el,marker)=>{
          const walk=document.createTreeWalker(el,NodeFilter.SHOW_TEXT)
          for(let t=walk.nextNode();t;t=walk.nextNode()){
            const i=t.data.indexOf(marker);if(i<0)continue
            const r=document.createRange();r.setStart(t,i);r.setEnd(t,i+marker.length)
            const rect=r.getBoundingClientRect(),b=el.getBoundingClientRect()
            return {gap:el.scrollHeight-el.clientHeight-el.scrollTop,top:el.scrollTop,
              visible:rect.top>=b.top-1&&rect.bottom<=b.bottom+1&&el.contains(document.elementFromPoint(rect.left+1,rect.top+3))}
          }
        },marker)
        assert(state && state.top>0,name+' should overflow')
        if(!paused)assert(state.gap<=2&&state.visible,name+' '+JSON.stringify(state))
        return state.top
      }
      const start=await append(1,120)
      const next=await append(2,40);assert(next>start)
      await box.hover();await page.mouse.wheel(0,-180)
      await page.waitForFunction(([s,n])=>document.querySelector(s).scrollTop<n-60,[selector,next])
      const held=await box.evaluate(el=>el.scrollTop)
      assert(Math.abs(await append(3,45,true)-held)<=1,name+' interrupted reading')
      await page.mouse.wheel(0,10000)
      await page.waitForFunction(s=>{const e=document.querySelector(s);return e.scrollHeight-e.clientHeight-e.scrollTop<=2},selector)
      await append(4,45)
      console.log(name,'OK: live tail, wheel pause and resume before completion')
      return text
    }
    await emit({type:'agent_start'})
    await emit({type:'message_end',messageId:0,message:{role:'user',content:'Offline',timestamp:time}})
    const call=command=>[{type:'toolCall',name:'bash',id:callId,arguments:{command}}]
    // Match OMP's growing partialArgs while the parsed arguments are still stale.
    const command=await check('arguments','.oc-tool-detail > pre',(n,text)=>{
      const block=call('sample')[0]
      block.partialArgs=JSON.stringify({command:text}).slice(0,-2)
      return assistant(1,n===1?'message_start':'message_update',[block])
    })
    await assistant(1,'message_end',call(command))
    const tool={toolName:'bash',toolCallId:callId}
    await emit({...tool,type:'tool_execution_start',args:{command}})
    const args=page.locator('.oc-tool-detail > pre')
    await page.waitForFunction(()=>document.querySelector('.oc-tool-detail > pre').textContent.endsWith('}'))
    assert.equal((await args.textContent()).split('LATEST_4').length,2)
    assert((await args.textContent()).includes('\nLATEST_4'))
    const output=await check('output','.oc-tool-detail > div > pre',(_,text,delta)=>emit({...tool,type:'tool_stream_update',delta}))
    await emit({...tool,type:'tool_execution_end',result:{content:[{type:'text',text:output}]}})
    const code=text=>[{type:'text',text:'```sh\n'+text}]
    const body=await check('code block','.oc-code pre',(n,text)=>assistant(2,n===1?'message_start':'message_update',code(text)))
    const count=page.locator('.primary-view .oc-assistant .oc-message-count').last()
    assert.equal(await count.innerText(),body.replace(/\s/g,'').length+' 字')
    const full=body+'final batch\n'.repeat(35)+'LAST_LINE\n'
    await assistant(2,'message_end',code(full+'```'))
    await emit({type:'session_settled'})
    const final=page.locator('.oc-code pre').filter({hasText:'LAST_LINE'})
    await final.waitFor()
    assert.equal(await count.innerText(),full.replace(/\s/g,'').length+' 字')
    assert(await final.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight<=2),'last fragment in message_end')
    console.log('Final frame with additional lines OK')
    assert.deepEqual(errors,[])
  }finally{
    if(safe&&!page.isClosed())await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    if(app)await app.close().catch(()=>{})
    process.chdir(original)
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:180})
  }
}
test().then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})
