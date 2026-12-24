'use strict'
// Standalone desktop + SQLite + live OMP. No prompts, remote endpoints or real journals.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict')
const {randomUUID,createHash}=require('node:crypto')

async function liveToolImages(app,page,id,dataDir){
  // This PNG exists only in the worker's blob directory, never in the imported journal or SQLite.
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAGAAAADUCAAAAABGqHmHAAAAK0lEQVR4nO3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAACARwNQVAABl10dqwAAAABJRU5ErkJggg==','base64')
  const hash=createHash('sha256').update(bytes).digest('hex'),dir=path.join(dataDir,'runtime','blobs')
  fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,hash),bytes)
  const win=await app.browserWindow(page)
  const rpc=frame=>win.evaluate((window,event)=>window.webContents.send('forge-event',event),{type:'rpc',id,sid:id,frame})
  const message=message=>rpc({type:'message_end',messageId:randomUUID(),message:{...message,timestamp:Date.now()}})
  const tool={toolName:'eval',toolCallId:randomUUID()},args={language:'py',code:'print(image)',title:'查看图片'}
  const image=data=>({type:'image',mimeType:'image/png',data})
  const ref='blob:sha256:'+hash,missing='blob:sha256:'+'0'.repeat(64)
  const content=(text,valid,invalid)=>[{type:'text',text},image(valid),image(missing),image(invalid)]
  await rpc({type:'agent_start'})
  await message({role:'user',content:'检查实时工具图片'})
  await message({role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:tool.toolCallId,name:tool.toolName,arguments:args}]})
  await rpc({type:'tool_execution_start',...tool,args})
  await rpc({type:'tool_execution_end',...tool,result:{content:content('实时输出',ref,'blob:sha256:invalid')}})

  const work=page.locator('.primary-view .ot-total').filter({hasText:'3 张图片'})
  const bar=work.locator('.ot-focus-bar')
  if(await bar.getAttribute('aria-expanded')==='false')await bar.click()
  const button=work.locator('.oc-tool-line button').filter({hasText:'3 张图片'})
  const detail=work.locator('.oc-tool-detail'),thumb=detail.locator('.oc-image img')
  async function decode(img){
    await img.scrollIntoViewIfNeeded()
    const [width,height,display]=await img.evaluate(async el=>{await el.decode();return [el.naturalWidth,el.naturalHeight,el.clientHeight]})
    assert.deepEqual([width,height],[96,212])
    return display
  }
  async function expand(text){
    await button.click()
    await detail.locator('pre').filter({hasText:text}).waitFor()
    await detail.getByText('图片无法加载',{exact:true}).nth(1).waitFor()
    const height=await decode(thumb)
    assert.equal(await detail.locator('img').count(),1,'Missing and malformed blobs must not render broken images')
    return height
  }
  const height=await expand('实时输出')
  await thumb.click()
  const preview=page.getByRole('dialog',{name:'图片预览'})
  assert(await decode(preview.locator('img'))>height)
  await page.keyboard.press('Escape')
  await preview.waitFor({state:'hidden'})
  await button.click()
  await detail.waitFor({state:'detached'})
  await message({role:'toolResult',...tool,content:content('工具回显','data:image/png;base64,'+ref,'aW52YWxpZA==')})
  await expand('工具回显')
  await rpc({type:'session_settled'})
  console.log('Live eval and toolResult images decoded, enlarged and closed. Missing and invalid blobs showed text.')
}

async function test(){
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-image-reload-'))
  const cwd=path.join(base,'project'),dataDir=path.join(base,'data'),id=randomUUID()
  const {privateProfile,openDaemon}=require('./empty-chat-smoke.cjs')
  const launch=require('./smoke-launch.cjs')
  let app,daemon
  try{
    Object.assign(process.env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base})
    privateProfile(base,cwd,dataDir,1)
    const agent=path.join(base,'home/.omp/agent'),dir=path.join(agent,'sessions','-project')
    const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
    const hash=createHash('sha256').update(bytes).digest('hex')
    fs.mkdirSync(path.join(agent,'blobs'),{recursive:true});fs.writeFileSync(path.join(agent,'blobs',hash),bytes)
    fs.mkdirSync(dir,{recursive:true})
    const start=Date.now()-300000,timestamp=new Date(start).toISOString(),rows=[{type:'session',version:3,id,cwd,timestamp,title:'图片重载检查'}]
    function add(entry){
      const at=start+rows.length*1000
      if(entry.message)entry.message.timestamp=at
      rows.push({...entry,id:rows.length.toString(16).padStart(8,'0'),parentId:rows.length===1?null:rows.at(-1).id,timestamp:new Date(at).toISOString()})
    }
    for(let i=0;i<110;i++){
      if(i===107)add({type:'compaction',method:'soft',summary:'历史摘要',tokensBefore:85000,firstKeptEntryId:rows.at(-2).id})
      const content=[{type:'text',text:'图片测试 '+i}]
      if(i===109)content.push({type:'image',mimeType:'image/png',data:'blob:sha256:'+hash})
      add({type:'message',message:{role:'user',attribution:'user',content}})
      add({type:'message',message:{role:'assistant',content:[{type:'text',text:'答复 '+i}],provider:'demo-local',model:'demo-root',api:'openai-completions',stopReason:'stop',usage:{input:1,output:1,totalTokens:2,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}})
    }
    fs.writeFileSync(path.join(dir,timestamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    daemon=await openDaemon(dataDir,()=>{})
    const {call}=daemon
    const env={...process.env,HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base}
    app=await launch({entry:__filename,env})
    const page=await app.firstWindow();page.setDefaultTimeout(12000)
    assert.equal((await page.evaluate(()=>window.forge.call('info'))).dataDir,dataDir)
    await page.evaluate(id=>localStorage.setItem('forge.last',JSON.stringify(id)),id)
    async function reload(label){
      await page.reload()
      const img=page.locator('.primary-view .oc-user .oc-image img')
      await img.scrollIntoViewIfNeeded()
      assert.deepEqual(await img.evaluate(async el=>{await el.decode();return [el.naturalWidth,el.naturalHeight]}),[1,1])
      assert.equal(await img.getAttribute('src'),'data:image/png;base64,'+bytes.toString('base64'))
      console.log(label,'image decoded')
    }
    await reload('SQL offline');assert.deepEqual(await call('workers'),[])
    const live=await call('connect',{id,sid:id,cwd})
    assert(live.messages.some(m=>m.role==='compactionSummary'))
    const pid=(await call('workers'))[0].pid
    await reload('live after compaction');assert.equal((await call('workers'))[0].pid,pid)
    const pageInfo=await page.evaluate(async p=>(await window.forge.call('connect',p)).historyPage,{id,sid:id,cwd,pageHistory:true,existingOnly:true})
    assert(pageInfo?.before>0)
    await liveToolImages(app,page,id,dataDir)
    await call('release',{id});await reload('after worker exit')
  }finally{
    try{await app?.close()}finally{await daemon?.close();process.chdir(original);await fs.promises.rm(base,{recursive:true,force:true,maxRetries:20,retryDelay:200})}
  }
}
if(process.versions.electron)require('./smoke-host.cjs').start({standalone:true})
else test().catch(e=>{console.error(e.stack);process.exitCode=1})
