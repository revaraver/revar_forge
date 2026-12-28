'use strict'
// node backend/project-drag-ui-smoke.cjs  (FORGE_SEND_DIST defaults to dist-v2)
// Load only the built renderer. No desktop entry, preload, broker or real projects.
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
  const isolated = session.fromPartition('project-drag-'+randomUUID())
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

// Each project has a one-letter ID and name. Only parent links live on the
// mock server. Sibling order must come from the real sidebar's local layout.
function install({base,cwd}) {
  // Keep the mock server across renderer reloads, separately from the real layout.
  const treeKey = 'dragSmoke.parents'
  let parents = JSON.parse(sessionStorage.getItem(treeKey)) || {A:null,B:'A',C:'B',D:'A',E:null,F:'E',G:'E',H:null,I:'H'}
  const key = 'forge.sidebar.v1'
  const listeners = new Set()
  const emit = event=>{for(const fn of listeners) fn(event)}
  const trace = {edits:[],reads:0,writes:[],errors:[]}
  const mock = window.dragSmoke = {trace,layout:()=>JSON.parse(localStorage.getItem(key))}
  function publish(projectId) {
    sessionStorage.setItem(treeKey,JSON.stringify(parents))
    emit({type:'scopeChanged',scope:'project',tree:true,projectId})
  }
  mock.add = additions => {
    // New projects arrive first from the server. Manual order must append them.
    parents = {...additions,...parents}
    publish()
  }
  mock.extend = () => {
    for (let i=0;i<90;i++) parents['long'+i] = null
    emit({type:'scopeChanged',scope:'project',tree:true})
  }
  function tree() {
    const nodes = Object.entries(parents).map(([id,parentId])=>{
      const path = []
      for(let p=id;p!==null;p=parents[p]) path.unshift(p)
      return {id,name:id,parentId,cwd:parentId===null ? cwd : '',workDir:cwd,path}
    })
    return {nodes,members:{}}
  }
  function unexpected(message) {
    trace.errors.push(message)
    throw Error(message)
  }
  async function call(method,p={}) {
    switch(method) {
      case 'info': return {home:base,dataDir:base,defaultWork:cwd}
      case 'desktopOptions': return {motion:'reduce',bell:'off'}
      case 'windowTheme': return
      case 'brokerStatus': return {legacy:false}
      case 'scopeGet': return {config:{},templates:[],global:{approvalMode:'yolo'}}
      case 'history': case 'workers': case 'nativeModes': case 'agyList': case 'plugins': case 'legacyList':
      case 'jobs': case 'sidecars': case 'fuseLinks': case 'probeReferences': return []
      case 'compactions': return {rows:[],native:[]}
      case 'fuseState': return {groups:[]}
      case 'projectTree': trace.reads++;return tree()
      case 'projectEdit': {
        trace.edits.push(structuredClone(p))
        const {action,projectId,parentId,expectedParentId} = p
        if(action!=='move' || !Object.hasOwn(parents,projectId) || parents[projectId]!==expectedParentId ||
          (parentId!==null && !Object.hasOwn(parents,parentId))) unexpected(`Invalid move ${JSON.stringify(p)}`)
        for(let id=parentId;id!==null;id=parents[id]) {
          if(id===projectId) unexpected('Cyclic move reached projectEdit')
        }
        if(mock.failNext) {
          mock.failNext = false
          return new Promise((_,reject)=>{mock.rejectMove = ()=>reject(Error('模拟移动保存失败'))})
        }
        parents[projectId] = parentId
        publish(projectId)
        return {...tree(),projectId}
      }
      default: unexpected(`Unexpected call ${method}`)
    }
  }
  if(localStorage.getItem(key)===null) localStorage.setItem(key,JSON.stringify({source:'omp',groupBy:'default',sortBy:'default',
    projectOrder:{omp:Object.keys(parents).map(id=>'project:'+id),agy:['dir:unrelated']},
    meta:{'session:unrelated':{order:7}}}))
  // Observe even temporary writes that a rollback could hide from a final read.
  const setItem = Storage.prototype.setItem
  Storage.prototype.setItem = function(name,value) {
    if(this===localStorage && name===key) trace.writes.push(JSON.parse(value))
    return setItem.call(this,name,value)
  }
  window.forge = {call,emit,on(fn){listeners.add(fn);return ()=>listeners.delete(fn)}}
}

