'use strict'
const fs=require('node:fs'), path=require('node:path'), os=require('node:os'), http=require('node:http')
const {once}=require('node:events'),{randomUUID}=require('node:crypto'),assert=require('node:assert/strict')
const launchDesktop=require('./smoke-launch.cjs')
const {profile,respond,text,tools,call}=require('./fuse-smoke.cjs')
const sid=randomUUID(), base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-ui-fuse-'))
const dataDir=path.join(base,'data'),cwd=path.join(base,'project'),original=process.cwd()
async function run(){
  let app,page,safe=false,assigned=false,leaf=false,disconnected=false,continued=false
  const stream=Promise.withResolvers(), next=Promise.withResolvers(), end=Promise.withResolvers()
  const errors=[]
  let windowSize=256000
  const server=http.createServer(async(req,res)=>{
    if(req.method==='GET'&&req.url==='/v1/models'){
      res.writeHead(200,{'Content-Type':'application/json'})
      return res.end(JSON.stringify({data:[{id:'devin/flash',context_window:windowSize,magpie_label:'Flash · Devin'}]}))
    }
    if(req.method!=='POST'){res.writeHead(404);res.end();return}
    let raw='';for await(const chunk of req)raw+=chunk
    const b=JSON.parse(raw),s=JSON.stringify(b.messages)
    if(!b.tools?.length)return respond(res,b,text('Local title'))
    if(s.includes('UI_EOF')&&!disconnected){
      disconnected=true;res.writeHead(200,{'Content-Type':'text/event-stream'})
      res.write('data: '+JSON.stringify({id:'chatcmpl-ui',model:b.model,object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'上半段内容'},finish_reason:null}]})+'\n\n')
      res.end('data: '+JSON.stringify({error:{message:'krill_pr: connection lost mid-reply (unexpected EOF)',type:'server_error',code:'server_error'}})+'\n\n');return
    }
    if(disconnected&&!continued){continued=true;return respond(res,b,text('下半段内容'))}
    if(s.includes('UI_LEAF')&&!s.includes('UI_CAPTAIN')){
      leaf=true
      await stream.promise
      res.writeHead(200,{'Content-Type':'text/event-stream'})
      const send=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'chatcmpl-leaf',model:b.model,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})+'\n\n')
      send({role:'assistant',reasoning:'LEAF_A'});await next.promise
      send({reasoning:'_B'});await end.promise
      send({content:'LEAF_OUTPUT'});send({},'stop');return res.end('data: [DONE]\n\n')
    }
    if(s.includes('UI_CAPTAIN')){
      if(!assigned){assigned=true;return respond(res,b,tools(call('call_UI','task',{context:'local only',tasks:[{name:'InspectUI',task:'UI_LEAF',solutionSpace:'one answer'}]})))}
      return respond(res,b,text('CAPTAIN_REPORT'))
    }
    return respond(res,b,text('ROOT_ACK'))
  })
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');profile(base,cwd,dataDir,server.address().port)
    const modelFile=path.join(base,'.omp','agent','models.yml'), catalog=JSON.parse(fs.readFileSync(modelFile))
    catalog.providers.magpie={...catalog.providers['demo-local'],models:[{...catalog.providers['demo-local'].models[0],id:'devin/flash',name:'Flash · Devin',contextWindow:400000}]}
    fs.writeFileSync(modelFile,JSON.stringify(catalog))
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    const bucket=path.join(base,'.omp','agent','sessions','-project');fs.mkdirSync(bucket,{recursive:true})
    const timestamp=new Date().toISOString()
    const row={type:'session',version:3,id:sid,cwd,timestamp,title:'Fuse 离线检查'}
    fs.writeFileSync(path.join(bucket,timestamp.replace(/[.:]/g,'-')+'_'+sid+'.jsonl'),[row,{id:'11111111',parentId:null,timestamp,type:'message',message:{role:'user',attribution:'user',content:'离线检查',timestamp:Date.now()}}].map(v=>JSON.stringify(v)).join('\n')+'\n')
    app=await launchDesktop()
    page=await app.firstWindow();page.setDefaultTimeout(16000);page.on('pageerror',e=>errors.push(e.message))
    assert.equal((await page.evaluate(()=>window.forge.call('info'))).dataDir,dataDir);safe=true
    await page.evaluate(({id,cwd})=>window.forge.call('connect',{id,sid:id,cwd}),{id:sid,cwd})
    await page.evaluate(id=>localStorage.setItem('forge.last',JSON.stringify(id)),sid);await page.reload()
    const btn=t=>page.getByRole('button',{name:t,exact:true})
    await btn('Fuse 设置').click()
    const scope=name=>page.getByRole('navigation',{name:'Fuse 设置范围'}).getByRole('button',{name,exact:true})
    await scope('全局').click()
    for(const [tier,id] of [['高智','demo-captain'],['低智','demo-worker']]){
      await btn(`选择${tier}模型`).click()
      await page.locator(`.model-picker button[title="demo-local/${id}"]`).click()
      await page.locator('.model-picker').waitFor({state:'hidden'})
    }
    await page.getByLabel('二级指挥官模型来源').selectOption('high')
    await page.getByLabel('三级 Worker模型来源').selectOption('low')
    await btn('保存全局设置').click()
    await page.getByRole('status').filter({hasText:'全局 Fuse 设置已保存'}).waitFor()
    await scope('会话').click()
    await page.getByText('继承上级设置',{exact:true}).waitFor()
    assert.deepEqual(await page.locator('.fs-linked').allTextContents(),['demo-local/demo-captain','demo-local/demo-worker'])
    await page.getByLabel('二级指挥官模型来源').selectOption('')
    await page.getByRole('switch',{name:'启用 Fuse'}).click()
    await page.getByLabel('二级指挥官思考强度').selectOption('delegate')
    await page.getByLabel('三级 Worker思考强度').selectOption('delegate')
    await page.getByText(/上级只能选择固定思考强度/).waitFor({state:'visible'})
    await page.getByText(/一次性工作直接派给 Worker/).waitFor({state:'visible'})
    const roleItems=page.locator('.fs-role-item')
    assert.equal(await page.getByLabel('二级指挥官自主程度').inputValue(),'execute')
    assert.equal(await page.getByLabel('三级 Worker自主程度').inputValue(),'implement')
    assert.equal(await roleItems.count(),0)
    await btn('添加角色').click()
    await roleItems.first().waitFor()
    await page.getByLabel('角色 1 名称',{exact:true}).fill('审查员')
    await page.getByLabel('角色 1 指令',{exact:true}).fill('只读核对原工单的验收结果')
    await page.getByLabel('二级指挥官自主程度').selectOption('manage')
    await page.getByLabel('三级 Worker自主程度').selectOption('own')
    assert.equal(await page.getByLabel('二级指挥官自主程度').inputValue(),'manage')
    assert.equal(await page.getByLabel('三级 Worker自主程度').inputValue(),'own')
    await btn('添加角色').click()
    await roleItems.nth(1).waitFor()
    await page.getByLabel('角色 2 名称',{exact:true}).fill('审查员')
    await page.getByLabel('角色 2 指令',{exact:true}).fill('重复名称不应允许保存')
    assert.equal(await btn('保存会话设置').isDisabled(),true)
    await page.locator('footer [role=alert]').filter({hasText:'角色名称重复'}).waitFor()
    await page.getByRole('button',{name:'删除角色 2',exact:true}).click()
    assert.equal(await roleItems.count(),1)
    assert.equal(await btn('保存会话设置').isDisabled(),false)
    const picker=page.locator('.model-picker'), refresh=picker.locator('.mp-refresh')
    const flash=picker.locator('button[title="magpie/devin/flash"]')
    const start=Date.now()
    await page.locator('.fs-role').first().locator('.fs-model button').first().click()
    await flash.waitFor({timeout:3000})
    const first=Date.now()-start
    const pid=async()=>page.evaluate(async id=>(await window.forge.call('workers')).find(w=>w.id===id)?.pid,sid)
    const initialPid=await pid();assert(initialPid)
    const ompWindow=async()=>page.evaluate(async id=>{
      const {models}=await window.forge.call('rpc',{id,cmd:{type:'get_available_models'}})
      return models.find(m=>m.provider==='magpie'&&m.id==='devin/flash')?.contextWindow
    },sid)
    const ready=()=>picker.locator('.mp-refresh:enabled').waitFor()
    await ready();await flash.getByText('400K',{exact:true}).waitFor()
    assert.equal(await picker.getByText('同步到 OMP').count(),0)
    assert.equal(fs.readFileSync(modelFile,'utf8'),JSON.stringify(catalog))
    assert.equal(await ompWindow(),400000)
    catalog.providers.magpie.models[0].contextWindow=192000
    catalog.providers.magpie.models.push({...catalog.providers.magpie.models[0],id:'devin/added',name:'Added'})
    fs.writeFileSync(modelFile,JSON.stringify(catalog))
    const at=Date.now()
    // Automatic provider selection reads the external file. Explicit refresh
    // then reads the fixture gateway's different live context limit.
    await picker.locator('nav button').filter({hasText:'magpie'}).click()
    await flash.getByText('192K').waitFor();await ready()
    await picker.locator('button[title="magpie/devin/added"]').waitFor()
    assert.equal(await ompWindow(),192000)
    await picker.locator('nav button').filter({hasText:'全部模型'}).click()
    await refresh.click();await flash.getByText('256K').waitFor();await ready()
    assert.equal(await ompWindow(),windowSize)
    await picker.locator('button[title="magpie/devin/added"]').waitFor()
    windowSize=288000
    await page.evaluate(cwd=>window.forge.call('restoreCatalog',{cwd,refresh:true}),cwd)
    await flash.getByText('288K').waitFor()
    assert.equal(await ompWindow(),windowSize)
    assert.equal(fs.readFileSync(modelFile,'utf8'),JSON.stringify(catalog))
    console.log('First row',first,'ms, same-worker refresh',Date.now()-at,'ms')
    await page.keyboard.press('Escape');await picker.waitFor({state:'hidden'})
    await btn('保存会话设置').click()
    await page.getByRole('status').filter({hasText:'会话 Fuse 设置已保存'}).waitFor()
    const readScope=()=>page.evaluate(id=>window.forge.call('fuseSettings',{scope:'session',id}),sid)
    const local=await readScope()
    assert(local.overrides.includes('captain.model')&&!local.overrides.includes('worker.model'))
    await page.locator('.fs-overrides summary').click()
    await btn('二级模型 · 恢复继承').click()
    await btn('保存会话设置').click()
    await page.getByRole('status').filter({hasText:'会话 Fuse 设置已保存'}).waitFor()
    const inherited=await readScope()
    assert(!inherited.overrides.includes('captain.model'))
    assert.equal(inherited.config.captain.tier,'high')
    assert.equal(inherited.config.captain.level,'delegate')
    await btn('关闭 Fuse 设置').click();await page.locator('.fuse-summary').waitFor()
    catalog.providers.magpie.models[0].contextWindow=224000
    catalog.providers['demo-local'].models[0].contextWindow=160000
    catalog.providers.magpie.models.pop()
    fs.writeFileSync(modelFile,JSON.stringify(catalog))
    const opened=Date.now()
    await page.locator('.oc-compose textarea').press('Alt+m');await flash.getByText('224K').waitFor();await ready()
    assert.equal(await picker.locator('button[title="magpie/devin/added"]').count(),0)
    assert.equal(await ompWindow(),224000)
    console.log('Alt+M re-read OMP registry in',Date.now()-opened,'ms')
    catalog.providers.magpie.models[0].contextWindow=210000
    fs.writeFileSync(modelFile,JSON.stringify(catalog))
    await picker.locator('nav button').filter({hasText:'magpie'}).click();await flash.getByText('210K').waitFor();await ready()
    assert.equal(await ompWindow(),210000)
    await refresh.click();await ready()
    assert.equal(await pid(),initialPid)
    assert.equal(fs.readFileSync(modelFile,'utf8'),JSON.stringify(catalog))
    console.log('Provider refresh OK, PID and config bytes preserved')
    await picker.locator('nav button').filter({hasText:'全部模型'}).click();await ready()
    await picker.getByRole('status').filter({hasText:'当前会话仍使用 128K'}).waitFor()
    await picker.locator('button[title="demo-local/demo-root"]').click();await picker.waitFor({state:'hidden'})
    const current=await page.evaluate(async id=>(await window.forge.call('rpc',{id,cmd:{type:'get_state'}})).model,sid)
    assert.equal(current.contextWindow,160000);assert.equal(await pid(),initialPid)
    console.log('Re-select applied 160K to the active OMP session without reconnecting')
    await page.locator('.oc-compose textarea').fill('UI_EOF');await page.locator('.oc-compose textarea').press('Enter')
    await page.getByText('上半段内容下半段内容',{exact:true}).first().waitFor()
    const summary=page.locator('.fuse-summary')
    const {maxCaptains,maxWorkers}=inherited.config
    const checkCounts=async(running,finished)=>{
      await summary.getByText(`二级 ${running}/${maxCaptains}`,{exact:true}).waitFor()
      await summary.getByText(`三级 ${running}/${maxWorkers}`,{exact:true}).waitFor()
      await page.locator('.fuse-panel > .fuse-actions').getByText(`历史（已结束） · 二级 ${finished} · 三级 ${finished}`,{exact:true}).waitFor()
    }
    await summary.click();await checkCounts(0,0);await btn('派单').click()
    await page.getByLabel('二级指挥官名称').fill('演示');await page.getByLabel('派单任务').fill('UI_CAPTAIN');await btn('确认派单').click()
    await page.locator('.fuse-worker').first().waitFor()
    await checkCounts(1,0)
    await page.locator('.on-fuse-toggle[data-running=true]').waitFor()
    await page.locator('.fuse-worker').first().click()
    const child=page.locator('.fuse-conversation .agent-conversation')
    await child.locator('.agent-timeline').waitFor()
    stream.resolve()
    const thinking=child.locator('.oc-thinking > div')
    await thinking.filter({hasText:'LEAF_A'}).waitFor()
    windowSize=320000
    const busyWindow=await page.evaluate(async id=>{
      const captain=(await window.forge.call('workers')).find(w=>w.id!==id)
      if(!captain)throw Error('缺少运行中的二级会话')
      const {failed}=await window.forge.call('modelCatalog',{id,action:'refresh',provider:'magpie'})
      const {models}=await window.forge.call('modelCatalog',{id:captain.id,action:'snapshot'})
      return [failed,models.find(m=>m.provider==='magpie'&&m.id==='devin/flash')?.contextWindow]
    },sid)
    assert.deepEqual(busyWindow,[0,windowSize])
    next.resolve()
    await thinking.filter({hasText:'LEAF_A_B'}).waitFor();end.resolve()
    await child.getByText('LEAF_OUTPUT',{exact:true}).waitFor();assert(leaf)
    await btn('返回二级指挥官').click()
    await page.locator('.fuse-conversation .oc-compose textarea').waitFor();await btn('返回一级指挥官').click()
    await page.getByText('ROOT_ACK',{exact:true}).first().waitFor()
    await checkCounts(0,1)
    await page.getByText('已送入一级',{exact:true}).waitFor()
    const fold=page.locator('.fuse-fold').first()
    assert.equal(await fold.getAttribute('aria-expanded'),'false')
    await fold.click();await page.getByText('已结束的三级 · 1',{exact:true}).click()
    await page.locator('.fuse-worker').first().click();await child.locator('.agent-timeline').waitFor()
    await btn('返回二级指挥官').click();await btn('返回一级指挥官').click()
    await page.locator('.fuse-link').first().click();await btn('返回一级指挥官').click()
    await page.reload();await page.locator('.fuse-summary').waitFor();await page.getByText('上半段内容下半段内容',{exact:true}).first().waitFor()
    await btn('Fuse 设置').click()
    assert.equal(await page.getByLabel('二级指挥官思考强度').inputValue(),'delegate')
    assert.equal(await page.getByLabel('三级 Worker思考强度').inputValue(),'delegate')
    assert.equal(await page.getByLabel('二级指挥官自主程度').inputValue(),'manage')
    assert.equal(await page.getByLabel('三级 Worker自主程度').inputValue(),'own')
    assert.equal(await roleItems.count(),1)
    assert.equal(await page.getByLabel('角色 1 名称',{exact:true}).inputValue(),'审查员')
    assert.equal(await page.getByLabel('角色 1 指令',{exact:true}).inputValue(),'只读核对原工单的验收结果')
    await btn('关闭 Fuse 设置').click()
    const toggle=page.locator('.on-fuse-toggle')
    await toggle.click()
    const member=page.locator('.forge-nav .on-session[data-fuse="last"]')
    await member.locator('time').filter({hasText:'已完成'}).waitFor()
    const retired=await page.evaluate(id=>window.forge.call('fuseControl',{id,action:'archive',name:'演示'}),sid)
    assert.equal(retired.archived,true)
    await toggle.waitFor({state:'detached'})
    await page.locator('.forge-nav .on-footer button[aria-pressed]').click()
    await page.locator('.forge-nav .on-session').filter({hasText:'演示'}).waitFor()
    assert.deepEqual(errors,[]);console.log('Electron OK: Fuse editor, roles and autonomy, model picker, EOF recovery, manual dispatch, worker navigation, reload and live archive')
  }catch(e){if(safe)console.error(errors,(await page.locator('body').innerText()).slice(-800));throw e}
  finally{
    stream.resolve();next.resolve();end.resolve()
    if(safe)await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    if(app)await app.close().catch(()=>{})
    process.chdir(original);server.close();server.closeAllConnections()
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:200})
  }
}
run().catch(e=>{console.error(e);process.exitCode=1})
