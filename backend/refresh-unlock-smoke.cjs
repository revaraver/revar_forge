// node backend/refresh-unlock-smoke.cjs — real CLI lease and the existing Electron renderer.
'use strict'
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http')
const {spawn,execFileSync}=require('node:child_process'),{createInterface}=require('node:readline')
const {once}=require('node:events'),{randomUUID}=require('node:crypto'),assert=require('node:assert/strict')
const launchDesktop=require('./smoke-launch.cjs'),{profile}=require('./fuse-smoke.cjs')

async function within(promise,label){
  let timer
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timed out')),15000)})
  try{return await Promise.race([promise,timeout])}finally{clearTimeout(timer)}
}

async function test(){
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-refresh-'))
  const cwd=path.join(base,'project'),dataDir=path.join(base,'data'),id=randomUUID()
  const title='Refresh after CLI exit',marker='CLI history marker',draft='unsent draft after unlock'
  const errors=[]
  let requests=0
  const server=http.createServer((req,res)=>{
    if(req.method==='POST')requests++
    res.writeHead(404);res.end()
  })
  let daemon,stopped,cli,closed,app,page,safe=false
  const call=method=>page.evaluate(method=>window.forge.call(method),method)
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');profile(base,cwd,dataDir,server.address().port)
    // Cross-process lease probes require a daemon. Use a separate endpoint for
    // this CLI, the desktop bridge and the two independent lease checks.
    process.env.OMP_DAEMON_DIR=path.join(base,'daemon')
    process.env.OMP_DAEMON_IDLE_GRACE_MS='3000'
    daemon=spawn(process.env.FORGE_OMP,['__omp_worker_daemon'],{cwd,windowsHide:true,stdio:'ignore'})
    stopped=once(daemon,'close')
    await once(daemon,'spawn')
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    const dir=path.join(process.env.PI_CODING_AGENT_DIR,'sessions','-project'),now=Date.now(),timestamp=new Date(now).toISOString()
    fs.mkdirSync(dir,{recursive:true})
    const rows=[{type:'session',version:3,id,cwd,timestamp,title},
      {type:'message',id:'00000001',parentId:null,timestamp,message:{role:'user',attribution:'user',content:marker,timestamp:now}}]
    fs.writeFileSync(path.join(dir,timestamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
    cli=spawn(process.env.FORGE_OMP,['--offline','--no-title','--no-lsp','--no-context-files','--no-skills','--no-rules',
      '--mode','rpc-ui','--resume',id],{cwd,windowsHide:true,stdio:['pipe','pipe','ignore']})
    closed=once(cli,'close')
    const ready=Promise.withResolvers()
    const lines=createInterface({input:cli.stdout,crlfDelay:Infinity})
    cli.stdin.on('error',ready.reject)
    lines.on('line',line=>{
      try{
        const frame=JSON.parse(line)
        if(frame.type==='ready')cli.stdin.write(JSON.stringify({type:'get_state',id:'state'})+'\n')
        if(frame.type==='response'&&frame.id==='state'){
          assert.equal(frame.data?.sessionId,id,'OMP resumed a different session')
          ready.resolve()
        }
      }catch(e){ready.reject(e)}
    })
    await within(Promise.race([ready.promise,closed.then(()=>{throw Error('OMP exited before ready')})]),'OMP startup')
    const held=()=>{
      const lease=JSON.parse(execFileSync(process.env.FORGE_OMP,['session','lease','--json','--',id],{
        cwd,windowsHide:true,encoding:'utf8',timeout:10000,stdio:['ignore','pipe','ignore']}))
      assert.deepEqual(lease.unknown,[])
      return lease.held.includes(id)
    }
    assert(held(),'external CLI did not hold session lease')
    app=await launchDesktop()
    page=await app.firstWindow();page.setDefaultTimeout(15000)
    page.on('pageerror',e=>{if(errors.length<3)errors.push((e.stack||e.message).slice(0,1200))})
    assert.equal((await call('info')).dataDir,dataDir);safe=true
    console.log('Renderer',await page.locator('script[type=module][src]').first().getAttribute('src'))
    const refresh=page.getByRole('button',{name:'刷新会话',exact:true})
    const history=page.locator('.primary-view .oc-scroll').getByText(marker,{exact:true})
    const editor=page.locator('.primary-view .oc-compose textarea:visible')
    await page.locator('.on-session .on-open').filter({hasText:title}).click()
    await page.locator('.primary-view .locked').waitFor()
    await page.locator('.primary-view .oc-archive').waitFor()
    await history.waitFor();assert.equal(await editor.count(),0);assert.deepEqual(await call('workers'),[])
    // Even a stale editable row must not be able to remove a CLI-owned file.
    const row=(await call('history')).find(row=>row.id===id)
    assert(row.held&&fs.existsSync(row.file)&&row.file.startsWith(base+path.sep))
    const journal=fs.readFileSync(row.file)
    const locked=await page.evaluate(async row=>{
      try{await window.forge.call('deleteSession',row);return ''}catch(error){return error.message}
    },row)
    assert.match(locked,/占用/)
    assert(held());assert.deepEqual(fs.readFileSync(row.file),journal)
    console.log('CLI-owned journal remained unchanged and locked after deletion was refused')
    cli.stdin.end()
    assert.deepEqual(await within(closed,'OMP shutdown'),[0,null])
    assert(!held(),'external CLI did not release session lease')
    console.log('Read-only history visible, external OMP exited normally')
    await refresh.click()
    await page.waitForFunction(()=>!document.querySelector('#root')?.childElementCount||!!document.querySelector('.primary-view .oc-compose textarea'))
    assert.deepEqual(errors,[])
    assert(await page.locator('#root > *').count(),'renderer unmounted after lease release')
    await history.waitFor()
    await page.locator('.primary-view .oc-compose textarea:not([readonly]):enabled').waitFor()
    assert(await editor.isEditable())
    assert.equal(await page.locator('.primary-view .locked, .primary-view .oc-archive').count(),0)
    assert.deepEqual(await call('workers'),[])
    await editor.fill(draft);await refresh.click()
    await refresh.and(page.locator(':enabled')).waitFor()
    assert.equal(await editor.inputValue(),draft)
    await page.reload();await history.waitFor()
    await page.waitForFunction(value=>document.querySelector('.primary-view .oc-compose textarea')?.value===value,draft)
    assert.deepEqual(errors,[]);assert.equal(requests,0)
    console.log('History, editor, draft, and same session restored without page errors or model requests')
  }catch(error){
    if(errors.length)console.error('Renderer failure',errors[0])
    throw error
  }finally{
    server.close();server.closeAllConnections()
    if(cli&&cli.exitCode===null&&cli.signalCode===null){
      cli.stdin.end()
      await within(closed,'OMP cleanup').catch(async()=>{cli.kill();await closed})
    }
    try{
      // A failed render can leave the page unable to issue a shutdown request.
      if(safe&&fs.existsSync(path.join(dataDir,'broker.json'))){
        assert.equal(require('./locations.cjs').dataDir,dataDir)
        const bridge=require('./client.cjs')(()=>{})
        await within(bridge('shutdown'),'Desktop shutdown')
      }
    }finally{
      if(app)await within(app.close(),'Electron exit').catch(()=>{app.process().kill()})
      if(daemon&&daemon.exitCode===null&&daemon.signalCode===null){
        daemon.kill();await stopped
      }
      process.chdir(original)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:5,retryDelay:140})
    }
  }
}
test().then(()=>process.exit(0),error=>{console.error(String(error.stack||error).slice(0,3000));process.exit(1)})
