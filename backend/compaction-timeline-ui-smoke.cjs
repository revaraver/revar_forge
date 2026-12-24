'use strict'
// Installed renderer, hidden Electron host and synthetic frames. No broker or model.
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const {pathToFileURL}=require('node:url')
const {install}=require('./send-latency-ui-smoke.cjs')
async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-compression-'))
  const cwd=path.join(base,'project'),id=randomUUID(),text='测试连接'
  const dist=path.resolve(__dirname,'../.forge-runtime-standalone/dist-v2')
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
    async function tool(name){
      await message({role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:name,name:'read',arguments:{path:name+'.txt'}}]})
      await message({role:'toolResult',toolCallId:name,toolName:'read',content:[{type:'text',text:name+' result'}]})
    }
    await rpc({type:'agent_start'})
    await message({role:'user',content:'测试同轮压缩'})
    await tool('before')
    const record={id:'sample',status:'running',kind:'auto',started:now,anchor:now,at:2,tokensBefore:90000}
    const publish=patch=>emit({type:'compaction',record:{...record,...patch}})
    await rpc({type:'auto_compaction_start'})
    await publish({stage:'summarizing'})
    const card=chat.locator('.oc-compression'),head=card.locator('.occ-head')
    await card.getByText('生成摘要').waitFor()
    assert.equal(await chat.locator('.oc-status').count(),0)
    const summary=Array.from({length:80},(_,i)=>`独立摘要内容 ${i+1}`).join('\n')
    await publish({status:'done',ended:++now,summary})
    await rpc({type:'auto_compaction_end'})
    await card.locator('[aria-expanded=false]').waitFor()
    const settle=()=>page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>r())))))
    async function expandBelow(button){
      await settle()
      const before=await button.boundingBox()
      await button.click()
      const body=button.locator('..').locator('.occ-summary')
      await body.waitFor()
      await settle()
      const after=await button.boundingBox(),content=await body.boundingBox()
      console.log('Header Y before/after, summary Y',before.y,after.y,content.y)
      assert(Math.abs(after.y-before.y)<=1,'expansion shifted the compression header')
      assert(content.y>=after.y+after.height-1)
      assert.equal(await body.evaluate(el=>el.scrollTop),0)
    }
    await expandBelow(head)
    await rpc({type:'agent_start'})
    await message({role:'assistant',content:[{type:'thinking',summary:true,thinking:'后续公开思考'}]})
    await chat.locator('[data-unit="c:sample"] ~ .ot-unit .oc-thinking').waitFor()
    await tool('after')
    await publish({status:'done',ended:now,tokensAfter:22000})
    const after=chat.locator('[data-unit="c:sample"] ~ .ot-unit .ot-total')
    await after.locator('.oc-tool-line').filter({hasText:'after.txt'}).waitFor()
    await after.getByText('后续公开思考',{exact:true}).waitFor()
    assert.equal(await card.count(),1)
    assert.equal(await card.locator('.occ-summary').innerText(),summary)
    assert.equal(await head.getAttribute('aria-expanded'),'true')
    await head.click()
    const files=Array.from({length:8},(_,i)=>({type:'toolCall',name:'write',id:'w'+i,arguments:{path:`src/sample${i}.js`,content:'one\ntwo'}}))
    await message({role:'assistant',stopReason:'toolUse',content:files})
    for(const file of files)await message({role:'toolResult',toolName:file.name,toolCallId:file.id,content:'ok'})
    await message({role:'assistant',content:[{type:'text',text:'压缩后最终回复'}],stopReason:'stop'})
    await rpc({type:'session_settled'})
    await chat.getByText('压缩后最终回复',{exact:true}).waitFor()
    const changes=chat.locator('.ot-changes-card')
    const assertCollapsed=async count=>{
      await changes.getByText(`${count} 个文件已更改`,{exact:true}).waitFor()
      assert.equal(await changes.locator('.ot-changes-toggle').getAttribute('aria-expanded'),'false')
      assert.equal(await changes.locator('.ot-changes-file').count(),0)
      assert.equal(await changes.locator('.ot-changes-head .or-add').innerText(),`+${2*count}`)
      assert(await changes.getByRole('button',{name:'审查'}).isEnabled())
    }
    await assertCollapsed(8)
    await changes.locator('.ot-changes-caret').click()
    assert.equal(await changes.locator('.ot-changes-file').count(),8)
    await changes.locator('.ot-changes-toggle').click()
    await assertCollapsed(8)
    await expandBelow(head)
    assert.equal(await chat.locator('.ot-total').count(),2)
    await chat.getByRole('button',{name:'压缩前的操作'}).click()
    await chat.locator('.ot-total').first().getByText('before.txt',{exact:true}).first().waitFor()
    assert(!/after\.txt/.test(await chat.locator('.ot-total').first().innerText()))
    assert.deepEqual(errors,[])
    assert.deepEqual(await page.evaluate(()=>window.sendTrace.errors),[])
    console.log('Compression UI: progress, clickable summary, later thought and tool below, metrics update, settlement and independent panels passed')
    // Reload a persisted conversation. Both summaries have a short RPC count,
    // but their actual markers sit between separate tools late in the history.
    await page.addInitScript(()=>{
      const adapt=forge=>{
        const call=forge.call
        const rows=['first','second'].map((id,i)=>({id,status:'done',summary:'历史摘要 '+id,at:2,ended:10000+5000*i}))
        forge.call=async(method,args)=>{
          if(method==='compactions')return {rows,native:rows.map(r=>({...r,id:'native-'+r.id,at:undefined}))}
          const result=await call(method,args)
          if(method==='offlineHistory'){
            const tool=id=>({role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id,name:'read',arguments:{path:id+'.txt'}}]})
            result.messages.push({role:'user',content:'历史压缩测试'},...rows.flatMap(r=>[tool(r.id),
              {role:'compactionSummary',id:r.id,summary:r.summary,timestamp:r.ended}]),tool('third'),
              {role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'persisted',name:'write',arguments:{path:'test.js',content:'a\nb'}}]},
              {role:'toolResult',toolName:'write',toolCallId:'persisted',content:'ok'},
              {role:'assistant',content:[{type:'text',text:'恢复后的最终回答'}],stopReason:'stop'})
          }
          return result
        }
        return forge
      }
      if(window.forge)adapt(window.forge)
      else Object.defineProperty(window,'forge',{configurable:true,set(value){Object.defineProperty(window,'forge',{value:adapt(value),configurable:true,writable:true})}})
    })
    await page.reload()
    await chat.getByText('恢复后的最终回答',{exact:true}).waitFor()
    await assertCollapsed(1)
    await chat.locator('[data-unit="c:first"] ~ [data-unit="c:second"]').waitFor()
    assert.equal(await head.count(),2)
    assert.equal(await chat.locator('.ot-total').count(),3)
    for(const button of await head.all())await button.click()
    assert.deepEqual(await card.locator('.occ-summary').allInnerTexts(),['历史摘要 first','历史摘要 second'])
    await head.first().click()
    assert.equal(await head.last().getAttribute('aria-expanded'),'true')
    assert.deepEqual(errors,[])
    assert.deepEqual(await page.evaluate(()=>window.sendTrace.errors),[])
    console.log('Reloaded renderer: both summaries retained in order with independent toggles')
  }finally{
    if(app)await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:150})
  }
}
test().catch(error=>{console.error(error);process.exitCode=1})
