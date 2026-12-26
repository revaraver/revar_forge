'use strict'
// After npm run build, run node backend/rewind-ui-smoke.cjs from the project root.
// Use the built renderer and real preload. No desktop entry, broker, OMP or HTTP server.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {spawn} = require('node:child_process')
const {once} = require('node:events')
const {randomUUID} = require('node:crypto')
const {fileURLToPath} = require('node:url')
const dist = path.resolve(__dirname,'../dist-v2')
const ui = path.join(dist,'index.html')
const prefix = 'forge-rewind-ui-'

async function launch() {
  assert(fs.existsSync(ui),'Run npm run build first')
  const electron = require('electron')
  const {profile} = require('./fuse-smoke.cjs')
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),prefix))
  try {
    profile(base,path.join(base,'project'),path.join(base,'data'),1)
    const userData = path.join(base,'userData')
    fs.mkdirSync(userData)
    const env = {...process.env,FORGE_REWIND_UI:base,FORGE_OMP:path.join(base,'no-omp.exe'),
      APPDATA:base,LOCALAPPDATA:base,XDG_CONFIG_HOME:base,TEMP:base,TMP:base,TMPDIR:base}
    const child = spawn(electron,[__filename,`--user-data-dir=${userData}`],{
      windowsHide:true,stdio:'inherit',env,timeout:60000
    })
    const [code,signal] = await once(child,'exit')
    assert.equal(code,0,`Offscreen renderer exited with ${code ?? signal}`)
    assert(fs.existsSync(path.join(base,'passed')),'Renderer exited before completing the checks')
    console.log('Rewind UI passed. Forked a busy turn into an offline text/image draft, interrupted twice, cancelled, rejected and retried. History stayed visible through retry and edit.')
  } finally {
    process.chdir(original)
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:180})
  }
}

