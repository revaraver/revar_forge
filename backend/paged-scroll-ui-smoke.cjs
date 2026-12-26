'use strict'
// node backend/paged-scroll-ui-smoke.cjs   (optional FORGE_SEND_DIST)
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const {pathToFileURL}=require('node:url')
const {install}=require('./send-latency-ui-smoke.cjs')

function transcript(){
  // 600 conversational messages plus journal markers. Each older page has
  // 48 turns. The short initial page makes its true upper edge easy to reach.
  const messages=[],rows=[],starts=[]
  let timestamp=Date.now()-700000
  for(let n=1;n<=300;n++){
    const first=(n-1)%48===0
    if(first)starts.push(messages.length)
    messages.push({role:'user',content:`历史提问 ${n}`,timestamp:timestamp+=1000})
    const text=n===49?'## 早期分页标题\n\n历史回复 49':`历史回复 ${n}`
    messages.push({role:'assistant',stopReason:'stop',content:[{type:'text',text}],timestamp:timestamp+=1000})
    if(first){
      const id=`after-${n}`,summary=`第 ${n} 轮后的压缩摘要`,anchor=timestamp
      messages.push({role:'compactionSummary',id,summary,timestamp:timestamp+=1000})
      // RPC counts are relative to the compressed context, unlike journal indices.
      rows.push({id,summary,anchor,at:2,status:'done',ended:timestamp})
    }
  }
  return {messages,rows,starts,token:randomUUID()}
}

function installPages({messages,rows,starts,token}){
  const trace=window.paging={requests:[],hold:!sessionStorage.getItem('restorePaged')}
  const fail=message=>{window.sendTrace.errors.push(message);throw Error(message)}
  const native=rows.map(({id,summary,ended})=>({id:'native-'+id,status:'done',summary,ended}))
  if (sessionStorage.getItem('shortPaged')) starts.push(messages.length-2)
  let cursor=starts.at(-1)
  function adapt(forge){
    const call=forge.call
    forge.call=async(method,args)=>{
      if(method==='compactions')return structuredClone({rows,native})
      if(method==='releaseHistory')return
      if(method==='historyPage'){
        const restoring=sessionStorage.getItem('restorePaged')
        if(args.token!==token || (!restoring && args.before!==cursor) || args.before>cursor || !args.before || trace.release)fail(`Invalid page request ${JSON.stringify(args)}`)
        const before=args.before,from=starts.findLast(i=>i<before && (!restoring || i<=Math.max(0,before-96)))
        trace.requests.push(before)
        // Pause IPC, not rendering, so the test can measure the last old frame.
        if(trace.hold)await new Promise(resolve=>{trace.release=resolve})
        delete trace.release
        cursor=from
        return {from,messages:structuredClone(messages.slice(from,before))}
      }
      const result=await call(method,args)
      if(method==='offlineHistory'){
        result.historyPage={token,before:cursor}
        result.messages=messages.map((m,i)=>{
          if(i>=cursor || m.role==='compactionSummary')return structuredClone(m)
          const stub={role:m.role,timestamp:m.timestamp,hidden:true,deferred:true}
          if(m.role==='user')return {...stub,turn:true,content:m.content}
          const content=m.content[0].text
          if(content.startsWith('## '))stub.headings=[{block:0,heading:0,text:content.split('\n')[0].slice(3)}]
          return {...stub,calls:[],content:content.slice(0,170)}
        })
      }
      return result
    }
    return forge
  }
  // Playwright does not guarantee the relative order of init scripts.
  if(window.forge)adapt(window.forge)
  else Object.defineProperty(window,'forge',{configurable:true,set(value){
    Object.defineProperty(window,'forge',{value:adapt(value),configurable:true,writable:true})
  }})
}

const settle=page=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))))
async function visible(locator){
  await locator.waitFor({state:'visible'})
  const hit=await locator.evaluate(el=>{
    const r=el.getBoundingClientRect()
    return el.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
      el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))
  })
  assert(hit,`Clipped or obscured: ${locator}`)
}

