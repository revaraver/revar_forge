'use strict'
// node backend/send-latency-ui-smoke.cjs  (FORGE_SEND_DIST defaults to dist-v2)
// FORGE_SEND_CONNECT_MS=2000..15000. Positions are CSS pixels in .oc-scroll.
// Only load static files. The desktop entry, preload, broker and OMP never run.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {randomUUID} = require('node:crypto')
const {pathToFileURL,fileURLToPath} = require('node:url')

async function hiddenHost() {
  require('./smoke-host.cjs')
  const {app,BrowserWindow,session} = require('electron')
  app.setPath('userData',process.env.HOME)
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('disable-background-networking')
  await app.whenReady()
  const isolated = session.fromPartition('send-'+randomUUID())
  const dist = process.env.FORGE_SEND_DIST
  isolated.webRequest.onBeforeRequest(({url},reply)=>{
    const target = new URL(url)
    const file = target.protocol==='file:' && !target.host && path.relative(dist,fileURLToPath(target))
    const local = file && !path.isAbsolute(file) && !file.startsWith('..')
    reply({cancel:!local && !['about:','data:','blob:'].includes(target.protocol)})
  })
  const win = new BrowserWindow({width:1440,height:900,show:false,focusable:false,skipTaskbar:true,
    webPreferences:{session:isolated,offscreen:true,backgroundThrottling:false,disableDialogs:true,
      sandbox:true,contextIsolation:true,nodeIntegration:false}})
  const fail = ()=>{console.error('Unexpected visible or focused window');app.exit(1)}
  win.on('show',fail);win.on('focus',fail)
  if(win.isVisible() || win.isFocused() || win.isFocusable()) fail()
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  win.webContents.setFrameRate(60)
  await win.loadURL('about:blank')
}