// Run in Chromium. Re-resolve rows by ID and measure each event against the
// live target, because the virtualizer can move or replace rows during preview.
async function drag({from,to,at,finish,hover,invalid,shortcut}) {
  const scope = shortcut ? '.on-row[data-shortcut="project"]' : '.on-row:not([data-shortcut])'
  const group = id=>document.querySelector(`${scope} .on-group[data-project-id="${id}"]`)
  const target = ()=>to===null ? document.querySelector('.on-project-tree') : group(to)
  const source = group(from), dataTransfer = new DataTransfer()
  const frame = ()=>new Promise(resolve=>requestAnimationFrame(resolve))
  const trace = window.dragSmoke.trace
  const edits = trace.edits.length
  trace.writes = []
  function fire(el,type,fraction) {
    const rect = el?.getBoundingClientRect()
    // A collapsed destination can temporarily unmount the source row.
    if(type!=='dragend' && (!rect?.width || !rect.height)) throw Error(`Missing ${type} target for ${from} -> ${to}`)
    const event = new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer,
      clientX:rect.left+rect.width/2,clientY:rect.top+rect.height*fraction})
    el.dispatchEvent(event)
    return event.defaultPrevented
  }
  if(!source?.draggable) throw Error(`Project ${from} is not draggable`)
  fire(source,'dragstart',0.5)
  if(!dataTransfer.types.length) throw Error('No project drag data')
  await frame()
  const start = performance.now()
  fire(target(),'dragenter',at)
  if(!fire(target(),'dragover',at) && !invalid) throw Error(`Drop not accepted for ${from} -> ${to}`)
  await frame()
  await frame()
  if(hover) {
    const expanded = ()=>target().querySelector('.on-toggle').getAttribute('aria-expanded')==='true'
    let lastOver = start
    while(!expanded() && performance.now()-start<900) {
      await frame()
      if(performance.now()-lastOver>=100) {
        fire(target(),'dragover',at)
        lastOver = performance.now()
      }
    }
    const elapsed = performance.now()-start
    if(!expanded() || elapsed<450 || elapsed>900) throw Error(`Expected expansion near 500ms, observed ${elapsed}ms`)
    await frame()
    if(!group(hover)?.getBoundingClientRect().height) throw Error(`Missing child ${hover} after expansion`)
  }
  if(trace.edits.length!==edits) throw Error('projectEdit called before drop')
  if(finish==='escape') {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}))
    await frame()
    // A late drop with the original transfer must no longer commit this drag.
  }
  if(finish!=='dragend') fire(target(),'drop',at)
  fire(group(from) || source,'dragend',0.5)
}

async function snapshot(page) {
  return page.evaluate(async()=>{
    // Let React flush the tree refresh, virtual rows and storage effects.
    for(let i=0;i<3;i++) await new Promise(resolve=>requestAnimationFrame(resolve))
    const {trace,layout} = window.dragSmoke
    const groups = [...document.querySelectorAll('.on-group[data-project-id]')]
      .sort((a,b)=>a.getBoundingClientRect().top-b.getBoundingClientRect().top)
    const rows = [], shortcuts = []
    for(const el of groups) {
      const kind = el.closest('.on-row').dataset.shortcut
      if(kind) {
        if(rows.length) throw Error('Shortcut below the original project tree')
        shortcuts.push([kind,el.dataset.projectId])
      } else rows.push([el.dataset.projectId,el.querySelector('.on-name').title])
    }
    return {...trace,layout:layout(),rows,shortcuts}
  })
}

// Paths encode both the rendered parent chain and the expected visual order.
function expectRows(state,paths,shortcuts=[]) {
  assert.deepEqual(state.errors,[])
  assert.deepEqual(state.shortcuts,shortcuts)
  const list = paths.split(' ')
  assert.deepEqual(state.rows,list.map(p=>[p.at(-1),[...p].join(' / ')]))
  return list
}

function expectTree(state,paths) {
  const list = expectRows(state,paths)
  const order = state.layout.projectOrder.omp
  assert.deepEqual([...order].sort(),list.map(p=>'project:'+p.at(-1)).sort())
  for(const parent of new Set(list.map(p=>p.slice(0,-1)))) {
    const siblings = list.filter(p=>p.slice(0,-1)===parent).map(p=>'project:'+p.at(-1))
    assert.deepEqual(order.filter(key=>siblings.includes(key)),siblings,`Saved order under ${parent || 'root'}`)
  }
}

