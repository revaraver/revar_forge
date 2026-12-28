'use strict'
// Installed renderer, hidden Electron host and synthetic frames. No broker or model.
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const {pathToFileURL}=require('node:url')
const {install}=require('./send-latency-ui-smoke.cjs')

async function exerciseContext(page,chat,id,emit,settle){
  const first=chat.locator('[data-unit="c:first"] .oc-compression')
  const second=chat.locator('[data-unit="c:second"] .oc-compression')
  const tab=(card,text)=>card.locator('.occ-tabs button').filter({hasText:text})
  const calls=()=>page.evaluate(()=>window.contextTrace.calls)
  const request=name=>({id,sid:id,entryId:'entry-'+name,firstKeptEntryId:'kept-'+name})
  await first.locator('.occ-head').click()
  for(const card of [first,second]){
    assert.equal(await tab(card,'压缩摘要').getAttribute('aria-pressed'),'true')
    assert.equal(await card.locator('.occ-context').count(),0)
  }
  assert.deepEqual(await calls(),[],'Opening summaries must not fetch request payloads')
  const secondSummary=await second.locator('.occ-summary').innerText()
  const expectedCalls=[]
  async function delayedOpen(card,name,outcome){
    const full=tab(card,'完整上下文'),summary=tab(card,'压缩摘要')
    await full.scrollIntoViewIfNeeded()
    await card.evaluate(el=>{
      const trace=window.contextTrace
      trace.gate=new Promise(resolve=>{trace.release=resolve})
      // Record each committed view, including a loading or blank view between two Playwright calls.
      const original=el.querySelector('.occ-summary')
      const offset=node=>node.getBoundingClientRect().top-el.querySelector('.occ-tabs').getBoundingClientRect().top
      const text=original.innerText,height=original.clientHeight,top=offset(original)
      trace.views=[]
      function record(){
        const visible=selector=>{
          const node=el.querySelector(selector)
          return node?.clientHeight && getComputedStyle(node).visibility==='visible' ? node : null
        }
        const body=visible('.occ-summary'),context=visible('.occ-context')
        let view='blank'
        if(context && body)view='overlap'
        else if(body)view=body.innerText===text && body.clientHeight===height && Math.abs(offset(body)-top)<=1 ? 'summary' : 'shifted summary'
        else if(context?.innerText.trim())view=context.dataset.state
        if(trace.views.at(-1)!==view)trace.views.push(view)
      }
      trace.observer=new MutationObserver(record)
      trace.observer.observe(el,{childList:true,subtree:true,attributes:true,characterData:true})
      record()
    })
    await full.click()
    expectedCalls.push(request(name))
    await page.waitForFunction(count=>window.contextTrace.calls.length>=count,expectedCalls.length)
    await settle()
    assert.deepEqual(await calls(),expectedCalls)
    assert.equal(await full.getAttribute('aria-busy'),'true')
    assert.deepEqual(await page.evaluate(()=>window.contextTrace.views),['summary'])
    if(outcome==='cancel')await summary.click()
    await page.evaluate(()=>{
      const trace=window.contextTrace
      trace.release()
      trace.gate=null
    })
    if(outcome!=='cancel')await card.locator(`.occ-context[data-state="${outcome}"]`).waitFor()
    await settle()
    const views=await page.evaluate(()=>{
      window.contextTrace.observer.disconnect()
      return window.contextTrace.views
    })
    assert.deepEqual(views,outcome==='cancel'?['summary']:['summary',outcome])
    assert.notEqual(await full.getAttribute('aria-busy'),'true')
    assert.equal(await summary.getAttribute('aria-pressed'),String(outcome==='cancel'))
    assert.equal(await full.getAttribute('aria-pressed'),String(outcome!=='cancel'))
  }
  await delayedOpen(first,'first','cancel')
  // Start the empty-state case with a fresh panel, independent of the cancelled response.
  await first.locator('.occ-head').click()
  await first.locator('.occ-head').click()
  await delayedOpen(first,'first','empty')
  const missing=first.locator('.occ-context[data-state="empty"]')
  await missing.getByRole('status').filter({hasText:'暂无请求快照'}).waitFor()
  assert.equal(await second.locator('.occ-summary').innerText(),secondSummary)

  const sample=String.raw`从 D:\notes\new\ferry.txt 读取时刻表。
按原样保留代码 const rows = text.split("\n");`
  const excerpts=[]
  for(let turn=1;turn<=110;turn++){
    const text=turn===1?sample:turn===12?'请保留码头原来的名称〔省略〕':`请核对第 ${turn} 条航线的首末班时间。`
    excerpts.push(`[#${turn} 用户] ${text}\n`)
    if([1,3,12,110].includes(turn))excerpts.push(`[#${turn} 助手] 已记录第 ${turn} 轮的要求。\n`)
  }
  const summary='## P0 长期硬约束与未完成目标\n沿用地图中的地名。\n'+
    '<historical_excerpts>\n历史原话摘录，仅供理解上下文。\n'+excerpts.join('')+
    '</historical_excerpts>\n摘录结束。按用户最新明确决定继续当前未完成的任务。'
  const recent='现在请补齐渡轮时刻表。\n'+sample
  const reply='已核对首班时间。\n末班时间待确认。'
  const payload={instructions:'使用中文回答，注明数据来源。',
    input:[{role:'user',content:summary},{role:'user',content:[{type:'input_text',text:recent}]},
      {role:'assistant',content:[{type:'output_text',text:reply}]}],
    tools:[{type:'function',name:'read',description:'读取文件\r\n保留路径 D:\\routes\\\r保留字面量 \\r\\n\n制表符\t结束',parameters:{type:'object',properties:{path:{type:'string',example:'x'.repeat(180)}}}}]}
  const raw=JSON.stringify(payload,null,2)
  // Mark actual line breaks before serialization so literal backslashes are escaped by JSON itself.
  const displayed=JSON.stringify(payload,(_,value)=>typeof value==='string'?value.replace(/\r\n?|\n/g,'<br>'):value,2).replaceAll('<br>','\n')
  async function provideSnapshot(name){
    const {entryId,firstKeptEntryId}=request(name)
    await page.evaluate(snapshot=>{window.contextTrace.snapshot=snapshot},{entryId,firstKeptEntryId,capturedAt:Date.now(),
      model:'gpt-5',provider:'openai',api:'openai-responses',payload,counts:{total:3290,system:15,tools:80,messages:[3125,52,18],history:3040,summary:85}})
  }
  await provideSnapshot('second')
  await delayedOpen(second,'second','ready')
  const context=second.locator('.occ-context[data-state="ready"]')
  assert(await missing.isVisible(),'A snapshot for another entry changed the first card')
  assert(!await second.locator('.occ-summary').isVisible())

  const mode=text=>context.locator('.occ-modes button').filter({hasText:text})
  const items=context.locator('.occ-item')
  const toggle=title=>context.locator('.occ-item > .occ-row .occ-disclosure').filter({hasText:title})
  const group=title=>context.locator('.occ-group').filter({has:page.locator('.occ-row .occ-disclosure').filter({hasText:title})})
  const header=scope=>scope.locator(':scope > .occ-row .occ-disclosure')
  const bodies=scope=>scope.locator('.occ-item > .occ-text:visible')
  const search=context.locator('.occ-search input[type="search"]')
  const copied=()=>page.evaluate(()=>window.contextTrace.copied.at(-1))
  const history=group('历史原话摘录'),conversation=group('近期保留对话')
  const historyShot=process.env.FORGE_CONTEXT_SCREENSHOT,orderShot=process.env.FORGE_CONTEXT_ORDER_SCREENSHOT
  async function capture(file){
    if(!file)return
    await page.setViewportSize({width:1440,height:1400})
    await page.mouse.move(0,0)
    await second.evaluate(async el=>{await document.fonts.ready;el.scrollIntoView({block:'center'})})
    await settle()
    await second.screenshot({path:file,animations:'disabled'})
  }
  async function checkNarrow(){
    await settle()
    const layout=await second.evaluate(card=>{
      const {left,right,width}=card.getBoundingClientRect()
      const nodes=[card,...card.querySelectorAll('.occ-body,.occ-context,.occ-toolbar,.occ-modes,.occ-list,.occ-text,.occ-row,.occ-item,.occ-group,button,input')]
      const clipped=nodes.filter(el=>{
        const r=el.getBoundingClientRect()
        return r.width && (r.left<left-1 || r.right>right+1 || el.scrollWidth>el.clientWidth+1)
      }).map(el=>[el.className,el.clientWidth,el.scrollWidth])
      return {width,clipped}
    })
    assert(layout.width>0 && layout.width<500,`Expected a narrow card, got ${layout.width}px`)
    assert.deepEqual(layout.clipped,[])
  }
  assert.deepEqual(await context.locator('.occ-modes button').allTextContents(),['分类查看','原始顺序'])
  assert.equal(await mode('分类查看').getAttribute('aria-pressed'),'true')
  assert.equal(await context.locator('.occ-list .occ-text:visible').count(),0)
  assert.match(await header(history).innerText(),/用户 110 条 · 助手 4 条/)
  await toggle('系统与开发者指令').click()
  assert.equal(await bodies(context).innerText(),payload.instructions)
  await toggle('系统与开发者指令').click()
  const memory=group('压缩与长期记忆')
  await header(memory).click()
  assert((await memory.locator('.occ-item').filter({hasText:'P0 长期硬约束'}).locator('.occ-text').textContent()).includes('沿用地图中的地名。'))
  assert((await memory.locator('.occ-item').filter({hasText:'摘录说明'}).locator('.occ-text').textContent()).includes('<historical_excerpts>'))
  await header(memory).click()

  await header(history).click()
  const rows=history.locator('.occ-item')
  const titles=await rows.locator('.occ-disclosure').allTextContents()
  const texts=await bodies(history).allTextContents()
  assert.equal(texts.length,114,'One click must show every excerpt')
  for(const [i,excerpt] of excerpts.entries()){
    const [,title,body]=excerpt.match(/^\[(#\d+ (?:用户|助手))\] (.*)$/s)
    assert(titles[i].includes(title),`Wrong turn or role for excerpt ${i}`)
    assert.equal(texts[i].trimEnd(),body.trimEnd(),`Missing, repeated or reordered excerpt ${title}`)
  }
  const firstRow=rows.first()
  for(const node of [header(history).locator('span').first(),header(firstRow).locator('span').first(),firstRow.locator('.occ-text')]){
    assert.equal(await node.evaluate(el=>getComputedStyle(el).fontSize),'12px')
  }
  assert(await firstRow.evaluate(item=>{
    const controls=['.occ-disclosure','.occ-locate','.occ-copy'].map(s=>item.querySelector(s).getBoundingClientRect())
    return Math.max(...controls.map(r=>r.top))<Math.min(...controls.map(r=>r.bottom))
  }),'Excerpt title, locate and copy controls should share a line')
  await capture(historyShot)
  await header(firstRow).click()
  assert.equal(await bodies(history).count(),113)
  assert(!await firstRow.locator('.occ-text').isVisible())
  await header(firstRow).click()
  const batch=history.locator('.occ-batch')
  await batch.click()
  assert.equal(await bodies(history).count(),0)
  await batch.click()
  assert.equal(await bodies(history).count(),114)
  await header(history).click()
  await header(conversation).click()
  assert.deepEqual(await bodies(conversation).allInnerTexts(),[recent,reply])
  assert.deepEqual((await conversation.locator('.occ-item .occ-disclosure').allTextContents()).map(s=>s.match(/用户|助手/)?.[0]),['用户','助手'])
  await conversation.locator('.occ-item .occ-copy').first().click()
  assert.equal(await copied(),recent)
  await header(conversation).click()

  await mode('原始顺序').click()
  const list=context.locator('.occ-list'),order=list.locator(':scope > .occ-text')
  assert.equal(await list.locator(':scope > *').count(),1)
  assert.equal(await list.locator('.occ-row,.occ-item,.occ-disclosure,.occ-copy,button').count(),0)
  assert.equal(await order.innerText(),displayed)
  await list.evaluate(el=>el.scrollTop=0)
  await capture(orderShot)
  await page.setViewportSize({width:640,height:1100})
  await checkNarrow()
  await search.fill('"output_text"')
  const orderedHit=order.locator('mark')
  await orderedHit.waitFor()
  assert.equal(await orderedHit.innerText(),'"output_text"')
  assert.equal(await order.innerText(),displayed,'Search must preserve the whole request')
  await context.locator('.occ-toolbar .occ-copy').click()
  const clipboard=await copied()
  assert.equal(clipboard,raw)
  assert.deepEqual(JSON.parse(clipboard),payload)
  await checkNarrow()
  await search.fill('没有这条航线')
  await list.getByRole('status').filter({hasText:'没有匹配项'}).waitFor()
  await search.fill('')
  await order.waitFor()
  assert.equal(await order.innerText(),displayed)

  await mode('分类查看').click()
  await search.fill('时刻表')
  await context.locator('mark').first().waitFor()
  await search.fill('')
  await context.locator('mark').first().waitFor({state:'detached'})
  await toggle('工具定义').click()
  assert.deepEqual(JSON.parse(await bodies(context).textContent()),payload.tools[0])
  await header(history).click()
  await checkNarrow()
  await header(history).click()
  await tab(second,'压缩摘要').click()
  assert.equal(await second.locator('.occ-summary').innerText(),secondSummary)
  assert(!await context.isVisible())
  assert(await missing.isVisible())

  await tab(second,'完整上下文').click()
  await settle()
  assert.deepEqual(await calls(),expectedCalls,'Reopening the loaded viewer must not fetch again')
  assert.equal(await mode('分类查看').getAttribute('aria-pressed'),'true')
  assert.equal(await toggle('工具定义').getAttribute('aria-expanded'),'true')
  assert.deepEqual(JSON.parse(await bodies(context).textContent()),payload.tools[0])
  await search.fill('码头')
  const hit=items.filter({hasText:'#12 用户'})
  await hit.locator('mark').waitFor()
  assert.equal(await items.count(),1,'Search must isolate the matching excerpt')
  assert.equal(await hit.locator('mark').textContent(),'码头')
  await tab(second,'压缩摘要').click()
  await tab(second,'完整上下文').click()
  await settle()
  assert.deepEqual(await calls(),expectedCalls)
  assert.equal(await search.inputValue(),'码头')
  assert(await hit.locator('mark').isVisible())
  const {entryId,firstKeptEntryId}=request('first')
  await page.evaluate(entryId=>{window.contextTrace.snapshot={entryId,reconstructed:true,summary:'旧摘要',excerpt:'旧摘录'}},entryId)
  await emit({type:'compactionContext',entryId,firstKeptEntryId})
  const rebuilt=first.locator('.occ-context[data-state="reconstructed"] .occ-text')
  await rebuilt.waitFor()
  assert.equal(await rebuilt.textContent(),'旧摘要\n\n旧摘录')
  expectedCalls.push(request('first'))
  await provideSnapshot('first')
  await emit({type:'compactionContext',entryId,firstKeptEntryId})
  await first.locator('.occ-context[data-state="ready"] .occ-list').waitFor()
  assert.deepEqual(await calls(),[...expectedCalls,request('first')])
  assert(await hit.locator('mark').isVisible(),'A notification for the other card reset the search')
  await hit.locator('.occ-copy').click()
  assert.equal(await copied(),excerpts.find(s=>s.startsWith('[#12 用户]')))
  // Copy all still includes the full request in its original field order under a filter.
  await context.locator('.occ-toolbar .occ-copy').click()
  assert.equal(await copied(),raw)
  await hit.getByRole('button',{name:'定位第 12 轮'}).click()
  // The offline fixture alternates user and assistant starting at index zero.
  await chat.locator('.ot-question[data-located]').getByText('离线历史 22',{exact:true}).waitFor()
  console.log('Compression context: delayed and cached tabs, snapshot notification, 114 excerpts, ordered JSON, categories, copy, search, turn navigation and narrow layout passed')
}

async function exerciseManualPreview(page,chat,emit,settle){
  const entryId='entry-manual',firstKeptEntryId='kept-manual'
  const record={id:'manual',kind:'manual',status:'done',ended:Date.now(),summary:'手动压缩摘要',firstKeptEntryId}
  const card=chat.locator('[data-unit="c:manual"] .oc-compression')
  const payload={system:'本地系统指令',tools:[{name:'read'}],messages:[
    {role:'compactionSummary',summary:record.summary},{role:'user',content:'压缩后保留的提问'}]}
  const snapshot={entryId,firstKeptEntryId,capturedAt:Date.now(),preview:true,payload}
  const provide=value=>page.evaluate(value=>{window.contextTrace.snapshot=value},value)
  await chat.locator('.ot-scroll').evaluate(el=>{el.scrollTop=el.scrollHeight})
  await settle()
  await emit({type:'compaction',record})
  await card.locator('.occ-head').click()
  const full=card.getByRole('button',{name:'完整上下文'})
  await full.click()
  await card.locator('.occ-context[data-state="empty"]').waitFor()
  // The native ID can arrive after completion, even after the user opened the card.
  await provide(snapshot)
  await emit({type:'compaction',record:{...record,nativeEntryId:entryId}})
  const preview=card.locator('.occ-context[data-state="preview"]')
  await preview.waitFor()
  assert.match(await preview.innerText(),/压缩后本地预览 · 未发送/)
  assert.match(await preview.innerText(),/下一次真实请求会自动替换/)
  assert.doesNotMatch(await preview.innerText(),/首次主模型请求|FOMP 发送前捕获/)
  await preview.getByRole('button',{name:/近期保留对话/}).click()
  assert.equal(await preview.locator('.occ-item .occ-text').innerText(),'压缩后保留的提问')
  await preview.getByRole('button',{name:'原始顺序'}).click()
  assert.deepEqual(JSON.parse(await preview.locator('.occ-list .occ-text').textContent()),payload)
  await preview.getByRole('searchbox').fill('提问')
  await preview.locator('mark').waitFor()
  const actual={instructions:'实际系统指令',input:[{role:'user',content:'下一轮提问'}]}
  await provide({entryId,firstKeptEntryId,capturedAt:Date.now(),payload:actual})
  await emit({type:'compactionContext',entryId,firstKeptEntryId})
  const ready=card.locator('.occ-context[data-state="ready"]')
  await ready.locator('mark').waitFor()
  assert.match(await ready.innerText(),/压缩后首次主模型请求/)
  assert.doesNotMatch(await ready.innerText(),/本地预览|未发送/)
  assert.deepEqual(JSON.parse(await ready.locator('.occ-list .occ-text').textContent()),actual)
  assert.equal(await ready.getByRole('searchbox').inputValue(),'提问')
  assert.equal(await full.getAttribute('aria-pressed'),'true')
  console.log('Manual compression: late identity, local preview and in-place request replacement passed')
}

async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-compression-'))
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
    const card=chat.locator('.oc-compression'),head=card.locator(':scope > .occ-head')
    await card.getByText('生成摘要').waitFor()
    assert.equal(await chat.locator('.oc-status').count(),0)
    const summary=Array.from({length:80},(_,i)=>`独立摘要内容 ${i+1}`).join('\n')
    await publish({status:'done',ended:++now,summary})
    await rpc({type:'auto_compaction_end'})
    await card.locator(':scope > .occ-head[aria-expanded=false]').waitFor()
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
      const trace=window.contextTrace={calls:[],copied:[],snapshot:null}
      Object.defineProperty(navigator,'clipboard',{value:{async writeText(text){trace.copied.push(text)}}})
      const adapt=forge=>{
        const call=forge.call
        const rows=['first','second'].map((id,i)=>({id,status:'done',summary:`历史摘要 ${id}\n保留原始地名。\n核对首末班时间。`,at:2,
          ended:Date.now()-10000+5000*i,firstKeptEntryId:'kept-'+id}))
        forge.call=async(method,args)=>{
          if(method==='compactions')return {rows,native:rows.map(r=>({...r,id:'native-entry-'+r.id,nativeEntryId:'entry-'+r.id,at:undefined}))}
          if(method==='compactionContext'){
            trace.calls.push(args)
            if(trace.gate)await trace.gate
            return args.entryId===trace.snapshot?.entryId ? trace.snapshot : null
          }
          const result=await call(method,args)
          if(method==='offlineHistory'){
            const tool=id=>({role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id,name:'read',arguments:{path:id+'.txt'}}]})
            result.messages.push({role:'user',content:'历史压缩测试'},...rows.flatMap(r=>[tool(r.id),
              {role:'compactionSummary',id:'entry-'+r.id,firstKeptEntryId:r.firstKeptEntryId,summary:r.summary,timestamp:r.ended}]),tool('third'),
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
    assert.deepEqual(await card.locator('.occ-summary').allInnerTexts(),['first','second'].map(name=>`历史摘要 ${name}\n保留原始地名。\n核对首末班时间。`))
    await head.first().click()
    assert.equal(await head.last().getAttribute('aria-expanded'),'true')
    await exerciseContext(page,chat,id,emit,settle)
    await exerciseManualPreview(page,chat,emit,settle)
    assert.deepEqual(errors,[])
    assert.deepEqual(await page.evaluate(()=>window.sendTrace.errors),[])
    console.log('Reloaded renderer: both summaries retained in order with independent toggles')
  }finally{
    if(app)await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:150})
  }
}
test().catch(error=>{console.error(error);process.exitCode=1})