// Installed before the renderer imports window.forge. Use the same monotonic
// clock for the real keydown, mock call boundaries and rendered positions.
function install({base,cwd,id,file,text,reply,connectMs,preserveScroll=false}) {
  const failure = location.search==='?failure'
  const scrollTest = location.search==='?scroll'
  const session = {id,sid:id,cwd,file,source:'omp',live:false,title:'离线首发',updated:Date.now()}
  const history = Array.from({length:40},(_,i)=>({role:i%2?'assistant':'user',
    content:`离线历史 ${i}`,timestamp:session.updated-(40-i)*1000}))
  const state = {sessionId:id,sessionName:session.title,isStreaming:false,isSettled:true}
  const snapshot = ()=>structuredClone({sid:id,state,messages:history,busy:false})
  const listeners = new Set(), delay = ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const emit = event=>{for(const fn of listeners) fn(event)}
  const frame = value=>emit({type:'rpc',id,frame:value})
  const trace = window.sendTrace = {events:[],changes:[],errors:[],done:false}
  const error = message=>{trace.errors.push(message);throw Error(message)}
  const chat = selector=>document.querySelector('.primary-view .oc-chat '+selector)
  let start, previous, connected = false, prompted = false, offline = false
  function sample(stage) {
    const ms = Math.round(performance.now()-start)
    const scroll = chat('.oc-scroll'), view = scroll?.getBoundingClientRect()
    const users = [...(scroll?.querySelectorAll('.oc-user .oc-body') || [])].filter(el=>el.textContent===text)
    const bubble = users[0], rect = bubble?.getBoundingClientRect()
    function visible(el) {
      if(!view || !el?.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false
      const r = el.getBoundingClientRect()
      return r.width>0 && r.height>0 && r.bottom>Math.max(0,view.top) && r.top<Math.min(innerHeight,view.bottom)
        && r.right>Math.max(0,view.left) && r.left<Math.min(innerWidth,view.right)
    }
    const last = [...(scroll?.querySelectorAll('.oc-assistant .oc-body') || [])]
      .find(el=>el.textContent.trim()===history.at(-1).content)
    const thinking = [...(scroll?.querySelectorAll('[role="status"]') || [])]
      .some(el=>el.textContent.includes('思考中') && visible(el))
    const status = chat('.oc-status')
    const point = {count:users.length,visible:visible(bubble),waiting:visible(status)?status.textContent.trim():'',
      thinking,previousY:visible(last)?last.getBoundingClientRect().top-view.top:null,
      x:rect?rect.left-view.left:null,y:rect?rect.top-view.top:null,
      fromBottom:rect?Math.round(view.bottom-rect.bottom):null,echoed:!!bubble?.closest('[data-unit]')}
    const key = JSON.stringify(point)
    if(stage || previous!==key) trace.changes.push({ms,stage:stage||'frame',...point})
    previous = key
    if(stage && stage!=='200ms') trace.events.push(stage)
  }
  window.addEventListener('keydown',e=>{
    if(e.key!=='Enter' || !e.target.matches('.oc-compose textarea')) return
    start = performance.now()
    sample('Enter')
    setTimeout(()=>sample('200ms'),200)
    requestAnimationFrame(function tick(){
      if(trace.done) return
      sample()
      requestAnimationFrame(tick)
    })
  },true)
  async function finish() {
    await delay(350)
    sample('final')
    trace.draft = chat('.oc-compose textarea:not([readonly])')?.value
    trace.replies = [...document.querySelectorAll('.primary-view .oc-assistant .oc-body')].filter(el=>el.textContent.trim()===reply).length
    trace.done = true
  }
  async function respond() {
    // Leave time to paint the stale snapshot before any user echo can rescue it.
    await delay(200)
    sample('connected')
    if(scrollTest) chat('.oc-scroll').scrollTop -= 16
    await delay(250)
    sample('user.start')
    frame({type:'agent_start'})
    const user = {role:'user',timestamp:Date.now(),content:[{type:'text',text}]}
    frame({type:'message_start',messageId:'user-1',message:user})
    await delay(150)
    sample('user.end')
    frame({type:'message_end',messageId:'user-1',message:user})
    await delay(450)
    sample('assistant.start')
    const assistant = {role:'assistant',timestamp:Date.now(),content:[]}
    const empty = {type:'thinking',thinking:'',summary:false}
    frame({type:'message_start',messageId:'assistant-1',message:assistant})
    frame({type:'message_update',messageId:'assistant-1',message:{...assistant,content:[empty]},
      assistantMessageEvent:{type:'thinking_start',contentIndex:0}})
    await delay(450)
    sample('assistant.text')
    const answer = {...assistant,content:[empty,{type:'text',text:reply}]}
    frame({type:'message_update',messageId:'assistant-1',message:answer,
      assistantMessageEvent:{type:'text_delta',contentIndex:1,delta:reply}})
    await delay(100)
    frame({type:'message_end',messageId:'assistant-1',message:{...answer,stopReason:'stop'}})
    frame({type:'agent_end',isTerminal:true})
    frame({type:'session_settled'})
    await finish()
  }
  async function call(method,p={}) {
    switch(method) {
      case 'info': return {home:base,dataDir:base,defaultWork:cwd}
      case 'desktopOptions': return {motion:'reduce',bell:'off'}
      case 'windowTheme': return
      case 'brokerStatus': return {legacy:false}
      case 'restoreCatalog': return [{provider:'test',id:'local'}]
      case 'scopeGet': return {config:{},templates:[],global:{approvalMode:'yolo'}}
      case 'projectTree': return {nodes:[],members:{}}
      case 'history': return [session]
      case 'promptTimes': return {[id]:history.at(-2).timestamp}
      case 'workers': case 'nativeModes': case 'agyList': case 'plugins': case 'legacyList':
      case 'jobs': case 'sidecars': case 'fuseLinks': case 'probeReferences': return []
      case 'compactions': return {rows:[],native:[]}
      case 'fuseState': return {groups:[]}
      case 'offlineHistory':
        if(p.sid!==id || p.file!==file || start!=null) error('Unexpected offlineHistory')
        offline = true
        return snapshot()
      case 'connect':
        if(!offline || start==null || p.id!==id || p.sid!==id || p.existingOnly || trace.events.includes('connect')) error('Unexpected connect')
        sample('connect')
        await delay(scrollTest ? 250 : failure ? 500 : connectMs)
        if(failure) {
          sample('connect.failed')
          void finish()
          throw Error('模拟连接失败')
        }
        sample('connect.return')
        connected = true
        return snapshot()
      case 'rpc':
        if(!connected || p.id!==id) error(`Premature RPC ${p.cmd.type}`)
        switch(p.cmd.type) {
          case 'get_state': return state
          case 'get_subagents': return {subagents:[]}
          case 'get_available_commands': return {commands:[]}
          case 'prompt':
            if(prompted || p.cmd.message!==text) error('Incorrect or duplicate prompt')
            prompted = true
            sample('prompt')
            void respond()
            return {agentInvoked:true}
          default: error(`Unexpected RPC ${p.cmd.type}`)
        }
      default: error(`Unexpected call ${method}`)
    }
  }
  if (!preserveScroll) localStorage.clear()
  localStorage.setItem('forge.last',JSON.stringify(id))
  window.forge = {call,emit,on(fn){listeners.add(fn);return ()=>listeners.delete(fn)}}
}

async function exercise(page,url,mode,text) {
  const failure = mode==='failure'
  await page.goto(url+'?'+mode)
  const chat = page.locator('.primary-view .oc-chat')
  await chat.locator('.oc-assistant').getByText('离线历史 39',{exact:true}).waitFor()
  const input = chat.locator('.oc-compose textarea:not([readonly])')
  await input.fill(text)
  await chat.locator('.oc-send:enabled').waitFor()
  await input.press('Enter')
  await page.waitForFunction(()=>window.sendTrace.done || window.sendTrace.errors.length)
  const {events,changes,errors,draft,replies,done} = await page.evaluate(()=>window.sendTrace)
  console.log(mode)
  for(const point of changes) console.log(JSON.stringify(point))
  assert.deepEqual(errors,[])
  assert(done)
  assert.deepEqual(events,failure?['Enter','connect','connect.failed','final']:
    ['Enter','connect','connect.return','prompt','connected','user.start','user.end','assistant.start','assistant.text','final'])
  const final = changes.at(-1)
  assert.equal(draft,failure?text:'')
  assert.equal(replies,failure?0:1)
  assert.equal(final.waiting,'')
  assert.equal(final.count,failure?0:1)
  if(failure) return console.log('Connect failure passed, draft restored')
  assert(final.echoed,'Final user message is still an optimistic preview')
  const first = changes.findIndex(p=>p.visible)
  const ready = changes.findIndex(p=>p.visible && p.waiting)
  assert(ready>=0 && Math.abs(changes[ready].previousY-changes[0].previousY)<=1,'First frame displaced the previous answer despite available space')
  if(mode==='success')assert(Math.abs(final.previousY-changes[0].previousY)<=1,'Short reply did not use available space')
  const beforeReply = changes.findIndex(p=>p.stage==='assistant.start')
  assert(changes[beforeReply].echoed,'Missing RPC user echo before assistant reply')
  // Compare against the last sample before dispatch, including the very first
  // rendered frame and any transient movement before the next RPC phase.
  const problems = []
  function stable(label,from,to,appeared) {
    const baseline = changes[from], samples = changes.slice(from+1,to+1)
    const shown = samples.find(appeared)
    if(!shown) return problems.push(`Missing ${label}`)
    for(const key of ['y','previousY']) {
      const delta = p=>p[key]==null || baseline[key]==null ? Infinity : p[key]-baseline[key]
      const worst = samples.reduce((a,b)=>Math.abs(delta(a))>=Math.abs(delta(b))?a:b)
      console.log(`${label} ${key} ${baseline[key]} -> ${shown[key]} at ${shown.ms} ms, delta ${delta(shown)} px`)
      if(Math.abs(delta(worst))>1) problems.push(`${label} ${key} moved ${delta(worst)} px at ${worst.ms} ms (limit 1 px)`)
    }
  }
  const userStart=changes.findIndex(p=>p.stage==='user.start')
  if(mode==='scroll') {
    const offset=changes[userStart].previousY-changes.find(p=>p.stage==='connected').previousY
    assert(Math.abs(offset-16)<=1,`Scroll up was cancelled (${offset}px)`)
    assert(Math.abs(final.previousY-changes[userStart].previousY)<=1,'Streaming displaced the reading position')
    await chat.locator('.oc-jump').click()
    await page.waitForFunction(()=>{const s=document.querySelector('.primary-view .oc-scroll');return s.scrollHeight-s.clientHeight-s.scrollTop<=2})
  } else if(ready>=0 && ready<userStart) {
    stable('snapshot',ready,userStart,p=>p.stage==='connected')
    const firstText=changes.find(p=>p.ms>changes.find(c=>c.stage==='assistant.text').ms && !p.thinking)
    assert(firstText && Math.abs(firstText.y-final.y)<=1,'Reply settlement caused a jump')
  }
  stable('user echo',userStart,beforeReply,p=>p.echoed)
  stable('思考中',beforeReply,changes.findIndex(p=>p.stage==='assistant.text'),p=>p.thinking)
  if(ready<0 || changes[ready].ms>200) problems.push(`User bubble + waiting feedback took ${changes[ready]?.ms ?? 'unobserved'} ms (limit 200 ms)`)
  for(let i=first;i<changes.length;i++) {
    const p = changes[i]
    if(!p.visible || p.count!==1) problems.push(`User message lost or duplicated at ${p.ms} ms (${p.stage})`)
    if(ready>=0 && i>=ready && i<=beforeReply && !p.waiting) problems.push(`Waiting feedback lost at ${p.ms} ms (${p.stage})`)
  }
  assert(!problems.length,problems.join('\n'))
}

async function test() {
  const launchDesktop = require('./smoke-launch.cjs')
  const dist = path.resolve(process.env.FORGE_SEND_DIST || path.join(__dirname,'../dist-v2'))
  const ui = path.join(dist,'index.html')
  assert(fs.existsSync(ui),`Missing ${ui}. Set FORGE_SEND_DIST to the built renderer directory.`)
  const connectMs = Number(process.env.FORGE_SEND_CONNECT_MS || 2500)
  assert(Number.isInteger(connectMs) && connectMs>=2000 && connectMs<=15000,'FORGE_SEND_CONNECT_MS must be 2000..15000')
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-send-ui-'))
  const cwd = path.join(base,'project'), id = randomUUID(), text = '冷启动首发 SEND_LATENCY_01'
  const env = {...process.env,HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,XDG_CONFIG_HOME:base,
    FORGE_DATA:path.join(base,'data'),FORGE_OMP:path.join(base,'no-omp.exe'),FORGE_SEND_DIST:dist,NODE_OPTIONS:''}
  delete env.ELECTRON_RUN_AS_NODE
  let app
  try {
    fs.mkdirSync(cwd)
    app = await launchDesktop({entry:__filename,env})
    const page = await app.firstWindow({timeout:10000}), errors = []
    page.setDefaultTimeout(connectMs+9000)
    page.on('pageerror',error=>errors.push(error))
    await page.addInitScript(install,{base,cwd,id,file:path.join(base,id+'.jsonl'),text,reply:'SEND_LATENCY_REPLY',connectMs})
    for(const mode of ['success','scroll','failure']) {
      try { await exercise(page,pathToFileURL(ui).href,mode,text) }
      catch(error) {
        if(error.name==='TimeoutError') console.error(await page.evaluate(()=>window.sendTrace).catch(()=>null))
        errors.push(error)
      }
    }
    if(errors.length) throw new AggregateError(errors,'Send latency smoke failed')
    console.log('Send latency UI passed')
  } finally {
    if(app) await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:150})
  }
}

if(process.versions.electron) hiddenHost().catch(error=>{console.error(error);require('electron').app.exit(1)})
else if(require.main===module) test().catch(error=>{console.error(error);process.exitCode=1})
else module.exports={install}