async function exerciseManual(page,perform,edits) {
  const menu = page.getByRole('menu')
  const sort = page.locator('.forge-nav .on-section .on-sort')
  const radio = name=>menu.getByRole('menuitemradio',{name,exact:true})
  const grouping = page.locator('.forge-nav .on-group-mode')
  const row = id=>page.locator(`.on-row:not([data-shortcut]) .on-group[data-project-id="${id}"]`)
  const shortcut = id=>page.locator(`.on-row[data-shortcut="project"] .on-group[data-project-id="${id}"]`)
  async function choose(button,name) {
    await button.click()
    await radio(name).click()
    await menu.waitFor({state:'hidden'})
  }
  async function action(group,name) {
    await group.locator('.on-name').click({button:'right'})
    await menu.getByRole('menuitem',{name,exact:true}).click()
    await menu.waitFor({state:'hidden'})
  }
  async function pin(id,enabled) {
    await action(enabled ? row(id) : shortcut(id),enabled ? '置顶项目' : '取消置顶项目')
    await shortcut(id).waitFor({state:enabled?'visible':'detached'})
    return snapshot(page)
  }

  // Empty subtrees tie in project mode, revealing the server order C D F G
  // instead of the G C D F saved by the preceding moves.
  const displayed = 'A AB E EC ED EF EG H HI'
  assert.equal(await grouping.textContent(),'固定项目')
  await choose(grouping,'动态项目')
  expectRows(await snapshot(page),displayed)
  await choose(sort,'手动排序')
  const manual = await snapshot(page)
  assert.equal(manual.layout.groupBy,'project')
  assert.equal(manual.layout.sortBy,'custom')
  expectTree(manual,displayed)
  expectTree(await perform('H','A',0.1),'H HI A AB E EC ED EF EG')
  expectTree(await perform('D','C',0.1),'H HI A AB E ED EC EF EG')

  await page.evaluate(()=>window.dragSmoke.add({J:'C',K:'C',L:'E',M:null}))
  await row('M').waitFor()
  expectTree(await snapshot(page),'H HI A AB E ED EC ECJ ECK EF EG EL M')
  const dragged = 'H HI A AB E ED EC ECK ECJ EF EG EL M'
  const original = await perform('K','J',0.1)
  expectTree(original,dragged)
  const j = ['project','J'], c = ['project','C'], e = ['project','E']
  const expanded = [j,c,['child','K'],['child','J']]
  function expectPinned(state,shortcuts,paths=dragged) {
    expectRows(state,paths,shortcuts)
    assert.deepEqual(state.layout.projectOrder,original.layout.projectOrder)
    assert.deepEqual(state.layout.projectPins.omp,shortcuts.filter(([kind])=>kind==='project').map(([,id])=>'project:'+id))
  }
  // Pin the grandchild first. Neither ancestor should move or gain a shortcut.
  expectPinned(await pin('J',true),[j])
  expectPinned(await pin('C',true),[j,c])
  await page.locator('.on-group').filter({has:page.getByText('已置顶',{exact:true})}).locator('.lucide-pin').waitFor()
  assert.equal(await page.locator('.on-group[data-project-id] .lucide-pin').count(),0)
  const toggle = group=>group.locator('.on-toggle')
  assert.equal(await toggle(shortcut('C')).getAttribute('aria-expanded'),'false')
  await toggle(shortcut('C')).click()
  expectPinned(await snapshot(page),expanded)
  await toggle(row('C')).click()
  expectPinned(await snapshot(page),expanded,'H HI A AB E ED EC EF EG EL M')
  await toggle(row('E')).click()
  expectPinned(await snapshot(page),expanded,'H HI A AB E M')

  // J is still visible twice above the tree. Locate must reveal the original
  // through both collapsed ancestors and highlight that copy alone.
  await action(shortcut('J'),'定位到原位置')
  const located = page.locator('.on-row.on-located')
  await located.locator('.on-group[data-project-id="J"]').waitFor()
  assert.equal(await located.count(),1)
  assert.equal(await located.getAttribute('data-shortcut'),null)
  expectPinned(await snapshot(page),expanded)
  await located.waitFor({state:'detached'})
  expectPinned(await pin('C',false),[j])
  expectPinned(await pin('E',true),[j,e])
  const saved = await perform('E','J',0.1,{shortcut:true})
  expectPinned(saved,[e,j])
  assert.deepEqual(saved.edits,edits,'Pinning and shortcut drags must not edit project parents')

  await page.reload()
  await row('M').waitFor()
  const restored = await snapshot(page)
  expectPinned(restored,[e,j])
  assert.deepEqual(restored.layout.projectPins,saved.layout.projectPins)
  assert.equal(restored.layout.groupBy,'project')
  assert.equal(restored.layout.sortBy,'custom')
  await sort.click()
  assert.equal(await radio('手动排序').getAttribute('aria-checked'),'true')
  await page.keyboard.press('Escape')
  await menu.waitFor({state:'hidden'})
  expectPinned(await pin('E',false),[j])
  const unpinned = await pin('J',false)
  expectTree(unpinned,dragged)
  assert.deepEqual(unpinned.layout.projectPins.omp ?? [],[])
  assert.deepEqual(unpinned.edits,[])
  console.log('Manual sibling order, independent project shortcuts, locate and shortcut order survived tree updates and reload')
}

