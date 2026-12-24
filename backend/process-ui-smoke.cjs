'use strict'
// Disposable desktop, daemon, OMP session and loopback model. Never use an existing broker.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http')
const {once}=require('node:events'),{randomUUID}=require('node:crypto'),assert=require('node:assert/strict')
const launchDesktop=require('./smoke-launch.cjs'),{profile,respond,text}=require('./fuse-smoke.cjs')
async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-process-')),original=process.cwd()
  const dataDir=path.join(base,'data'),cwd=path.join(base,'project'),id=randomUUID()
  const term={id,cwd,key:'process-smoke-terminal'}
  let app,page,stream,safe=false,count=0
  const errors=[]
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST'){res.writeHead(404);res.end();return}
    let body='';for await(const part of req)body+=part
    const b=JSON.parse(body)
    if(!b.tools?.length)return respond(res,b,text('Test title'))
    count++;stream=res
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    res.write('data: '+JSON.stringify({id:'stream-'+count,model:b.model,object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'STREAM_'+count},finish_reason:null}]})+'\n\n')
  })
  const call=(method,params)=>page.evaluate(([m,p])=>window.forge.call(m,p),[method,params])
  const button=name=>page.getByRole('button',{name,exact:true})
  const workers=()=>call('workers')
  const waitForWorker=(busy,old)=>page.waitForFunction(async({id,busy,old})=>{
    const w=(await window.forge.call('workers')).find(w=>w.id===id)
    return w?.pid&&w.pid!==old&&w.busy===busy
  },{id,busy,old},{polling:150})
  const settings=async()=>{await button('工作台设置').click();await button('运行状态').click();await button('重启会话').waitFor()}
  const menu=async label=>{await page.locator('.on-session.active .on-open').click({button:'right'});await page.getByRole('menuitem',{name:label,exact:true}).click()}
  const start=async()=>{
    const n=count+1
    await call('rpc',{id,cmd:{type:'prompt',message:'Process test '+n}})
    await page.getByText('STREAM_'+n,{exact:true}).first().waitFor()
  }
  const brokerFile=path.join(dataDir,'broker.json')
  const broker=()=>JSON.parse(fs.readFileSync(brokerFile)).pid
  const assertExited=pid=>assert.throws(()=>process.kill(pid,0),{code:'ESRCH'},`PID ${pid} still running`)
  const waitForPlan=action=>page.waitForFunction(async action=>{
    const plan=await window.forge.call('desktopPlan')
    return action?plan?.action===action&&plan.stage==='waiting':plan===null
  },action,{polling:100})
  async function openTerminal(){
    await call('termOpen',term)
    const terminals=await call('terminals')
    assert.equal(terminals.length,1);assert(terminals[0].pid>0)
    return terminals[0].pid
  }
  async function open(){
    safe=false
    app=await launchDesktop()
    page=await app.firstWindow();page.setDefaultTimeout(17000);page.on('pageerror',e=>errors.push(e.message))
    assert.equal((await call('info')).dataDir,dataDir);safe=true
    // Hold the asynchronous native dialog until the test checks its choices.
    // Playwright owns the launch arguments, so re-open after a real desktop exit.
    await app.evaluate(({app,dialog})=>{
      dialog.showMessageBox=(...args)=>new Promise(resolve=>{
        const {buttons,cancelId,defaultId}=args.at(-1)
        if(cancelId!==0||defaultId!==1||buttons[0]!=='取消')throw Error('确认框默认选项错误 '+buttons)
        if(buttons.length===2&&!['完整重启','全部退出'].includes(buttons[1])){
          const response=app.cancelNext?cancelId:defaultId
          app.cancelNext=false
          return resolve({response})
        }
        app.testDialog={buttons,resolve}
      })
      const quit=app.quit.bind(app)
      app.relaunch=()=>{app.testRelaunch=true}
      app.quit=()=>{if(app.testRelaunch){app.testQuit=true;app.quit=quit}else quit()}
    })
    await page.evaluate(id=>localStorage.setItem('forge.last',JSON.stringify(id)),id);await page.reload()
    await page.locator('.oc-compose textarea:not([readonly])').waitFor()
    if (!(await workers()).length) await call('connect',{id,sid:id,cwd})
  }
  async function choose(label,response,busy=true){
    const verb=label==='完整重启'?'重启':'退出'
    const expected=busy?['取消',`等待空闲后${verb}`,`立即中断并${verb}`]:['取消',label]
    await button(label).click()
    const actual=await app.evaluate(async({app})=>{
      const deadline=Date.now()+5000
      while(!app.testDialog&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,30))
      return app.testDialog?.buttons
    })
    assert.deepEqual(actual,expected)
    await app.evaluate(({app},response)=>{
      app.testDialog.resolve({response,checkboxChecked:false});app.testDialog=null
    },response)
  }
  async function desktopExited(){
    const child=app.process()
    const code=child.exitCode??(await once(child,'exit',{signal:AbortSignal.timeout(25000)}))[0]
    app=null;safe=false
    assert.equal(code,0)
  }
  async function reopenAfterRestart(){
    await app.evaluate(async({app})=>{
      const deadline=Date.now()+25000
      while(!app.testQuit&&!app.testDialog&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,50))
      if(app.testDialog)throw Error('unexpected dialog: '+app.testDialog.buttons)
      if(!app.testQuit)throw Error('restart not requested')
    })
    void app.close().catch(()=>{})
    await desktopExited()
    await open()
  }
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');profile(base,cwd,dataDir,server.address().port)
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    const dir=path.join(base,'.omp','agent','sessions','-project'),timestamp=new Date().toISOString()
    fs.mkdirSync(dir,{recursive:true})
    fs.writeFileSync(path.join(dir,timestamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl'),[{type:'session',version:3,id,cwd,timestamp,title:'进程控制测试'},{id:'11111111',parentId:null,timestamp,type:'message',message:{role:'user',attribution:'user',content:'offline',timestamp:Date.now()}}].map(v=>JSON.stringify(v)).join('\n')+'\n')
    await open();const initialBroker=broker(),first=(await workers())[0]
    assert.equal(first.sid,id)
    const initialPID=first.pid
    await start()
    const origin=await page.evaluate(()=>performance.timeOrigin)
    await page.locator('.oc-compose textarea').fill('window reload draft')
    await settings()
    await button('重新加载窗口').click()
    await button('取消').click()
    assert.equal(await page.evaluate(()=>performance.timeOrigin),origin)
    assert(await button('重新加载窗口').isEnabled())
    await button('重新加载窗口').click()
    assert(await button('确认重载').evaluate(el=>el===document.activeElement))
    await page.keyboard.press('Enter')
    await page.waitForFunction(old=>performance.timeOrigin!==old,origin)
    await page.getByText('窗口已重新加载，后台任务和终端保持运行',{exact:true}).waitFor()
    await page.locator('.oc-compose textarea:not([readonly])').waitFor()
    assert.equal(await page.locator('.oc-compose textarea').inputValue(),'window reload draft')
    await page.locator('.oc-compose textarea').click()
    await page.keyboard.press('End');await page.keyboard.type(' OK')
    assert.equal(await page.locator('.oc-compose textarea').inputValue(),'window reload draft OK')
    await page.keyboard.press('Control+a');await page.keyboard.press('Backspace')
    assert.equal(broker(),initialBroker);assert.equal((await workers())[0].pid,initialPID)
    assert.equal(count,1)
    const log=fs.readFileSync(path.join(dataDir,'desktop-lifecycle.log'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
    const ready=log.findLast(row=>row.event==='window-ready')
    assert(ready.reloaded);assert.match(ready.build,/^index-.*\.js$/)
    console.log('Window reload OK: verified new document, build, feedback, busy worker, daemon and draft',ready.build)
    await settings()
    assert(await button('重新加载窗口').isEnabled())
    assert(await button('完整重启').isEnabled());assert(await button('全部退出').isEnabled())
    await assert.rejects(call('desktopAction',{action:'restartAll'}),/仍有任务/)
    await assert.rejects(call('desktopAction',{action:'quitAll'}),/仍有任务/)
    const running=stream
    async function assertStillRunning(){
      const [worker]=await workers()
      assert.equal(worker.pid,initialPID);assert.equal(worker.busy,true)
      assert.equal(broker(),initialBroker);assert.equal(count,1);assert(!running.destroyed)
    }
    await choose('完整重启',0)
    await waitForPlan(null);await assertStillRunning()
    await choose('全部退出',1)
    await waitForPlan('quitAll');await assertStillRunning()
    await button('取消等待').click();await waitForPlan(null)
    await button('取消等待').waitFor({state:'hidden'});await assertStillRunning()
    console.log('Busy restart cancelled and scheduled quit revoked without interrupting the stream.')
    const stale=await call('workerControl',{...first,pid:initialPID+1,action:'close',interrupt:true})
    assert.match(stale.error,/变化/)
    await button('重启桌面端').click();await reopenAfterRestart();await waitForWorker(true)
    await assertStillRunning()
    console.log('Desktop restart retained busy OMP and daemon. Direct full actions refused while busy.')
    const editor=page.locator('.oc-compose textarea')
    const chip=(type,text)=>page.locator('.oc-queue > div').filter({has:page.getByText(text,{exact:true})}).filter({has:page.getByText(type,{exact:true})})
    const getQueue=async()=>(await call('rpc',{id,cmd:{type:'get_state'}})).queuedMessages
    await editor.press('Alt+Enter') // nothing to move
    await editor.fill('queued message');await editor.press('Enter');await chip('排队','queued message').waitFor()
    await editor.fill('second');await editor.press('Enter');await chip('排队','second').waitFor()
    await editor.press('Alt+Enter');await chip('引导','second').waitFor()
    await editor.fill('direct');await editor.press('Alt+Enter');await chip('引导','direct').waitFor()
    const fast=Array.from({length:5},(_,i)=>`fast ${i}`)
    for(const text of fast){
      await editor.fill(text);await editor.press('Enter');await editor.press('Alt+Enter');await chip('引导',text).waitFor({timeout:3500})
    }
    const queue=await getQueue()
    assert.deepEqual(queue.steering,['second','direct',...fast]);assert.deepEqual(queue.followUp,['queued message'])
    for(const text of queue.steering){
      await chip('引导',text).locator('button[title="移出队列"]').click()
      await chip('引导',text).waitFor({state:'hidden'})
    }
    await editor.fill('queued message');await editor.press('Enter');await chip('排队','queued message').nth(1).waitFor()
    await editor.press('Alt+Enter');await page.getByText(/队列中有相同内容/).waitFor()
    assert.deepEqual((await getQueue()).followUp,['queued message','queued message'])
    await chip('排队','queued message').first().locator('button[title="移出队列"]').click()
    await chip('排队','queued message').nth(1).waitFor({state:'hidden'})
    assert.equal(count,1)
    console.log('Alt+Enter OK: newest follow-up, immediate correction, direct steering, duplicate guard, no replay')
    await settings();await button('停止任务').click();await waitForWorker(false)
    await page.waitForFunction(()=>document.querySelector('.oc-compose textarea')?.value==='queued message')
    assert.equal((await workers())[0].pid,initialPID)
    await button('重启会话').click();await waitForWorker(false,initialPID)
    await page.getByText(/会话已重启 · PID|当前会话已重新连接/).first().waitFor()
    await button('关闭设置').click();await page.locator('.oc-compose textarea:not([readonly])').waitFor()
    const second=(await workers())[0];assert.equal(second.sid,id);assert.notEqual(second.pid,initialPID)
    assert.equal(count,1)
    console.log('idle restart connected',second.pid)
    await start();await page.locator('.oc-compose textarea').fill('draft survives closure')
    await app.evaluate(({app})=>{app.cancelNext=true});await menu('关闭进程并解锁');assert.equal((await workers())[0].busy,true)
    await menu('关闭进程并解锁')
    await button('重新连接').waitFor();await page.getByText('会话进程已关闭，锁已释放',{exact:true}).waitFor()
    assert.equal((await workers()).length,0)
    await page.reload();await button('重新连接').waitFor();assert.equal((await workers()).length,0)
    await button('重新连接').click()
    await page.locator('.oc-compose textarea:not([readonly])').waitFor()
    assert.equal(await page.locator('.oc-compose textarea').inputValue(),'draft survives closure')
    console.log('Stop, PID change, cancel, sidebar busy close, lease release, draft and explicit reconnect OK.')
    const before=(await workers())[0].pid
    await start();await menu('重启会话进程');await waitForWorker(false,before)
    await page.getByText(/会话已重启 · PID|当前会话已重新连接/).first().waitFor()
    assert.equal(count,3)
    const waitingTerminal=await openTerminal()
    await settings();assert(await button('完整重启').isEnabled());assert(await button('全部退出').isEnabled())
    await assert.rejects(call('desktopAction',{action:'quitAll'}),/仍有任务/)
    await choose('完整重启',1);await waitForPlan('restartAll')
    await button('取消等待').waitFor()
    assert.equal(broker(),initialBroker);assert.equal((await call('terminals'))[0].pid,waitingTerminal)
    await call('termClose',term)
    await reopenAfterRestart();assert.notEqual(broker(),initialBroker)
    assertExited(initialBroker);assertExited(waitingTerminal)
    await waitForWorker(false);assert.equal((await workers())[0].sid,id);assert.equal(count,3)
    assert.equal(await call('desktopPlan'),null)
    console.log('Closing the last terminal triggered the waiting restart without replaying work.')

    const idleBroker=broker()
    await settings();await choose('完整重启',1,false);await reopenAfterRestart()
    assert.notEqual(broker(),idleBroker);assertExited(idleBroker)
    await waitForWorker(false);assert.equal((await workers())[0].sid,id);assert.equal(count,3)
    console.log('Idle full restart replaced the daemon and retained history.')
    const busyBroker=broker(),busyPID=(await workers())[0].pid,busyTerminal=await openTerminal()
    await start();await waitForWorker(true)
    const interrupted=stream,composer=page.locator('.oc-compose textarea')
    const followUp='unsent follow-up',steering='unsent steering',draft='draft before immediate restart'
    await composer.fill(followUp);await composer.press('Enter');await chip('排队',followUp).waitFor()
    await composer.fill(steering);await composer.press('Alt+Enter');await chip('引导',steering).waitFor()
    await composer.fill(draft)
    await settings();await choose('完整重启',2);await reopenAfterRestart()
    assert.notEqual(broker(),busyBroker);assertExited(busyBroker);assertExited(busyPID);assertExited(busyTerminal)
    assert(interrupted.destroyed);assert.equal(await call('liveTerminals'),0)
    await waitForWorker(false,busyPID);assert.equal((await workers())[0].sid,id)
    const restored=await page.locator('.oc-compose textarea').inputValue()
    assert.deepEqual(restored.split(/\n+/),[steering,followUp,draft])
    const after=await getQueue()
    assert.deepEqual(after?.steering??[],[]);assert.deepEqual(after?.followUp??[],[])
    assert.equal(count,4)
    console.log('Immediate restart stopped OMP and the terminal. Queued text and draft restored once without replay.')

    const finalBroker=broker(),finalPID=(await workers())[0].pid
    await settings();await choose('全部退出',1,false);await desktopExited()
    assert(!fs.existsSync(brokerFile));assertExited(finalBroker);assertExited(finalPID)
    assert.equal(count,4);assert.deepEqual(errors,[])
    console.log('Idle full quit closed the desktop, daemon and worker.')
  }catch(e){console.error('test failure',e);if(safe&&!page.isClosed())console.error(errors,(await page.locator('body').innerText()).slice(-700));throw e}
  finally{
    if(safe&&!page.isClosed()){
      await app.evaluate(({app})=>app.testDialog?.resolve({response:0,checkboxChecked:false})).catch(()=>{})
      await call('cancelDesktopPlan').catch(()=>{})
      await call('termClose',term).catch(()=>{})
      for(const w of await workers().catch(()=>[]))if(w.busy)await call('workerControl',{id:w.id,sid:w.sid,pid:w.pid,interrupt:true,action:'close'}).catch(()=>{})
      await call('shutdown').catch(()=>{})
    }
    if(app)await app.close().catch(()=>{})
    process.chdir(original);server.close();server.closeAllConnections()
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:5,retryDelay:140})
  }
}
test().then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})
