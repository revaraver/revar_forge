'use strict'
// node backend/sidebar-spaces-ui-smoke.cjs  (FORGE_SEND_DIST defaults to dist-v2)
// FORGE_SPACE_SCREENSHOT saves the sidebar after switching through More and a sibling -tree.png.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {pathToFileURL} = require('node:url')

// Only the project service survives reloads here. The renderer owns all workspace state.
function install({base,cwd}) {
  const listeners = new Set()
  const emit = event => { for (const fn of listeners) fn(event) }
  const nodes = [
    {id:'app',name:'客户端',parentId:null,cwd,workDir:cwd,path:['客户端']},
    {id:'ui',name:'界面',parentId:'app',cwd:'',workDir:cwd,path:['客户端','界面']},
    {id:'docs',name:'资料',parentId:null,cwd,workDir:cwd,path:['资料']},
  ]
  const members = {}, history = []
  function add(id,title,project) {
    const updated = Date.now() - history.length * 60000
    history.push({id,sid:id,title,cwd,file:`${base}/${id}.jsonl`,source:'omp',created:updated-60000,updated,lastPrompt:updated})
    members['sid:'+id] = project
  }
  add('design','架构设计','app')
  add('canvas','节点连线','ui')
  add('release','发布日程','docs')
  add('notes','读书笔记','docs')
  if (sessionStorage.getItem('spacesSmoke.added')) add('keys','键盘操作','ui')
  window.spacesSmoke = {
    addConversation() {
      sessionStorage.setItem('spacesSmoke.added','1')
      add('keys','键盘操作','ui')
      emit({type:'scopeChanged',scope:'project',tree:true,projectId:'ui'})
      emit({type:'reloadList'})
    },
  }
  async function call(method,p={}) {
    switch (method) {
      case 'info': return {home:base,dataDir:base,defaultWork:cwd}
      case 'desktopOptions': return {motion:'reduce',bell:'off'}
      case 'windowTheme': return
      case 'brokerStatus': return {legacy:false}
      case 'scopeGet': return {config:{},templates:[],global:{approvalMode:'yolo'}}
      case 'history': return structuredClone(history)
      case 'projectTree': return structuredClone({nodes,members})
      case 'workers': case 'nativeModes': case 'agyList': case 'plugins': case 'legacyList':
      case 'jobs': case 'sidecars': case 'fuseLinks': case 'probeReferences': case 'restoreCatalog': return []
      case 'compactions': return {rows:[],native:[]}
      case 'fuseState': return {groups:[]}
      case 'searchBody': return {groups:history.filter(chat => `${chat.title}的离线记录`.includes(p.text))
        .map(chat => ({id:chat.id,role:'assistant',snippet:`${chat.title}的离线记录`,count:1,timestamp:chat.updated}))}
      case 'offlineHistory': {
        const chat = history.find(row=>row.sid===p.sid && row.file===p.file)
        if (!chat) break
        return {sid:chat.sid,state:{sessionId:chat.sid,isSettled:true},busy:false,
          messages:[{role:'assistant',content:`${chat.title}的离线记录`,timestamp:chat.updated}]}
      }
    }
    // The UI may catch rejected calls. Report forbidden mutations, RPCs and searches across reloads.
    const error = `Unexpected forge.call(${method})`
    sessionStorage.setItem('spacesSmoke.error',error)
    throw Error(error)
  }
  window.forge = {call,emit,on(fn){listeners.add(fn);return ()=>listeners.delete(fn)}}
}