async function exercise(page) {
  await page.locator('.welcome').waitFor()
  await page.locator('.on-group[data-project-id="I"]').waitFor()
  const initial = 'A AB ABC AD E EF EG H HI'
  let state = await snapshot(page)
  expectTree(state,initial)
  assert.equal(state.layout.groupBy,'default')
  async function perform(from,to,at,options={}) {
    console.log(`Drag ${from} -> ${to ?? 'root'} at ${at*100}%`,options)
    await page.evaluate(drag,{from,to,at,...options})
    return snapshot(page)
  }
  async function unchanged(from,to,at,options) {
    const after = await perform(from,to,at,options)
    assert.deepEqual(after.errors,[])
    assert.deepEqual(after.edits,state.edits)
    assert.deepEqual(after.writes,[])
    assert.deepEqual(after.layout,state.layout)
    assert.deepEqual(after.rows,state.rows)
  }
  await unchanged('B','B',0.5,{invalid:true})
  await unchanged('A','C',0.5,{invalid:true})
  await unchanged('A','C',0.9,{invalid:true})
  await unchanged('H','E',0.5,{finish:'escape'})
  await unchanged('G','F',0.1,{finish:'dragend'})

  const reordered = await perform('G','F',0.1)
  const expected = structuredClone(state.layout)
  expected.projectOrder.omp = [...'ABCDEGFHI'].map(id=>'project:'+id)
  assert.deepEqual(reordered.edits,[])
  assert.deepEqual(reordered.layout,expected)
  expectTree(reordered,'A AB ABC AD E EG EF H HI')
  state = reordered

  const move = (projectId,parentId,expectedParentId)=>({action:'move',projectId,parentId,expectedParentId})
  await page.evaluate(()=>{window.dragSmoke.failNext=true})
  const pending = await perform('H','E',0.5)
  assert.deepEqual(pending.errors,[])
  assert.deepEqual(pending.edits,[move('H','E',null)])
  assert.deepEqual(pending.writes,[])
  assert.deepEqual(pending.layout,state.layout)
  await page.evaluate(()=>window.dragSmoke.rejectMove())
  const failed = await snapshot(page)
  assert.deepEqual(failed.errors,[])
  assert.deepEqual(failed.edits,pending.edits)
  assert.deepEqual(failed.writes,[])
  assert.deepEqual(failed.layout,state.layout)
  assert.deepEqual(failed.rows,state.rows)

  const toggle = page.locator('.on-group[data-project-id="E"] .on-toggle')
  await toggle.click()
  await page.locator('.on-group[data-project-id="G"]').waitFor({state:'detached'})
  assert.equal(await toggle.getAttribute('aria-expanded'),'false')
  state = await snapshot(page)
  await unchanged('H','E',0.5,{finish:'escape',hover:'G'})
  await unchanged('H','E',0.5,{finish:'dragend'})
  await page.waitForTimeout(600)
  assert.equal(await toggle.getAttribute('aria-expanded'),'false','Cancelled hover expanded E')
  const cancelled = await snapshot(page)
  assert.deepEqual(cancelled.edits,state.edits)
  assert.deepEqual(cancelled.writes,[])
  assert.deepEqual(cancelled.rows,state.rows)

  async function commit(request,to,at,paths,options) {
    const after = await perform(request.projectId,to,at,options)
    assert.deepEqual(after.edits,[...state.edits,request])
    assert(after.reads>state.reads,'Missing projectTree refresh after scopeChanged')
    if(paths) expectTree(after,paths)
    state = after
  }
  await commit(move('H','E',null),'E',0.5,'A AB ABC AD E EH EHI EG EF',{hover:'G'})
  await commit(move('D','E','A'),'F',0.1,'A AB ABC E EH EHI EG ED EF')
  await commit(move('C','E','B'),'G',0.9,'A AB E EH EHI EG EC ED EF')
  await commit(move('H',null,'E'),null,0.5)
  // The toolbar specifies the parent only. Preserve the other roots and the
  // moved subtree without imposing a particular insertion slot at the root.
  const roots = state.rows.filter(([,title])=>!title.includes(' / ')).map(([id])=>id)
  assert.deepEqual(roots.filter(id=>id!=='H'),['A','E'])
  assert.equal(roots.length,3)
  const subtrees = {A:'A AB',E:'E EG EC ED EF',H:'H HI'}
  expectTree(state,roots.map(id=>subtrees[id]).join(' '))

  await exerciseManual(page,perform,state.edits)
  await page.evaluate(()=>window.dragSmoke.extend())
  await page.locator('[data-project-id="long0"]').waitFor()
  await page.waitForFunction(()=>window.dragSmoke.layout().projectOrder.omp.length===103)
  const before = await snapshot(page)
  const scrolled = await page.evaluate(async()=>{
    const list = document.querySelector('.on-scroll')
    const source = list.querySelector('.on-group[data-project-id]')
    const dataTransfer = new DataTransfer()
    const fire = (el,type,y)=>el.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer,clientY:y}))
    fire(source,'dragstart',source.getBoundingClientRect().top+12)
    const start = performance.now()
    while(list.scrollTop<650 && performance.now()-start<4000) {
      const y = list.getBoundingClientRect().bottom-3
      const row = [...list.querySelectorAll('.on-group')].find(el=>{
        const box = el.getBoundingClientRect()
        return box.top<=y && box.bottom>=y
      })
      fire(row || list,'dragover',y)
      await new Promise(resolve=>requestAnimationFrame(resolve))
    }
    const retained = source.isConnected
    fire(source,'dragend',0)
    return {retained,top:list.scrollTop}
  })
  assert(scrolled.top>=650 && scrolled.retained,JSON.stringify(scrolled))
  const afterScroll = await snapshot(page)
  assert.deepEqual(afterScroll.layout,before.layout)
  assert.deepEqual(afterScroll.edits,before.edits)
  console.log('Virtual drag source retained across scroll, cancelled without changes')
}

