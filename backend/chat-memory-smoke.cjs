'use strict'
// node backend/chat-memory-smoke.cjs
// Disposable, offline baseline for renderer memory while switching a short and a
// 3,601-message session. It prints measurements only, never fixture content.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http')
const {once}=require('node:events'),{randomUUID}=require('node:crypto'),assert=require('node:assert/strict')
const launchDesktop=require('./smoke-launch.cjs'),{profile,respond,text}=require('./fuse-smoke.cjs')

function fixture(base,cwd,name,turns,large=false){
  const id=randomUUID(),title=`Memory ${name}`,marker=`MEMORY-${name}-END`
  const dir=path.join(base,'.omp','agent','sessions','-project'),start=Date.now()-turns*2000-5000
  const timestamp=new Date(start).toISOString(),rows=[{type:'session',version:3,id,cwd,timestamp,title}]
  let parentId=null
  const add=message=>{
    const entryId=rows.length.toString(16).padStart(8,'0'),at=start+rows.length*1000
    rows.push({type:'message',id:entryId,parentId,timestamp:new Date(at).toISOString(),message:{...message,timestamp:at}})
    parentId=entryId
  }
  for(let i=1;i<=turns;i++){
    add({role:'user',attribution:'user',content:`Offline question ${name} ${i}`})
    const final=i===turns
    const body=final?marker:`Example response ${i}. ${'Archived example text for the disposable memory fixture. '.repeat(24)}`
    const padding=large&&!final&&i<turns-100?'\n\n'+('Archived example. '.repeat(1170)):''
    add({role:'assistant',content:[{type:'text',text:body+padding}],provider:'demo-local',model:'demo-root',api:'openai-completions',stopReason:'stop',usage:{input:1,output:1,totalTokens:2,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}})
  }
  // 1,800 turns produce 3,600 message rows. Keep one additional message in
  // the long fixture so the baseline is exactly 3,601 messages.
  if(large)add({role:'assistant',content:[{type:'text',text:'MEMORY-LONG-FINAL'}],provider:'demo-local',model:'demo-root',api:'openai-completions',stopReason:'stop',usage:{input:1,output:1,totalTokens:2,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}})
  fs.mkdirSync(dir,{recursive:true})
  const file=path.join(dir,timestamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl')
  fs.writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
  const messages=rows.filter(row=>row.type==='message').length
  console.log(JSON.stringify({fixture:name,messages,bytes:fs.statSync(file).size}))
  return {id,title,marker,draft:''}
}

async function select(page,session,label){
  const button=page.locator('.on-session .on-open').filter({hasText:session.title})
  await button.waitFor({state:'visible'})
  await button.click()
  await page.locator('.primary-view .oc-compose textarea').waitFor({state:'visible'})
  await page.locator('.primary-view .oc-assistant').filter({hasText:session.marker}).last().waitFor({state:'visible'})
  await page.waitForTimeout(350)
  assert.equal(await button.getAttribute('aria-current'),'page')
  console.log(label)
}

async function sample(page,app,stage,session){
  const cdp=await page.context().newCDPSession(page)
  try{
    await cdp.send('HeapProfiler.enable')
    await cdp.send('HeapProfiler.collectGarbage')
    const heap=await cdp.send('Runtime.getHeapUsage')
    const dom=await page.evaluate(()=>({nodes:document.querySelectorAll('*').length,visibleMessages:[...document.querySelectorAll('.primary-view .oc-assistant')].filter(node=>node.getClientRects().length).length}))
    const native=await app.evaluate(({BrowserWindow,app})=>{
      const win=BrowserWindow.getAllWindows()[0],pid=win.webContents.getOSProcessId()
      const metric=app.getAppMetrics().find(row=>row.pid===pid)
      return {pid,processMemory:metric?.memory||{},metricMemory:metric?.memory||null}
    })
    console.log(JSON.stringify({stage,session:session.title,messages:stage.includes('long')?3601:6,jsHeap:{usedBytes:heap.usedSize,totalBytes:heap.totalSize},nodes:dom.nodes,visibleMessages:dom.visibleMessages,renderer:{pid:native.pid,privateKiB:native.processMemory.privateBytes,workingSetKiB:native.processMemory.workingSetSize,peakWorkingSetKiB:native.processMemory.peakWorkingSetSize,metric:native.metricMemory}}))
  }finally{await cdp.detach().catch(()=>{})}
}

async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-chat-memory-')),original=process.cwd()
  const cwd=path.join(base,'project'),dataDir=path.join(base,'data')
  let app,page,server,safe=false
  try{
    server=http.createServer(async(req,res)=>{
      if(req.method!=='POST'){res.writeHead(404);return res.end()}
      let body='';for await(const part of req)body+=part
      try{respond(res,JSON.parse(body),text('Offline title'))}catch{res.writeHead(400);res.end()}
    })
    server.listen(0,'127.0.0.1');await once(server,'listening')
    profile(base,cwd,dataDir,server.address().port)
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    const short=fixture(base,cwd,'SHORT',3),long=fixture(base,cwd,'LONG',1800,true)
    app=await launchDesktop({timeout:30000})
    page=await app.firstWindow();page.setDefaultTimeout(30000);page.on('pageerror',()=>{})
    const info=await page.evaluate(()=>window.forge.call('info'))
    assert.equal(info.dataDir,dataDir)
    safe=true
    await select(page,short,'short-cold')
    await sample(page,app,'short-cold',short)
    await select(page,long,'long-cold')
    await sample(page,app,'long-cold',long)
    await select(page,short,'short-warm-retained')
    await sample(page,app,'short-warm-retained',short)
    // A renderer reload drops React/session objects that are idle in the cache.
    // The active short session is restored by the normal app boot path.
    await page.reload({waitUntil:'domcontentloaded'})
    await select(page,short,'short-after-reload')
    await sample(page,app,'short-after-reload',short)
    console.log('Memory baseline complete')
  }catch(error){
    console.error(error.message)
    process.exitCode=1
  }finally{
    if(safe&&page&&!page.isClosed())await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    if(app)await app.close().catch(()=>{})
    if(server){server.close();server.closeAllConnections()}
    process.chdir(original)
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:180})
  }
}
test().then(()=>{if(process.exitCode)process.exit(process.exitCode)},error=>{console.error(error.message);process.exitCode=1})