// Only send negative wheel deltas. A virtual window can recenter many times
// before the next IPC boundary, including when the scrollbar already reads 0.
async function wheelToEdge(page,scroll,first){
  const box=await scroll.boundingBox()
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2)
  for(let step=0;step<60;step++){
    await page.mouse.wheel(0,-10000)
    await settle(page)
    if(await scroll.evaluate((s,first)=>s.scrollTop<=1 && (first?
      !!s.querySelector('[data-unit="m:0"]'):!!window.paging.release),first))return
  }
  assert.fail(`Pure upward scrolling stalled: ${JSON.stringify(await scroll.evaluate(s=>({
    top:s.scrollTop,first:s.querySelector('.ot-unit')?.dataset.unit,requests:window.paging.requests
  })))}`)
}

async function checkEdge(scroll,start,row){
  // Inspect the actual first mounted rows, not just the bottom viewport where
  // virtualization could have hidden a whole stack of misplaced summaries.
  const keys=await scroll.locator('.ot-list > .ot-unit').evaluateAll(nodes=>nodes.map(n=>n.dataset.unit))
  assert.deepEqual(keys.filter(k=>k.startsWith('c:')),[`c:${row.id}`],`Unexpected compression stack at ${start}`)
  assert.deepEqual(keys.slice(0,4),[`m:${start}`,`m:${start+1}`,`c:${row.id}`,`m:${start+3}`])
  await visible(scroll.locator(`[data-unit="c:${row.id}"] .occ-head`))
}

async function anchors(scroll,start){
  return scroll.evaluate((s,start)=>{
    const view=s.getBoundingClientRect()
    return [start,start+1].map(i=>{
      const el=s.querySelector(`[data-unit="m:${i}"] .oc-body`)
      if(!el)throw Error(`Lost reading anchor m:${i}`)
      const rect=el.getBoundingClientRect()
      if(!rect.width || !rect.height || rect.top<view.top-1 || rect.bottom>view.bottom+1 || !el.checkVisibility({opacityProperty:true,visibilityProperty:true}))
        throw Error(`Reading anchor m:${i} left the viewport`)
      return rect.top-view.top
    })
  },start)
}

async function unloadedMarkers(page,scroll,{starts,rows}){
  await wheelToEdge(page,scroll,false)
  // No older response has crossed IPC yet, even at scrollTop zero.
  assert.deepEqual(await page.evaluate(()=>window.paging.requests),[starts.at(-1)])
  await checkEdge(scroll,starts.at(-1),rows.at(-1))
}

async function scrollHistory(page,scroll,{starts,rows}){
  for(let i=starts.length-1;i>=0;i--){
    const start=starts[i]
    await wheelToEdge(page,scroll,i===0)
    if(i<starts.length-1)await checkEdge(scroll,start,rows[i])
    if(!i)break
    assert.deepEqual(await page.evaluate(()=>window.paging.requests),starts.slice(i).reverse())
    const before=await anchors(scroll,start)
    await page.evaluate(()=>window.paging.release())
    await scroll.getByText('正在读取历史…',{exact:true}).waitFor({state:'hidden'})
    await settle(page)
    const after=await anchors(scroll,start)
    before.forEach((y,j)=>assert(Math.abs(y-after[j])<=1,`m:${start+j} moved ${y} -> ${after[j]} px after prepend`))
  }
  await visible(scroll.locator('.oc-user').getByText('历史提问 1',{exact:true}))
  assert.equal(await scroll.getByText(/更早的对话已隐藏/).count(),0)
}

async function fitsViewport(page,scroll){
  assert(await scroll.evaluate(s=>s.scrollHeight<=s.clientHeight))
  await visible(scroll.getByText(/更早的对话已隐藏/))
  const y=(await scroll.getByText('历史提问 300',{exact:true}).boundingBox()).y
  await wheelToEdge(page,scroll,false)
  await page.evaluate(()=>window.paging.release())
  await settle(page)
  const after=(await scroll.getByText('历史提问 300',{exact:true}).boundingBox()).y
  assert(Math.abs(y-after)<=1,`short history moved ${y} -> ${after}`)
  await visible(scroll.getByText('历史回复 300',{exact:true}))
  assert(await scroll.evaluate(s=>s.scrollTop>0))
}

