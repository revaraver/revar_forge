'use strict'
// Exercise the installed renderer without a broker or network. One human turn,
// two answer blocks, an async wake, and a new live tool after the earlier reply.
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const {randomUUID} = require('node:crypto'), {pathToFileURL} = require('node:url')
const {install} = require('./send-latency-ui-smoke.cjs')
const words = text => ({type:'text',text})
const thought = thinking => ({type:'thinking',thinking,summary:true,duration:8})
const call = id => ({type:'toolCall',id,name:'read',arguments:{path:id+'.txt'}})
const answer = (...content) => ({role:'assistant',stopReason:'stop',content})
const fixture = [
  {role:'user',content:'恢复主线测试'},
  answer(thought('旧思考'),words('之前的答复甲'),thought('两段之间'),words('之前的答复乙')),
  {role:'custom',customType:'async-result',display:true,attribution:'agent',content:'<system-notice>后台结果已到达</system-notice>'},
  {...answer(thought('新研究'),words('继续新研究'),call('first-probe')),stopReason:'toolUse'},
  {role:'toolResult',toolCallId:'first-probe',toolName:'read',content:'ok'},
  {...answer(thought('最新动态'),call('live-probe')),stopReason:'toolUse'},
  {role:'toolResult',toolCallId:'live-probe',toolName:'read',content:'ok'},
  answer(words('最终答复已完成'))
].map((m,i)=>({...m,timestamp:Date.now()+i*10}))
async function run(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-async-order-')),cwd=path.join(base,'project'),id=randomUUID()
  const dist=path.resolve(__dirname,'../.forge-runtime-standalone/dist-v2')
  const env={...process.env,HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,XDG_CONFIG_HOME:base,
    FORGE_DATA:path.join(base,'data'),FORGE_OMP:path.join(base,'no-omp.exe'),FORGE_SEND_DIST:dist,NODE_OPTIONS:''}
  delete env.ELECTRON_RUN_AS_NODE
  let app
  try{
    fs.mkdirSync(cwd)
    app=await require('./smoke-launch.cjs')({entry:require.resolve('./send-latency-ui-smoke.cjs'),env})
    const page=await app.firstWindow(), errors=[]
    page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(6000)
    const text='测试连接'
    await page.addInitScript(install,{base,cwd,id,file:path.join(base,id+'.jsonl'),text,reply:'连接成功',connectMs:50})
    await page.goto(pathToFileURL(path.join(dist,'index.html')).href)
    const chat=page.locator('.primary-view .oc-chat'), input=chat.locator('.oc-compose textarea:not([readonly])')
    await chat.getByText('离线历史 39',{exact:true}).waitFor()
    await input.fill(text);await input.press('Enter');await page.waitForFunction(()=>window.sendTrace.done)
    const rpc=frame=>page.evaluate(event=>window.forge.emit(event),{id,sid:id,type:'rpc',frame})
    const message=message=>rpc({type:'message_end',messageId:randomUUID(),message})
    const settle=()=>page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))))
    async function check(live){
      const panels=chat.locator('.ot-list > .ot-unit:has(> .ot-total)')
      const last=panels.last(),bar=last.locator('.ot-focus-bar')
      await chat.getByText('之前的答复乙',{exact:true}).waitFor()
      if(live){
        await chat.locator('.ot-unit[data-running=true] .ot-total .oc-tool-line').filter({hasText:'live-probe.txt'}).waitFor()
        assert.equal(await chat.locator('.ot-unit[data-running=true] .ot-total').count(),1)
      }else{
        await chat.getByText('最终答复已完成',{exact:true}).waitFor()
        if(await bar.getAttribute('aria-expanded')==='false')await bar.click()
      }
      await last.getByText('继续新研究',{exact:true}).waitFor()
      await settle()
      const data=await chat.locator('.ot-list > .ot-unit').evaluateAll(nodes=>nodes.map(n=>({key:n.dataset.unit,body:n.textContent})))
      console.log(data.slice(-7).map(row=>[row.key,row.body.slice(0,140)]))
      const order=['之前的答复甲','之前的答复乙','继续新研究',...(live?[]:['最终答复已完成'])].map(s=>data.findIndex(row=>row.body.includes(s)))
      assert(order.every((n,i)=>n>=0&&(!i||n>order[i-1])),JSON.stringify(order))
      assert.equal(new Set(data.map(n=>n.key)).size,data.length)
      const work=await last.locator('.ot-tray').textContent()
      assert(!work.includes('旧思考') && !work.includes('两段之间'))
      assert(work.indexOf('first-probe.txt')>work.indexOf('继续新研究') && work.indexOf('live-probe.txt')>work.indexOf('first-probe.txt'))
      if(live)assert.equal(data.length-1,order.at(-1),'a stale message followed the running work')
    }
    await rpc({type:'agent_start'})
    for(const m of fixture.slice(0,2))await message(m)
    await settle()
    await rpc({type:'agent_end',isTerminal:false,awaitingAsyncWork:true})
    // Match a background result arriving after the earlier reading interval.
    await chat.locator('.oc-thinking > div').filter({hasText:'旧思考'}).waitFor({state:'hidden',timeout:8000})
    await rpc({type:'agent_start'})
    for(const m of fixture.slice(2,6))await message(m)
    await rpc({type:'tool_execution_start',toolCallId:'live-probe',toolName:'read',args:{path:'live-probe.txt'}})
    await check(true)
    await rpc({type:'tool_execution_end',toolCallId:'live-probe',toolName:'read',result:{content:'ok'}})
    for(const m of fixture.slice(6))await message(m)
    await rpc({type:'session_settled'})
    await check(false)
    await page.addInitScript(messages=>{
      const adapt=forge=>{
        const call=forge.call
        forge.call=async(method,args)=>{
          const out=await call(method,args)
          if(method==='offlineHistory')out.messages.push(...messages)
          return out
        }
        return forge
      }
      if(window.forge)adapt(window.forge)
      else Object.defineProperty(window,'forge',{configurable:true,set(v){Object.defineProperty(window,'forge',{value:adapt(v),configurable:true,writable:true})}})
    },fixture)
    await page.reload();await check(false)
    assert.deepEqual(errors,[]);assert.deepEqual(await page.evaluate(()=>window.sendTrace.errors),[])
    console.log('Async wake order OK: live tail, settled reply, reopened history')
  }finally{
    if(app)await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:150})
  }
}
run().catch(e=>{console.error(e);process.exitCode=1})