async function exercise(app,page,shot) {
  const nav = page.locator('.forge-nav')
  const original = nav.locator('.on-row:not([data-shortcut])')
  const pinned = nav.locator('.on-row[data-shortcut="session"] .on-open > span')
  const project = id => original.locator(`.on-group[data-project-id="${id}"]`)
  const row = title => original.locator('.on-open').filter({hasText:title})
  const bar = page.locator('section[aria-label="工作区"]')
  const card = name => bar.locator(`button[aria-label="${name}"][aria-pressed]`)
  const more = bar.getByRole('button',{name:'更多工作区',exact:true})
  const names = ['全部','未分类','开发','协作','原型','文档','调研']
  async function selected(name) {
    await bar.locator(`button[aria-label="${name}"][aria-pressed="true"]`).waitFor()
    assert.equal(await bar.locator('button[aria-pressed="true"]').count(),1)
  }
  async function create(name) {
    await bar.locator('button[aria-label="新建工作区"]').click()
    const input = page.getByLabel('工作区名称',{exact:true})
    await input.fill(name)
    await page.getByRole('button',{name:'创建',exact:true}).click()
    await input.waitFor({state:'hidden'})
    await selected(name)
  }
  async function select(name) {
    if (await card(name).isVisible()) await card(name).click()
    else {
      await more.click()
      const picker = page.locator('.space-picker:popover-open')
      const input = picker.getByLabel('搜索工作区',{exact:true})
      const result = picker.getByRole('button',{name,exact:true})
      await result.waitFor()
      assert.equal(await picker.locator('button[aria-pressed]').count(),names.length)
      await input.fill(name)
      await picker.locator(`button[aria-pressed]:not([aria-label="${name}"])`).first().waitFor({state:'hidden'})
      await result.click()
      await picker.waitFor({state:'hidden'})
    }
    await selected(name)
  }
  const item = name => page.getByRole('menuitem',{name,exact:true})
  async function action(target,name) {
    await target.click({button:'right'})
    await item(name).click()
  }
  const globalScope = '全部工作区（含新增）'
  const scopeBox = name => page.getByRole('menuitemcheckbox',{name,exact:true})
  const pinMenu = page.getByRole('menu',{name:'置顶范围',exact:true})
  const scopeItem = name => pinMenu.getByRole('menuitem',{name,exact:true})
  async function pinScope(target,quickPin) {
    await target.click({button:'right'})
    await item('置顶范围').waitFor()
    const actions = page.locator('[role="menu"] > button').filter({hasText:/^(置顶|在当前工作区置顶|取消.*置顶)$/})
    assert.deepEqual(await actions.allTextContents(),quickPin ? [quickPin] : [],'Only pinning belongs in the main menu')
    await item('置顶范围').click()
    await scopeBox(globalScope).waitFor()
  }
  async function expectScope(name,checked) {
    assert.equal(await scopeBox(name).getAttribute('aria-checked'),String(checked),`${name} pin scope`)
  }
  async function closeScope() {
    await page.keyboard.press('Escape')
    await page.getByRole('menu').first().waitFor({state:'hidden'})
  }
  async function membership(target,before,after) {
    await action(target,'添加到工作区')
    const dialog = page.getByRole('dialog')
    for (const name of ['开发','协作']) {
      const box = dialog.locator(`input[type="checkbox"][aria-label="${name}"]`)
      assert.equal(await box.isChecked(),before.includes(name),`${name} membership before editing`)
      await box.setChecked(after.includes(name))
    }
    await dialog.getByRole('button',{name:'保存',exact:true}).click()
    await dialog.waitFor({state:'hidden'})
  }
  async function contents(expected,pins=[]) {
    for (const name of expected) await row(name).waitFor()
    assert.deepEqual((await original.locator('.on-open > span').allTextContents()).sort(),[...expected].sort())
    assert.deepEqual(await pinned.allTextContents(),pins)
  }

  const all = ['架构设计','节点连线','发布日程','读书笔记']
  const dev = ['架构设计','节点连线','发布日程']
  await selected('全部')
  await contents(all)

  await action(project('app'),'置顶项目')
  const pinnedApp = nav.locator('[data-shortcut="project"] [data-project-id="app"]')
  const pinnedUI = nav.locator('[data-shortcut="child"] [data-project-id="ui"]')
  await pinnedApp.locator('.on-toggle').click()
  for (const open of [true,false]) {
    if (!open) {
      await pinnedUI.locator('.on-toggle').click()
      await project('ui').locator('.on-toggle').click()
    }
    await nav.locator('[data-shortcut="child"] .on-open').filter({hasText:'节点连线'}).waitFor({state:open?'visible':'hidden'})
    await row('节点连线').waitFor({state:open?'visible':'hidden'})
    await bar.hover()
    const rail = page.locator('.rail')
    const treeShot = open && shot ? path.join(path.dirname(shot),path.parse(shot).name+'-tree.png') : undefined
    const image = await rail.screenshot({scale:'css',path:treeShot})
    // Sample both columns above the folder icons and below the divider, including the return to app.
    const rows = await rail.evaluate(el => {
      const box = el.getBoundingClientRect()
      return [...el.querySelectorAll('.on-row')].map(row => {
        const rect = row.getBoundingClientRect()
        const name = row.querySelector('.on-group')?.dataset.projectId || row.querySelector('.on-open > span')?.textContent
        return {name,pin:!!row.dataset.shortcut,x:Math.round(rect.left-box.left),y:Math.round(rect.top-box.top)+7}
      })
    })
    const guides = await app.evaluate(({nativeImage},{png,rows}) => {
      const bitmap = nativeImage.createFromBuffer(Buffer.from(png,'base64')), data = bitmap.toBitmap()
      const {width} = bitmap.getSize()
      return rows.map(({name,pin,x,y}) => {
        const green = dx => data[4*(y*width+x+dx)+1]
        return {name,pin,lines:[10,22].filter(dx=>Math.abs(green(dx)-green(dx-2))>5)}
      })
    },{png:image.toString('base64'),rows})
    const expected = [['app',[]],['ui',[10]],...(open ? [['节点连线',[10,22]]] : []),['架构设计',[10]]]
    for (const pin of [false,true]) {
      const tree = guides.filter(r=>r.pin===pin && ['app','ui','节点连线','架构设计'].includes(r.name))
      assert.deepEqual(tree.map(r=>[r.name,r.lines]),expected,`${pin?'Pinned':'Original'} tree, expanded=${open}`)
    }
    assert.deepEqual(guides.find(r=>r.name==='docs').lines,[])
  }
  await pinnedUI.locator('.on-toggle').click()
  await pinnedApp.locator('.on-toggle').click()
  await action(pinnedApp,'取消置顶项目')
  await project('ui').locator('.on-toggle').click()
  await contents(all)
  await create('开发')
  await contents([])
  await create('协作')
  await select('全部')
  await membership(row('发布日程'),[],['开发','协作'])
  await membership(project('app'),[],['开发'])
  await select('开发')
  await contents(dev)
  await project('app').waitFor()
  await project('ui').waitFor()
  assert.equal(await project('docs').count(),0,'Adding a conversation pulled in its parent project')
  await page.evaluate(()=>window.spacesSmoke.addConversation())
  dev.push('键盘操作')
  all.push('键盘操作')
  await contents(dev)

  // A direct pin in a workspace follows the conversation even outside its memberships.
  const releasePin = ['发布日程']
  const recentTitles = nav.locator('.on-recent-row > span')
  const beforePin = await recentTitles.allTextContents()
  assert.equal(beforePin.filter(name => name === '发布日程').length,1)
  await action(row('发布日程'),'置顶')
  await pinned.waitFor()
  assert.deepEqual(await recentTitles.allTextContents(),beforePin)
  const titleMenu = page.getByRole('menu',{name:'标题颜色',exact:true})
  const colored = nav.locator('.on-open > span, .on-recent-row > span').filter({hasText:'发布日程'})
  const colors = () => colored.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).color))
  const originalColors = await colors()
  assert.equal(originalColors.length,3)
  await action(row('发布日程'),'标题颜色')
  const red = titleMenu.getByRole('menuitemradio',{name:'红色'})
  const shade = await red.evaluate(el=>getComputedStyle(el).color)
  await red.click()
  assert.deepEqual(await colors(),Array(3).fill(shade))
  assert.notEqual(shade,originalColors[0])
  assert.equal(await page.locator('.welcome .rec > span').filter({hasText:'发布日程'}).evaluate(el=>getComputedStyle(el).color),shade)
  await action(recentTitles.filter({hasText:'发布日程'}),'标题颜色')
  assert.equal(await red.getAttribute('aria-checked'),'true')
  if(process.env.FORGE_COLOR_SHOT) await page.screenshot({path:process.env.FORGE_COLOR_SHOT,scale:'css'})
  const custom = titleMenu.getByLabel('自定义标题颜色')
  await custom.fill('abcd')
  assert.equal(await titleMenu.getByText('应用').isDisabled(),true)
  await custom.fill('#5599ff')
  await custom.press('Enter')
  assert.deepEqual(await colors(),Array(3).fill('rgb(85, 153, 255)'))
  await page.reload()
  await selected('开发')
  await contents(dev,releasePin)
  assert.deepEqual(await recentTitles.allTextContents(),beforePin)
  await select('协作')
  await contents(['发布日程'],releasePin)
  assert.deepEqual(await recentTitles.allTextContents(),releasePin)
  assert.equal(await original.locator('.on-group[data-project-id]').count(),0)
  assert.deepEqual(await colors(),Array(3).fill('rgb(85, 153, 255)'))
  await action(pinned,'标题颜色')
  await titleMenu.getByRole('menuitemradio',{name:'恢复默认颜色'}).click()
  assert.deepEqual(await colors(),originalColors)
  await select('未分类')
  await contents(['读书笔记'],releasePin)
  assert.deepEqual(await recentTitles.allTextContents(),['读书笔记'])
  await pinScope(pinned)
  await scopeItem('取消在当前工作区置顶').click()
  await contents(['读书笔记'])
  await select('全部')
  await contents(all,releasePin)

  // Excluding one workspace must still allow future workspaces to inherit the pin.
  for (const name of names.slice(4,6)) {
    await create(name)
    await contents([],releasePin)
  }
  assert.equal(await more.isVisible(),false)
  await create(names[6])
  await contents([],releasePin)
  await more.waitFor()
  const cards = await bar.locator('button[aria-label][aria-pressed]:visible').evaluateAll(buttons=>buttons
    .map(el=>({name:el.ariaLabel,y:Math.round(el.getBoundingClientRect().top)})))
  assert(cards.length<=6 && new Set(cards.map(c=>c.y)).size<=3,`Workspace cards overflowed: ${JSON.stringify(cards)}`)
  const hidden = names.find(name=>!cards.some(c=>c.name===name))
  await select(hidden)
  if (hidden!=='开发') await select('开发')
  await page.reload()
  await selected('开发')
  await contents(dev,releasePin)
  await pinScope(pinned)
  await expectScope(globalScope,'mixed')
  for (const name of names.slice(1)) await expectScope(name,name!=='未分类')
  if (shot) await page.screenshot({path:path.join(path.dirname(shot),'pin-range.png')})
  await scopeItem('仅置顶在当前工作区').click()
  await pinScope(row('发布日程'))
  await expectScope(globalScope,false)
  for (const name of names.slice(1)) await expectScope(name,name==='开发')
  await scopeBox('调研').click()
  await expectScope('调研',true)
  await expectScope('开发',true)
  await closeScope()

  // An explicit selection survives reload and is listed once in All, even with two pins.
  await page.reload()
  await selected('开发')
  await contents(dev,releasePin)
  await select('调研')
  await contents([],releasePin)
  await select('协作')
  await contents(['发布日程'])

  // Removing one explicit pin preserves the others. Re-pinning here must stay local.
  await select('开发')
  await pinScope(row('发布日程'))
  await scopeItem('取消在当前工作区置顶').click()
  await contents(dev)
  await pinScope(row('发布日程'),'在当前工作区置顶')
  await expectScope('开发',false)
  await expectScope('调研',true)
  assert.equal(await scopeItem('取消在当前工作区置顶').count(),0)
  await closeScope()
  await action(row('发布日程'),'在当前工作区置顶')
  await contents(dev,releasePin)
  await select('全部')
  await contents(all,releasePin)
  await pinScope(pinned)
  assert.equal(await scopeItem('仅置顶在当前工作区').count(),0)
  assert.equal(await scopeItem('取消在当前工作区置顶').count(),0)
  await expectScope(globalScope,false)
  for (const name of names.slice(1)) await expectScope(name,['开发','调研'].includes(name))
  await scopeItem('取消全局置顶').click()
  await contents(all)
  await select('调研')
  await contents([])
  await select('开发')
  await contents(dev)

  await pinScope(row('发布日程'),'置顶')
  assert.equal(await scopeItem('取消全局置顶').isEnabled(),false)
  assert.equal(await scopeItem('取消在当前工作区置顶').count(),0)
  await scopeBox(globalScope).click()
  await expectScope(globalScope,true)
  await scopeItem('取消在当前工作区置顶').waitFor()
  await expectScope('未分类',true)
  await scopeBox('协作').click()
  await expectScope('协作',false)
  await closeScope()
  await select('协作')
  await contents(['发布日程'])
  await select('未分类')
  await contents(['读书笔记'],releasePin)
  await pinScope(pinned)
  await scopeItem('取消全局置顶').click()
  await contents(['读书笔记'])
  await select('全部')
  await contents(all)
  await action(row('发布日程'),'置顶')
  await contents(all,releasePin)
  await action(row('架构设计'),'置顶')
  const pinButton = name => nav.locator('[data-shortcut="session"] .on-open').filter({hasText:name})
  const before = (first,second) => pinButton(first).dragTo(pinButton(second),{targetPosition:{x:40,y:4}})
  await contents(all,['架构设计','发布日程'])
  await before('发布日程','架构设计')
  await contents(all,['发布日程','架构设计'])
  await select('未分类')
  await contents(['读书笔记'],['发布日程','架构设计'])
  await before('架构设计','发布日程')
  await contents(['读书笔记'],['架构设计','发布日程'])
  await page.reload()
  await selected('未分类')
  await contents(['读书笔记'],['架构设计','发布日程'])
  await select('协作')
  await contents(['发布日程'],['发布日程','架构设计'])
  await action(pinButton('架构设计'),'定位到原位置')
  await selected('全部')
  await contents(all,['发布日程','架构设计'])
  await nav.locator('.on-row.on-located .on-open').filter({hasText:'架构设计'}).waitFor()
  await pinScope(pinButton('架构设计'))
  await scopeItem('取消全局置顶').click()
  await select('开发')
  await contents(dev,releasePin)
  await nav.locator('.on-sort').click()
  await page.getByRole('menuitemradio',{name:'手动排序',exact:true}).click()
  await project('ui').locator('.on-toggle').click()
  await row('节点连线').waitFor({state:'hidden'})
  const treeToggle = nav.locator('.on-tree-toggle')
  await treeToggle.click()
  await contents([],releasePin)
  assert.equal(await treeToggle.getAttribute('aria-expanded'),'false')
  assert.ok((await recentTitles.allTextContents()).includes('节点连线'))
  await page.reload()
  await selected('开发')
  await pinned.waitFor()
  await contents([],releasePin)
  assert.equal(await treeToggle.getAttribute('aria-expanded'),'false')
  if (shot) await page.locator('.rail').screenshot({path:path.join(path.dirname(shot),'forge-tree-collapsed.png'),scale:'css'})
  await select('全部')
  assert.equal(await treeToggle.getAttribute('aria-expanded'),'true')
  assert.equal(await nav.locator('.on-sort').getAttribute('title'),'排序方式 · 默认排序')
  await row('节点连线').waitFor()
  await select('开发')
  assert.equal(await nav.locator('.on-sort').getAttribute('title'),'排序方式 · 手动排序')
  assert.equal(await treeToggle.getAttribute('aria-expanded'),'false')
  await treeToggle.click()
  assert.equal(await project('ui').locator('.on-toggle').getAttribute('aria-expanded'),'false')
  await treeToggle.click()
  await action(pinned,'定位到原位置')
  await row('发布日程').waitFor()
  assert.equal(await treeToggle.getAttribute('aria-expanded'),'true')
  assert.equal(await project('ui').locator('.on-toggle').getAttribute('aria-expanded'),'false')
  await project('ui').locator('.on-toggle').click()
  await nav.locator('[data-boundary="pins"] .on-pin-divider').waitFor()
  await action(project('ui'),'置顶项目')
  const pinnedFolder = nav.locator('[data-shortcut="project"] .on-name')
  for (const open of [false,true]) {
    if (open) await pinnedFolder.click()
    const line = nav.locator('[data-shortcut="session"][data-boundary="folder"] .on-pin-divider')
    await line.waitFor()
    const geometry = await line.evaluate(el => {
      const row = el.parentElement, prev = row.previousElementSibling
      return [el.getBoundingClientRect().height,row.getBoundingClientRect().top-prev.getBoundingClientRect().top,prev.getBoundingClientRect().height]
    })
    assert.equal(geometry[0],1)
    assert.equal(geometry[1],geometry[2])
  }
  const marker = el => {
    const session = el.closest('.on-session'), line = getComputedStyle(session,'::before')
    const offset = session.querySelector('.on-open > span').getBoundingClientRect().left - session.getBoundingClientRect().left
    return {offset, visible:line.content!=='none' && line.display!=='none' && parseFloat(line.width)>0, color:line.backgroundColor}
  }
  const direct = await pinned.evaluate(marker)
  const child = await nav.locator('[data-shortcut="child"] .on-open').filter({hasText:'节点连线'}).evaluate(marker)
  const originalChild = await row('节点连线').evaluate(marker)
  assert.equal(direct.visible,false)
  assert.equal(child.visible,true)
  assert.deepEqual(child,originalChild)
  assert.ok(direct.offset < child.offset, 'Direct pins should sit to the left of folder contents')
  async function selectOnly(button) {
    await button.click()
    await button.evaluate(el => { if (el.getAttribute('aria-current') !== 'page') throw Error(`Selection did not move to ${el.title}`) })
    assert.equal(await nav.locator('.on-session.active,.on-recent-row[aria-current="page"]').count(),1)
  }
  const recentCanvas = nav.locator('.on-recent-row').filter({hasText:'节点连线'})
  const pinnedCanvas = nav.locator('[data-shortcut="child"] .on-open').filter({hasText:'节点连线'})
  await selectOnly(recentCanvas)
  await page.locator('.primary-view .oc-assistant').getByText('节点连线的离线记录',{exact:true}).waitFor()
  await action(recentCanvas,'待会儿再读')
  await selectOnly(row('节点连线'))
  await selectOnly(pinnedCanvas)
  await selectOnly(recentCanvas)
  assert.equal(await nav.locator('button .os-later').count(),3,'Switching entry for the same chat must preserve its manual mark')
  if (shot) await page.locator('.rail').screenshot({path:shot})
  await action(pinnedCanvas,'取消待读')
  await selectOnly(pinButton('发布日程'))
  await nav.locator('[data-shortcut="session"] .on-session.active').waitFor()
  const active = await pinned.evaluate(marker)
  assert.equal(active.visible,true)
  assert.notEqual(active.color,child.color)
  assert.equal(active.offset,direct.offset)
  await selectOnly(nav.locator('.on-recent-row').filter({hasText:'发布日程'}))
  await selectOnly(row('发布日程'))
  await selectOnly(pinButton('发布日程'))
  await action(pinButton('发布日程'),'定位到原位置')
  await nav.locator('.on-row.on-located .on-open[aria-current="page"]').filter({hasText:'发布日程'}).waitFor()
  await pinnedFolder.scrollIntoViewIfNeeded()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await action(pinnedFolder,'取消置顶项目')
  await action(row('发布日程'),'添加到文件夹')
  const links = page.getByRole('dialog',{name:'添加到文件夹'})
  await links.getByRole('checkbox',{name:'客户端',exact:true}).check()
  await links.getByRole('checkbox',{name:'客户端 / 界面',exact:true}).check()
  await links.getByRole('button',{name:'保存'}).click()
  assert.equal(await row('发布日程').count(),3)
  for (let i=0;i<3;i++) await selectOnly(row('发布日程').nth(i))
  await action(card('开发'),'管理工作区内容')
  const manage = page.getByRole('dialog',{name:'管理工作区成员'})
  await manage.getByRole('checkbox',{name:'键盘操作'}).uncheck()
  await manage.getByRole('button',{name:'保存'}).click()
  await row('键盘操作').waitFor({state:'hidden'})
  await action(card('开发'),'管理工作区内容')
  await manage.getByRole('checkbox',{name:'键盘操作'}).check()
  await manage.getByRole('button',{name:'保存'}).click()
  await row('键盘操作').waitFor()

  // A search can open an outside conversation while keeping both the query and the current workspace.
  await select('协作')
  await contents(['发布日程'],releasePin)
  await page.keyboard.press('Control+k')
  const search = nav.getByLabel('搜索对话',{exact:true})
  await nav.locator('.on-search input:focus').waitFor()
  await nav.getByRole('button',{name:'搜索范围',exact:true}).click()
  assert.equal(await page.getByRole('menuitemradio',{name:'所有工作区',exact:true}).getAttribute('aria-checked'),'true')
  await page.getByRole('menuitemradio',{name:'只搜正文',exact:true}).click()
  await search.fill('节点连线的离线记录')
  await nav.locator('.on-body-result').filter({hasText:'节点连线'}).waitFor()
  await selected('协作')
  await nav.getByRole('button',{name:'搜索范围',exact:true}).click()
  await page.getByRole('menuitemradio',{name:'只搜标题',exact:true}).click()
  await search.fill('节点连线')
  await nav.getByTitle('切换工作区搜索范围').click()
  await nav.getByText('没有匹配的对话',{exact:true}).waitFor()
  await nav.getByTitle('切换工作区搜索范围').click()
  const hit = nav.locator('.on-session .on-open').filter({hasText:'节点连线'})
  await hit.click()
  await page.locator('.primary-view .oc-assistant').getByText('节点连线的离线记录',{exact:true}).waitFor()
  assert.equal(await search.inputValue(),'节点连线')
  await selected('协作')
  await action(hit,'定位到原位置')
  await nav.locator('.on-row.on-located:not([data-shortcut]) .on-open').filter({hasText:'节点连线'}).waitFor()
  await selected('全部')
  assert.equal(await search.inputValue(),'')
  await contents(all,releasePin)

  // Membership changes leave the shortcut intact, including when the last membership is removed.
  await membership(row('发布日程'),['开发','协作'],['协作'])
  await select('开发')
  await contents(['架构设计','节点连线','键盘操作'],releasePin)
  await select('协作')
  await contents(['发布日程'],releasePin)
  await action(row('发布日程'),'从当前工作区移除')
  await row('发布日程').waitFor({state:'hidden'})
  await contents([],releasePin)
  await select('未分类')
  await contents(['发布日程','读书笔记'],releasePin)

  // Archiving clears the pin everywhere. Restoring the conversation must not revive it.
  await action(row('发布日程'),'归档')
  await contents(['读书笔记'])
  const archive = nav.getByRole('button',{name:/^已归档/})
  await archive.click()
  await contents(['发布日程'])
  await action(row('发布日程'),'取消归档')
  await archive.click()
  await contents(['发布日程','读书笔记'])
  await select('协作')
  await contents([])
  await select('全部')
  await contents(all)
  assert.equal(await project('docs').locator('.on-count').textContent(),'2')
  await row('读书笔记').dragTo(card('协作'))
  await select('协作')
  await contents(['读书笔记'])
  await action(card('协作'),'复制工作区')
  await selected('协作 副本')
  await contents(['读书笔记'])
  await action(card('协作 副本'),'编辑工作区')
  await page.getByLabel('工作区名称',{exact:true}).fill('阅读')
  await page.getByRole('button',{name:'保存',exact:true}).click()
  await selected('阅读')
  await action(row('读书笔记'),'移动到工作区')
  await page.getByRole('radio',{name:'开发',exact:true}).check()
  await page.getByRole('dialog').getByRole('button',{name:'保存'}).click()
  await contents([])
  await action(card('阅读'),'删除工作区')
  await page.getByRole('dialog').getByRole('button',{name:'删除',exact:true}).click()
  await selected('全部')
  await contents(all)
  await select('协作')
  await contents(['读书笔记'])
  await select('开发')
  await row('读书笔记').waitFor()
  await card('协作').dragTo(card('开发'))
  assert.deepEqual((await bar.locator('.space-card').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')))).slice(2,4),['协作','开发'])
  await bar.getByRole('button',{name:'收起工作区'}).click()
  assert.equal(await bar.locator('.space-card').count(),1)
  await bar.getByRole('button',{name:'展开工作区'}).click()
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('spacesSmoke.error')),null)
}