// The deferred replies alone would exceed a 64 MiB get_entries response. Share
// the payload in memory and only serialize rows actually requested by the UI.
function fixture(wc,base,fail) {
  const {ipcMain} = require('electron')
  const id = randomUUID(), sid = randomUUID(), cwd = path.join(base,'project')
  const session = {id,sid,cwd,live:true,title:'离屏回退测试',source:'omp',updated:Date.now(),file:path.join(base,'.omp','agent','sessions',`${sid}.jsonl`)}
  const image = {type:'image',mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='}
  const lines = ['相同的提问','保留第二行和图片'], text = lines.join('\n')
  const rows = [], start = Date.now()-3000000, payload = 'x'.repeat(65*1024)
  const add = (role,content) => rows.push({role,content,timestamp:start+rows.length*1000,...(role==='assistant' && {stopReason:'stop'})})
  for(let turn=0;turn<1100;turn++) {
    add('user',`历史提问 ${turn}`)
    add('assistant',turn<1024 ? [{type:'text',text:`历史回答 ${turn}`},{type:'thinking',hidden:true,thinking:payload}] : `历史回答 ${turn}`)
  }
  // Same text on the immediately preceding turn makes text-only targeting observable.
  add('user',text)
  add('assistant','应保留的上一条回答')
  const index = rows.length
  const partial = ['第一次尚未完成','重试尚未完成']
  let busy = false, branch, generation = 0
  const pages = new Map()
  function snapshot(sid,state,busy,end) {
    const token = randomUUID(), before = end-96
    pages.set(token,before)
    const messages = Array.from({length:end},(_,i)=>{
      const m = rows[i]
      return i>=before ? m : {role:m.role,timestamp:m.timestamp,hidden:true,deferred:true,
        turn:m.role==='user',content:typeof m.content==='string'?m.content:m.content[0].text}
    })
    return {sid,busy,state,messages,historyPage:{token,before}}
  }
  function begin() {
    const timestamp = start+(index+generation*2)*1000
    rows.push({role:'user',timestamp,content:[{type:'text',text:lines[0]},image,{type:'text',text:lines[1]}]},
      {role:'assistant',timestamp:timestamp+1000,content:partial[generation]})
    busy = true
  }
  begin()
  const state = () => ({sessionId:sid,sessionName:session.title,isStreaming:busy,isSettled:!busy})
  const expected = ['connect','fork','offline','abort','cancel','reject','retry','prompt','reload','connect',
    'abort','edit','reload','connect','recover','reconnect','file-confirm']
  // Keep each IPC outstanding across paints, including the gap between the
  // reload broadcast and the replacement snapshot. No wall-clock race.
  async function during(stage,result) {
    await wc.executeJavaScript(`(${checkPending})(${JSON.stringify(stage)},${index})`).catch(fail)
    return result
  }
  const step = name => assert.equal(name,expected.shift(),`Unexpected or duplicate ${name}`)
  const frame = value => wc.send('forge-event',{type:'rpc',id,frame:value})
  function rpc(p) {
    assert.equal(p.id,id)
    const {cmd} = p
    switch(cmd.type) {
      case 'get_state': return state()
      case 'get_subagents': return {subagents:[]}
      case 'get_available_commands': return {commands:[]}
      case 'get_model_picker': return {rows:[]}
      case 'abort_and_restore_queue': {
        step('abort')
        assert(busy)
        busy = false
        const message = rows.at(-1)
        message.stopReason = 'aborted'
        frame({type:'message_end',messageId:`interrupted-${generation}`,message})
        frame({type:'agent_end',isTerminal:true})
        frame({type:'session_settled'})
        return {steering:[],followUp:[]}
      }
      case 'forge_rewind': {
        assert(!busy)
        const target = {role:'user',timestamp:rows[index].timestamp,text}
        const action = expected[0]
        const retry = action !== 'edit'
        assert.deepEqual(p,{id,cmd:{type:'forge_rewind',sid,action:retry?'retry':'edit',target,...(retry && {images:[image]})}})
        assert(['cancel','reject','retry','edit'].includes(action),'Duplicate rewind')
        step(action)
        if(action==='cancel') return {cancelled:true,sessionId:sid}
        if(action==='reject') return Promise.reject(Error('模拟定位失败'))
        rows.length = index
        if (!retry) return during('edit',{sessionId:sid})
        wc.send('forge-event',{type:'worker',id,sid,busy:true})
        step('prompt')
        generation++
        begin()
        return during('retry',{sessionId:sid,editorText:text,resubmitted:true})
      }
      default: throw Error(`Forbidden RPC ${cmd.type}. Rebuild the UI if it still requests get_entries.`)
    }
  }
  ipcMain.on('forge-broadcast',(event,value)=>{
    assert.equal(event.sender,wc)
    const recover = expected[0]==='recover'
    assert.deepEqual(value,{type:'reload',id,...(!recover && {rewind:true})})
    step(recover ? 'recover' : 'reload')
    wc.send('forge-event',value)
  })
  ipcMain.handle('forge-call',(event,method,p)=>{
    try {
      assert.equal(event.sender,wc)
      switch(method) {
        case 'gestures': return false
        case 'desktopOptions': return {motion:'reduce',bell:'off'}
        case 'windowTheme': return
        case 'info': return {home:base,dataDir:process.env.FORGE_DATA}
        case 'brokerStatus': return {legacy:false}
        case 'projectTree': return {nodes:[],members:{}}
        case 'legacyList': case 'restoreCatalog': return []
        case 'modelCatalog': return {models:[]}
        case 'scopeGet': return {config:{},templates:[],global:{approvalMode:'yolo'}}
        case 'history': return branch ? [branch,session] : [session]
        case 'forkConversation': {
          step('fork')
          assert(busy)
          assert.deepEqual(p.target,{role:'user',timestamp:rows[index].timestamp,text})
          assert.equal(p.id,id)
          assert.equal(p.sid,sid)
          assert(p.title.trim())
          const child = randomUUID()
          branch = {id:child,sid:child,cwd,file:path.join(path.dirname(session.file),`${child}.jsonl`),
            title:p.title,source:'omp',updated:Date.now(),parent:id}
          return during('fork',branch)
        }
        case 'offlineHistory':
          step('offline')
          assert(busy)
          assert.deepEqual(p,{sid:branch.sid,file:branch.file})
          return snapshot(branch.sid,{sessionId:branch.sid,isSettled:true},false,index)
        case 'promptTimes': return {[sid]:rows.at(-2).timestamp}
        case 'workers': case 'nativeModes': case 'agyList': case 'plugins':
        case 'jobs': case 'sidecars': case 'fuseLinks': case 'probeReferences': return []
        case 'compactions': return {rows:[],native:[]}
        case 'fuseState': return {groups:[]}
        case 'connect': {
          const reconnect = expected[0]==='reconnect'
          step(reconnect ? 'reconnect' : 'connect')
          assert.deepEqual(p,{id,cwd,sid,pageHistory:true,...(!reconnect && {existingOnly:true})})
          // The edit has already committed. Fail only its first history read.
          if (expected[0]==='recover') return during('refresh').then(()=>{throw Error('模拟历史同步失败')})
          const current = snapshot(sid,state(),busy,rows.length)
          return generation ? during('refresh',current) : current
        }
        case 'historyPage': {
          assert(Number.isInteger(p.before) && p.before>0 && p.before<=pages.get(p.token))
          const from = Math.max(0,p.before-96)
          return {from,messages:rows.slice(from,p.before)}
        }
        case 'releaseHistory': pages.delete(p.token); return
        case 'ui':
          step('file-confirm')
          assert.deepEqual(p,{id,response:{type:'extension_ui_response',id:'delete-probe',confirmed:true}})
          return
        case 'rpc': return rpc(p)
        default: throw Error(`Unexpected IPC ${method}`)
      }
    } catch(error) { fail(error) }
  })
  return {args:{index,partial,text,title:session.title,src:`data:${image.mimeType};base64,${image.data}`},
    filePrompt(){frame({type:'extension_ui_request',id:'delete-probe',method:'confirm',title:'revar_forge 文件保护',message:'将删除或移动文件\nfixture.txt\n确认允许本次操作？'})},
    finish(){assert.deepEqual(expected,[]);assert.equal(rows.length,index)}}
}

// Run in the renderer. Drive only the visible chat's controls and inspect its DOM.
async function checkPending(stage,index) {
  const frame = () => new Promise(resolve=>requestAnimationFrame(resolve))
  const end = performance.now()+4000
  let ready = false
  while (performance.now()<end) {
    await frame()
    const pane = document.querySelector('.primary-view')
    const kept = pane?.querySelector(`[data-unit="m:${index-1}"] .oc-body`)
    if (!kept?.checkVisibility({visibilityProperty:true,opacityProperty:true}) || !kept.innerText.includes('应保留的上一条回答')) {
      throw Error(`${stage} hid the previous answer`)
    }
    const user = pane.querySelector(`[data-unit="m:${index}"]`)
    let pending
    if (stage==='fork') {
      if (!pane.querySelector('.oc-stop:enabled')) throw Error('Fork blocked the running task')
      pending = user?.querySelector('button[title="从此处创建分支"]:disabled')
    } else {
      const locked = stage==='refresh' ? user?.closest('[inert]') : user?.querySelector('.ot-undo:disabled')
      const status = [...pane.querySelectorAll('[role="status"], .oc-status')].some(el=>
        el.checkVisibility({visibilityProperty:true,opacityProperty:true}) && /回退|生成|发送|更新|同步|加载|读取|刷新|连接/.test(el.innerText))
      pending = locked && status
    }
    if (ready && pending) return
    ready = !!pending
  }
  throw Error(`${stage} did not show an in-place pending action`)
}

async function exercise({index,partial,text,title,src}) {
  const find = selector => document.querySelector(selector)
  const chat = selector => find('.primary-view .oc-chat '+selector)
  const row = i => chat(`[data-unit="m:${i}"]`)
  const editor = () => chat('.oc-compose textarea:not([readonly])')
  const frame = () => new Promise(resolve=>requestAnimationFrame(resolve))
  async function wait(label,read) {
    const end = performance.now()+8000
    while(performance.now()<end) {
      const value = read()
      if(value) return value
      await frame()
    }
    throw Error(`${label} timed out. ${find('.notice')?.textContent || ''}`)
  }
  const check = (value,label) => { if(!value) throw Error(label) }
  const noDraft = () => editor()?.value==='' && !chat('.oc-attachments')
  const stopped = () => row(index+1)?.textContent.includes('已停止') && row(index)?.querySelector('.ot-undo:enabled')
  async function streaming(n) {
    const stop = await wait('streaming snapshot',()=>row(index+1)?.textContent.includes(partial[n]) && noDraft() && chat('.oc-stop:enabled'))
    const fork = 'button[title="从此处创建分支"]:enabled'
    check(row(index)?.querySelector('.ot-undo:disabled'),'Rewind enabled while busy')
    check(row(index)?.querySelector('.oc-user img')?.src===src,'Missing original image')
    check(row(index)?.querySelector(fork) && row(index-1)?.querySelector(fork),'Cannot fork a saved turn while busy')
    check(!row(index+1)?.querySelector(fork),'Fork enabled on a partial reply')
    if (n) check(!row(index+1).textContent.includes(partial[0]) && !row(index+2),'Retry left the old reply in the conversation')
    return stop
  }
  async function checkDraft() {
    await wait('restored text and image',()=>editor()?.value===text && chat('.oc-send:enabled') && chat('.oc-attachments img')?.naturalWidth)
    check(chat('.oc-attachments').children.length===1 && chat('.oc-attachments img').src===src,'Image changed or duplicated')
    check(row(index-1)?.textContent.includes('应保留的上一条回答') && !row(index) && !row(index+1),'Wrong history above the draft')
  }
  async function interrupt(n) {
    const stop = await streaming(n)
    stop.click()
    await wait('interrupted turn',stopped)
  }
  async function open(i) {
    const undo = await wait('bubble rewind',()=>row(i)?.querySelector('.ot-undo:enabled'))
    undo.click()
    const dialog = await wait('rewind dialog',()=>find('dialog.ot-rewind[open]'))
    const select = dialog.querySelector('select')
    check(Number(select.value)===i && select.selectedIndex===select.options.length-1,'Wrong turn selected')
    check(!dialog.querySelector('.ot-restore input').checked,'File restore should be opt-in')
    return dialog
  }
  async function choose(retry) {
    const dialog = await open(index)
    const label = retry ? '重新生成' : '回退并重新编辑'
    const button = [...dialog.querySelectorAll('.ot-choices button')].find(b=>b.textContent.startsWith(label))
    check(button && !button.disabled,label)
    button.click()
    if(retry){
      const submit=await wait('confirm retry',()=>dialog.querySelector('.ot-confirm .primary:enabled'))
      check(document.activeElement===submit,'Retry action should receive focus')
      submit.click()
    }
    await wait('closed dialog',()=>!dialog.open)
  }
  const recent = await wait('recent session',()=>find('.welcome .rec'))
  recent.click()
  await streaming(0)
  row(index).querySelector('button[title="从此处创建分支"]').click()
  await checkDraft()
  const original = await wait('source session',()=>[...document.querySelectorAll('.on-session .on-open')].find(b=>b.title.split('\n')[0]===title && !b.hasAttribute('aria-current')))
  original.click()
  await interrupt(0)
  const dialog = await open(index)
  dialog.querySelector('button[title="取消"]').click()
  await wait('dismissed dialog',()=>!dialog.open && stopped() && noDraft())
  for(const notice of ['已取消回退','模拟定位失败']) {
    await choose(true)
    await wait(notice,()=>find('.notice')?.textContent.includes(notice) && stopped() && noDraft())
  }
  await choose(true)
  await interrupt(1)
  await choose(false)
  const reconnect = await wait('read failure with recovery',()=>{
    const alert = find('.primary-view [role="alert"]')
    return alert?.innerText.includes('模拟历史同步失败') && alert.querySelector('button:enabled')
  })
  check(row(index+1)?.innerText.includes(partial[1]) && row(index)?.closest('[inert]'),'Stale snapshot disappeared or became editable')
  reconnect.click()
  await checkDraft()
  check(document.activeElement===editor(),'Recovered draft is not ready for typing')
  const history = await open(index-2)
  check(history.querySelector('select').options.length===index/2,'Earlier questions lost or duplicated')
  history.querySelector('button[title="取消"]').click()
  await wait('return to draft',()=>!history.open && editor())
  await frame()
  await checkDraft()
}

async function run() {
  require('./smoke-host.cjs') // Suppress native dialogs and external shell actions.
  const {app,BrowserWindow,session} = require('electron')
  const base = process.env.FORGE_REWIND_UI
  assert(base && path.basename(base).startsWith(prefix))
  for(const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA']) assert.equal(process.env[key],base)
  assert.equal(process.env.FORGE_DATA,path.join(base,'data'))
  assert.equal(process.env.FORGE_OMP,path.join(base,'no-omp.exe'))
  const userData = path.join(base,'userData')
  app.setPath('userData',userData)
  app.setPath('sessionData',userData)
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('disable-background-networking')
  app.commandLine.appendSwitch('disable-component-update')
  app.commandLine.appendSwitch('no-proxy-server')
  app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')
  const fail = error => { console.error(String(error.stack||error).slice(0,1600));app.exit(1) }
  setTimeout(()=>fail(Error('Rewind smoke timed out')),45000).unref()
  await app.whenReady()
  const isolated = session.fromPartition('rewind-ui-'+randomUUID())
  isolated.setPermissionRequestHandler((wc,permission,reply)=>reply(false))
  isolated.setPermissionCheckHandler(()=>false)
  isolated.webRequest.onBeforeRequest((request,reply)=>{
    const url = new URL(request.url)
    const file = url.protocol==='file:' && !url.host && path.relative(dist,fileURLToPath(url))
    const local = file && !path.isAbsolute(file) && !file.startsWith('..')
    const allow = local || url.protocol==='data:' || url.protocol==='blob:'
    reply({cancel:!allow})
    if(!allow) fail(Error(`Blocked ${url.protocol} request`))
  })
  const win = new BrowserWindow({width:1550,height:1000,show:false,focusable:false,skipTaskbar:true,
    webPreferences:{session:isolated,offscreen:true,backgroundThrottling:false,disableDialogs:true,
      preload:path.resolve(__dirname,'../preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false}})
  const wc = win.webContents
  win.on('show',()=>fail(Error('Hidden window became visible')))
  win.on('focus',()=>fail(Error('Hidden window gained focus')))
  wc.setWindowOpenHandler(()=>({action:'deny'}))
  wc.on('will-navigate',event=>event.preventDefault())
  wc.on('render-process-gone',(_,details)=>fail(Error(details.reason)))
  wc.setAudioMuted(true)
  wc.setFrameRate(60)
  const test = fixture(wc,base,fail)
  await win.loadFile(ui)
  await wc.executeJavaScript(`(${exercise})(${JSON.stringify(test.args)})`)
  test.filePrompt()
  const waitDialog=async visible=>{
    const end=Date.now()+4000
    while(Date.now()<end){
      if(await wc.executeJavaScript('!!document.querySelector(".oc-dialog")')===visible)return
      await new Promise(resolve=>setTimeout(resolve,20))
    }
    throw Error('File confirmation visibility did not change')
  }
  await waitDialog(true)
  assert(await wc.executeJavaScript('document.activeElement.matches(".oc-dialog .primary")'))
  // Dispatch to the offscreen renderer without bringing an OS window forward.
  wc.debugger.attach('1.3')
  try {
    for(const type of ['keyDown','keyUp'])await wc.debugger.sendCommand('Input.dispatchKeyEvent',{
      type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:type==='keyDown'?'\r':''})
  } finally { wc.debugger.detach() }
  await waitDialog(false)
  test.finish()
  assert(!win.isVisible() && !win.isFocused() && !win.isFocusable())
  fs.writeFileSync(path.join(base,'passed'),'ok')
  app.exit(0)
}

if(process.versions.electron) run().catch(error=>{console.error(error);require('electron').app.exit(1)})
else launch().catch(error=>{console.error(error);process.exitCode=1})