async function outline(page,scroll,{starts}){
  await page.evaluate(()=>{window.paging.hold=false})
  const open=page.locator('button[title="对话目录"]:visible'),panel=page.locator('.ot-directory')
  await open.click()
  const question=panel.locator('.ot-entry:not(.ot-heading) .ot-destination[title="历史提问 1"]')
  const heading=panel.locator('.ot-heading .ot-destination[title="早期分页标题"]')
  await visible(question)
  await heading.waitFor()
  assert.deepEqual(await page.evaluate(()=>window.paging.requests),[])
  assert.equal(await panel.locator('.ot-entry:not(.ot-heading)').count(),300)
  await question.click()
  await panel.waitFor({state:'hidden'})
  await settle(page)
  await visible(scroll.locator('[data-unit="m:0"] .oc-user').getByText('历史提问 1',{exact:true}))
  assert.deepEqual(await page.evaluate(()=>window.paging.requests),starts.slice(1).reverse())
  await open.click()
  await panel.locator('input').fill('早期分页标题')
  await visible(heading)
  await heading.click()
  await panel.waitFor({state:'hidden'})
  await settle(page)
  await visible(scroll.locator('h2[data-outline-hit]').filter({hasText:'早期分页标题'}))
  const title=scroll.getByRole('heading',{name:'早期分页标题'})
  const y=(await title.boundingBox()).y
  await page.evaluate(()=>sessionStorage.setItem('restorePaged','1'))
  await page.reload()
  await title.waitFor()
  await settle(page)
  await visible(title)
  assert(Math.abs((await title.boundingBox()).y-y)<=1,'reload lost the reading position')
  assert.equal(await page.evaluate(()=>window.paging.requests.length),1,'reload should seek to the saved page')
}

async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-paged-scroll-'))
  const cwd=path.join(base,'project'),id=randomUUID(),data=transcript()
  const dist=path.resolve(process.env.FORGE_SEND_DIST || path.join(__dirname,'../.forge-runtime-standalone/dist-v2'))
  const env={...process.env,HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,XDG_CONFIG_HOME:base,
    FORGE_DATA:path.join(base,'data'),FORGE_OMP:path.join(base,'no-omp.exe'),FORGE_SEND_DIST:dist,NODE_OPTIONS:''}
  delete env.ELECTRON_RUN_AS_NODE
  let app
  try{
    fs.mkdirSync(cwd)
    app=await require('./smoke-launch.cjs')({entry:require.resolve('./send-latency-ui-smoke.cjs'),env})
    const page=await app.firstWindow(),errors=[],failures=[]
    page.setDefaultTimeout(6500)
    page.on('pageerror',error=>errors.push(error.message))
    page.on('console',msg=>{if(msg.type()==='error')errors.push(msg.text())})
    await page.addInitScript(install,{base,cwd,id,file:path.join(base,id+'.jsonl'),text:'未发送',reply:'未回复',connectMs:100,preserveScroll:true})
    await page.addInitScript(installPages,data)
    const scroll=page.locator('.primary-view .oc-chat .oc-scroll')
    for(const run of [unloadedMarkers,scrollHistory,fitsViewport,outline]){
      try{
        if(run===unloadedMarkers)await page.goto(pathToFileURL(path.join(dist,'index.html')).href)
        else {
          await page.evaluate(short=>{
            document.querySelector('.primary-view .oc-jump')?.click()
            if(short)sessionStorage.setItem('shortPaged','1')
            else sessionStorage.removeItem('shortPaged')
          },run===fitsViewport)
          await settle(page)
          await page.reload()
        }
        const last=scroll.getByText('历史回复 300',{exact:true})
        await last.waitFor()
        await settle(page)
        await visible(last)
        assert.equal(await scroll.locator('[data-unit="m:0"]').count(),0)
        assert.deepEqual(await page.evaluate(()=>window.paging.requests),[])
        await run(page,scroll,data)
        await settle(page)
        assert.deepEqual(await page.evaluate(()=>window.sendTrace.errors),[])
        console.log(`${run.name} passed`)
      }catch(error){console.error(error.stack);failures.push(new Error(run.name,{cause:error}))}
    }
    assert.deepEqual(errors,[])
    if(failures.length)throw new AggregateError(failures,'Paged history UI smoke failed')
  }finally{
    if(app)await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:150})
  }
}
test().catch(error=>{console.error(error);process.exitCode=1})