async function test() {
  const launchDesktop = require('./smoke-launch.cjs')
  const dist = path.resolve(process.env.FORGE_SEND_DIST || path.join(__dirname,'../dist-v2'))
  const ui = path.join(dist,'index.html')
  assert(fs.existsSync(ui),`Missing ${ui}. Set FORGE_SEND_DIST to the built renderer directory.`)
  const shot = process.env.FORGE_SPACE_SCREENSHOT && path.resolve(process.env.FORGE_SPACE_SCREENSHOT)
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-sidebar-spaces-'))
  const cwd = path.join(base,'project')
  const env = {HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,TEMP:base,TMP:base,TMPDIR:base,
    XDG_CONFIG_HOME:base,XDG_CACHE_HOME:base,XDG_DATA_HOME:base,
    FORGE_DATA:path.join(base,'data'),FORGE_OMP:path.join(base,'no-omp.exe'),FORGE_SEND_DIST:dist}
  for (const [key,value] of Object.entries(process.env)) {
    if (/^(SystemRoot|windir|ComSpec|Path|PATHEXT|SystemDrive|LANG|LC_ALL|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR)$/i.test(key)) env[key] = value
  }
  let app
  try {
    fs.mkdirSync(cwd)
    // Its Electron branch only opens a hidden, non-focusable, network-isolated renderer.
    app = await launchDesktop({entry:require.resolve('./project-drag-ui-smoke.cjs'),env})
    const page = await app.firstWindow({timeout:10000}), errors = []
    page.setDefaultTimeout(8000)
    page.on('pageerror',error=>errors.push(error))
    await page.emulateMedia({colorScheme:'dark'})
    await page.addInitScript(install,{base,cwd})
    await page.goto(pathToFileURL(ui).href)
    await exercise(app,page,shot)
    if (errors.length) throw new AggregateError(errors,'Workspace renderer errors')
    console.log('Sidebar workspace UI passed')
  } finally {
    if (app) await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:150})
  }
}

test().catch(error=>{console.error(error);process.exitCode=1})
