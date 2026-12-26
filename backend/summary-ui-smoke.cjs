// Loopback SSE -> OMP rpc-ui -> daemon -> Electron. The server sends the next
// fragment only after the previous one has become visible in the chat.
'use strict'
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http')
const {once}=require('node:events'),{randomUUID}=require('node:crypto'),assert=require('node:assert/strict')
const launchDesktop=require('./smoke-launch.cjs'),{profile}=require('./fuse-smoke.cjs')
const wire=require('./summary-wire-smoke.cjs')
const {answer}=wire
const captain=process.argv.includes('--captain')
const standalone=process.argv.includes('--standalone')
const deepseek=captain || process.argv.includes('--deepseek')
const model=deepseek?'opencode-go/deepseek-v4.1-flash':wire.model
const endpoint=deepseek?'/v1/chat/completions':'/v1/responses'
const parts=deepseek?wire.syntheticChunks:wire.parts
const label=deepseek?'思考过程':'思考摘要'

async function test(){
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-summary-ui-'))
  const id=randomUUID(),cwd=path.join(base,'project'),dataDir=path.join(base,'data')
  const gates={deltas:parts.map(()=>Promise.withResolvers()),end:Promise.withResolvers()}
  let app,page,safe=false,count=0,failure
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST'||req.url!==endpoint)return res.writeHead(404).end()
    try{
      let data='';for await(const chunk of req)data+=chunk
      const body=JSON.parse(data)
      if(!body.tools?.length)return res.writeHead(400).end()
      assert.equal(body.model,model);assert.equal(++count,1)
      assert.equal(body.stream,true)
      if(deepseek)await wire.completions(res,()=>{},gates,model,captain?'reasoning':'reasoning_content')
      else await wire.respond(res,()=>{},gates)
    }catch(error){failure=error;res.end()}
  })
  const call=(method,params)=>page.evaluate(([m,p])=>window.forge.call(m,p),[method,params])
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening')
    Object.assign(process.env,{APPDATA:base,LOCALAPPDATA:base})
    const setup=standalone?require('./empty-chat-smoke.cjs').privateProfile:profile
    setup(base,cwd,dataDir,server.address().port)
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    const agent=path.join(base,standalone?'home':'','.omp','agent'),dir=path.join(agent,'sessions','-project')
    const models=JSON.parse(fs.readFileSync(path.join(agent,'models.yml')))
    const provider=models.providers['demo-local'];provider.api=deepseek?'openai-completions':'openai-responses'
    Object.assign(provider.models[0],{id:model,name:model,reasoning:true})
    if(captain)models.providers={magpie:provider}
    fs.writeFileSync(path.join(agent,'models.yml'),JSON.stringify(models))
    const config=path.join(agent,'config.yml')
    fs.writeFileSync(config,fs.readFileSync(config,'utf8').replaceAll('demo-local/demo-root',`${captain?'magpie':'demo-local'}/${model}`))
    const timestamp=new Date().toISOString()
    fs.mkdirSync(dir,{recursive:true})
    fs.writeFileSync(path.join(dir,timestamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl'),[
      {type:'session',version:3,id,cwd,timestamp,title:'Public summary test'},
      {id:'11111111',parentId:null,timestamp,type:'message',message:{role:'user',attribution:'user',content:'Offline',timestamp:Date.now()}}
    ].map(row=>JSON.stringify(row)).join('\n')+'\n')
    const rootSid=captain?randomUUID():id
    if(captain){
      fs.writeFileSync(path.join(dir,timestamp.replace(/[.:]/g,'-')+'_'+rootSid+'.jsonl'),[
        {type:'session',version:3,id:rootSid,cwd,timestamp,title:'Root'},
        {id:'22222222',parentId:null,timestamp,type:'message',message:{role:'user',attribution:'user',content:'Root',timestamp:Date.now()}}
      ].map(row=>JSON.stringify(row)).join('\n')+'\n')
      fs.writeFileSync(path.join(dataDir,'fuse-settings.json'),JSON.stringify({global:{enabled:true,strategy:'auto',pool:[],budget:0,captain:{},worker:{}}}))
      fs.writeFileSync(path.join(dataDir,'fuse-tasks.json'),JSON.stringify({groups:[{rootSid,sid:id,id,cwd,name:'Review',status:'completed',workers:[],persisted:true,cost:0}]}))
    }
    app=await launchDesktop(standalone?{entry:require.resolve('./standalone-ui-smoke.cjs')}:undefined)
    page=await app.firstWindow();page.setDefaultTimeout(10000)
    const info=await call('info')
    assert.equal(info.dataDir,dataDir);safe=true
    assert.equal(info.standalone,standalone)
    await page.evaluate(id=>localStorage.setItem('forge.last',JSON.stringify(id)),rootSid)
    const view=page.locator(captain?'.fuse-conversation':'.primary-view')
    const editor=view.locator('.oc-compose textarea:not([readonly])')
    const summary=view.locator('.oc-thinking > div')
    async function enter(){
      await page.reload()
      if(captain){
        await page.locator('.fuse-summary').click()
        await page.locator('.fuse-link').click()
      }
      await editor.waitFor()
    }
    await enter()
    await call('connect',{id,sid:id,cwd})
    await call('rpc',{id,cmd:{type:'set_thinking_level',level:'medium'}})
    await call('rpc',{id,cmd:{type:'prompt',message:'Offline summary test'}})
    await view.evaluate(root=>{
      const observer=new MutationObserver(()=>{
        const button=root.querySelector('.oc-thinking > button')
        if(!button || button.innerText.includes('生成中'))return
        if(button.getAttribute('aria-expanded')==='true')window.thoughtEnd ??= performance.now()
        else if(window.thoughtEnd){window.foldDelay=performance.now()-window.thoughtEnd;observer.disconnect()}
      })
      observer.observe(root,{childList:true,subtree:true,attributes:true,characterData:true})
    })
    for(const [i,gate] of gates.deltas.entries()){
      const expected=parts.slice(0,i+1).join('').trim()
      await summary.filter({hasText:expected}).waitFor()
      assert.equal((await summary.innerText()).trim(),expected)
      assert.equal(await page.getByText(answer,{exact:true}).count(),0)
      await page.waitForFunction(selector=>{
        const el=document.querySelector(selector),r=el?.getBoundingClientRect()
        return r && el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))
      },`${captain?'.fuse-conversation':'.primary-view'} .oc-thinking > div`,{timeout:3500})
      gate.resolve()
    }
    const trigger=page.locator('.oc-thinking > button').filter({hasText:label})
    await trigger.filter({hasNotText:'生成中'}).waitFor()
    assert.equal((await summary.innerText()).trim(),parts.join('').trim());gates.end.resolve()
    await page.getByText(answer,{exact:true}).first().waitFor()
    await page.waitForFunction(async id=>!(await window.forge.call('workers')).find(w=>w.id===id)?.busy,id)
    await summary.waitFor({state:'hidden',timeout:7200})
    const elapsed=await page.evaluate(()=>Math.round(window.foldDelay))
    assert(elapsed>=4990 && elapsed<7000,`unexpected folding delay ${elapsed} ms`)
    assert.equal(await trigger.getAttribute('aria-expanded'),'false')
    assert(!(await trigger.innerText()).includes(parts[0].trim()))
    await trigger.click();await summary.waitFor()
    assert.equal((await summary.innerText()).trim(),parts.join('').trim())
    await enter();await trigger.waitFor()
    assert.equal(await trigger.getAttribute('aria-expanded'),'false')
    assert.equal(await summary.count(),0)
    await editor.press('Control+f');await page.getByLabel('查找当前对话').fill(parts.join('').trim())
    const countLabel=page.locator('.ot-find > span[aria-live]')
    await countLabel.filter({hasText:'无匹配'}).waitFor()
    assert.equal(await summary.count(),0)
    await page.getByRole('button',{name:'查找选项'}).click()
    await page.getByRole('checkbox',{name:'公开思考与思考摘要'}).check()
    await countLabel.filter({hasText:'1 / 1'}).waitFor();await summary.waitFor()
    assert.equal(count,1);if(failure)throw failure
    console.log(`${model} ${label} OK: two visible increments, folded after ${elapsed} ms, manual reopen, collapsed history and single search hit`)
  }catch(error){if(safe&&!page.isClosed())console.error((await page.locator('.primary-view').innerText()).slice(-400));throw failure||error}
  finally{
    for(const gate of [...gates.deltas,gates.end])gate.resolve()
    if(safe&&!page.isClosed()){
      for(const w of await call('workers').catch(()=>[]))if(w.busy)await call('workerControl',{id:w.id,sid:w.sid,pid:w.pid,interrupt:true,action:'close'}).catch(()=>{})
      await call('shutdown').catch(()=>{})
    }
    if(app)await app.close().catch(()=>{})
    process.chdir(original);server.close();server.closeAllConnections()
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:180})
  }
}
test().then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})