async function test() {
  const launchDesktop = require('./smoke-launch.cjs')
  const dist = path.resolve(process.env.FORGE_SEND_DIST || path.join(__dirname,'../dist-v2'))
  const ui = path.join(dist,'index.html')
  assert(fs.existsSync(ui),`Missing ${ui}. Set FORGE_SEND_DIST to the built renderer directory.`)
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-project-drag-ui-'))
  const cwd = path.join(base,'project')
  const env = {...process.env,HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,XDG_CONFIG_HOME:base,
    FORGE_DATA:path.join(base,'data'),FORGE_OMP:path.join(base,'no-omp.exe'),FORGE_SEND_DIST:dist,NODE_OPTIONS:''}
  delete env.ELECTRON_RUN_AS_NODE
  let app
  try {
    fs.mkdirSync(cwd)
    app = await launchDesktop({entry:__filename,env})
    const page = await app.firstWindow({timeout:10000}), errors = []
    page.setDefaultTimeout(8000)
    page.on('pageerror',error=>errors.push(error))
    await page.addInitScript(install,{base,cwd})
    await page.goto(pathToFileURL(ui).href)
    await exercise(page)
    if(errors.length) throw new AggregateError(errors,'Project drag renderer errors')
    console.log('Project drag UI passed')
  } finally {
    if(app) await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:150})
  }
}

if(process.versions.electron) hiddenHost().catch(error=>{console.error(error);require('electron').app.exit(1)})
else test().catch(error=>{console.error(error);process.exitCode=1})
