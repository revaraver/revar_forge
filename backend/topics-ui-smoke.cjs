'use strict'
// node backend/topics-ui-smoke.cjs  (FORGE_SEND_DIST defaults to dist-v2)
// FORGE_TOPIC_SHOT is a directory. FORGE_TOPIC_IDS supplies five display UUIDs in role order.
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {pathToFileURL} = require('node:url')
const launchDesktop = require('./smoke-launch.cjs')
const {createTopics} = require('./topics.cjs')

const game = '卡片合成游戏 · 示例'
const example = '工作台设计 · 示例'
const roles = ['策划','程序','美术','音乐','爬取']
const titles = ['合成规则与关卡节奏','卡片拖放与合成逻辑','角色卡面与稀有度边框','合成音效与场景配乐','公开素材来源整理','侧栏与工作区布局']

// Only the disposable topic service crosses the renderer boundary. All conversations
// are display fixtures, including when the caller supplies their own identifiers.
function install({base,cwd,game,example,ids,titles}) {
  const listeners = new Set()
  const nodes = [game,example].map((name,i)=>({id:String(i),name,parentId:null,cwd,workDir:cwd,path:[name]}))
  const members = {}
  const history = ids.map((sid,i)=>{
    const updated = Date.now() - (i+1)*60000
    members['sid:'+sid] = i === ids.length-1 ? '1' : '0'
    return {id:sid,sid,title:titles[i],source:'omp',cwd,file:`${base}/${sid}.jsonl`,created:updated-60000,updated,lastPrompt:updated}
  })
  window.topicReads = 0
  window.unexpectedCalls = []
  async function call(method,p={}) {
    switch (method) {
      case 'info': return {home:base,dataDir:base,defaultWork:cwd,topics:true}
      case 'topics': {
        const result = await window.runTopics(p)
        if (p.op === 'list') {
          window.topicReads++
          // Exercise the older daemon's list shape against the same disposable groups.
          if (window.legacyTopicList) for (const group of result.groups) {
            delete group.profiles
            delete group.grants
            for (const m of group.members) {
              delete m.profile
              delete m.permissions
              delete m.overrides
            }
          }
        }
        return result
      }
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
      default:
        window.unexpectedCalls.push(method)
        throw Error(`Unexpected forge.call(${method})`)
    }
  }
  window.forge = {call,on(fn){listeners.add(fn);return ()=>listeners.delete(fn)},emit(event){for (const fn of listeners) fn(event)}}
}

async function exercise(page,topics,ids,shot) {
  const [planner,programmer,artist,musician,crawler,designer] = ids
  const center = page.locator('dialog.topic-center[open]')
  const group = id => center.locator(`.topic-group[data-id="${id}"]`)
  const member = sid => center.locator(`.topic-member[data-sid="${sid}"]`)
  const action = (op,scope=center) => scope.locator(`[data-action="${op}"]`)
  const editor = op => page.locator(`dialog.topic-editor[open][data-op="${op}"]`)
  const stored = sid => topics.run({op:'get',sid}).group
  const nav = page.locator('.forge-nav')
  const recent = nav.locator('.on-recent-row')
  const tree = nav.locator('.on-row:not([data-shortcut]) .on-session')
  async function capture(name,target=page) {
    if (shot) await target.screenshot({path:path.join(shot,name+'.png'),scale:'css',animations:'disabled'})
  }
  async function menu(target,op) {
    await target.click({button:'right'})
    const popup = page.locator('.topic-menu[open]')
    if (op === 'member') {
      await action('copy',popup).waitFor() // Do not touch the system clipboard.
      await capture('member-menu')
    }
    await action(op,popup).click()
    await editor(op).waitFor()
  }
  async function submit(op) {
    const dialog = editor(op)
    await dialog.locator('button[type="submit"]').click()
    await dialog.waitFor({state:'hidden'})
  }
  async function expectMember(sid,parent='') {
    const row = center.locator(`.topic-member[data-sid="${sid}"][data-parent="${parent}"]`)
    await row.waitFor()
    assert.equal(await row.locator('.topic-sid').innerText(),sid)
    assert.equal(await action('member',row).innerText(),roles[ids.indexOf(sid)])
    assert.equal(await action('open',row).isEnabled(),true)
  }
  async function pick(dialog,sid) {
    const select = dialog.locator('select[name=sid]')
    await select.locator(`option[value="${sid}"]`).waitFor({state:'attached'})
    await select.selectOption(sid)
  }
  async function add(sid,parent,target) {
    if (target) await menu(target,'add')
    else await action('add').click()
    const dialog = editor('add')
    await pick(dialog,sid)
    await dialog.locator('[name=role]').fill(roles[ids.indexOf(sid)])
    assert.equal(await dialog.locator('[name=parentSid]').inputValue(),parent)
    await submit('add')
    await expectMember(sid,parent)
  }
  async function rows(list) {
    const result = await list.evaluateAll(async nodes=>{
      await Promise.all(nodes.flatMap(el=>el.getAnimations().map(a=>a.finished)))
      return nodes.map(el=>{
        const label = el.querySelector('.on-open > span, :scope > span')
        return {title:label.textContent,ink:getComputedStyle(label).color,bg:getComputedStyle(el).backgroundColor}
      })
    })
    assert.deepEqual(result.map(row=>row.title).sort(),[...titles].sort(),'All conversations should remain in the sidebar')
    return titles.map(title=>result.find(row=>row.title===title))
  }
  async function checkSidebar(grouped,exampleColor) {
    for (const list of [recent,tree]) {
      const cells = await rows(list)
      assert.equal(cells[1].ink,'rgb(255, 172, 103)','Custom title color changed')
      for (const [i,row] of cells.entries()) {
        const color = i === roles.length ? exampleColor : grouped.includes(ids[i])
        assert.equal(row.bg !== plain.get(list)[i].bg,color,`${row.title} background in ${list}`)
      }
      if (exampleColor && grouped.length) assert.notEqual(cells[0].bg,cells.at(-1).bg,'Group colors must differ')
    }
  }

  await page.waitForFunction(()=>window.topicReads > 0)
  await tree.filter({hasText:titles.at(-1)}).waitFor()
  await recent.filter({hasText:titles.at(-1)}).waitFor()
  const plain = new Map([[recent,await rows(recent)],[tree,await rows(tree)]])
  await tree.filter({hasText:titles[1]}).locator('.on-open').click({button:'right'})
  await page.getByRole('menuitem',{name:'标题颜色',exact:true}).click()
  const custom = page.getByLabel('自定义标题颜色')
  await custom.fill('#ffac67')
  await custom.press('Enter')

  // Simulate another client creating a group with the panel closed. Only the
  // service broadcast can tell React to fetch this change.
  const reads = await page.evaluate(()=>{ window.legacyTopicList = true; return window.topicReads })
  const other = topics.run({op:'create',name:example,sid:designer,role:'交互设计',color:'#d68a2e',tint:true}).group
  await page.waitForFunction(n=>window.topicReads > n,reads)
  const open = page.locator('button[aria-label="话题组"]')
  await open.click()
  await group(other.id).waitFor()
  await center.getByText(/当前后台不支持权限配置/).waitFor()
  assert.equal(await action('permissions').count(),0)
  assert.equal(await action('grants').count(),0)
  await action('board').click()
  await action('note').click()
  await editor('note').waitFor()
  assert.deepEqual(await editor('note').locator('[name=kind] option').allTextContents(),['成果','决定','约定'])
  await editor('note').getByRole('button',{name:'取消'}).click()
  await action('tree').click()
  await page.evaluate(()=>{ window.legacyTopicList = false; window.forge.emit({type:'topicsChanged'}) })
  await action('permissions',member(designer)).waitFor()
  await checkSidebar([],true)
  await action('create').click()
  const create = editor('create')
  await create.locator('[name=name]').fill(game)
  await pick(create,planner)
  await create.locator('[name=role]').fill(roles[0])
  await create.locator('[name=tint]').uncheck()
  await submit('create')
  await expectMember(planner)
  const main = stored(planner)
  assert.equal(main.name,game)
  assert.equal(main.tint,false)
  await checkSidebar([],true)

  const search = center.locator('input[aria-label="搜索话题组"]')
  await search.fill('工作台')
  await group(main.id).waitFor({state:'hidden'})
  await group(other.id).click()
  await member(designer).waitFor()
  await member(planner).waitFor({state:'hidden'})
  await search.fill(planner)
  await group(other.id).waitFor({state:'hidden'})
  await group(main.id).click()
  await expectMember(planner)
  await search.clear()
  await group(other.id).waitFor()
  await menu(group(main.id),'edit')
  const edit = editor('edit')
  await edit.locator('[name=color]').fill('#5281d9')
  await edit.locator('[name=tint]').check()
  await capture('group-settings')
  await submit('edit')
  assert.equal(stored(planner).color,'#5281d9')
  await add(programmer,planner,group(main.id))
  await add(artist,planner)
  await add(musician,planner)
  await add(crawler,programmer,member(programmer))
  await menu(member(programmer),'work')
  const brief = '接入同级卡片合成，联调稀有度升级动画。'
  await editor('work').locator('[name=text]').fill(brief)
  await submit('work')
  await member(programmer).getByText(brief,{exact:true}).waitFor()
  await checkSidebar(ids.slice(0,5),true)
  await capture('tree')
  if (shot && await member(musician).evaluate(el=>el.getBoundingClientRect().bottom > el.closest('.topic-scroll').getBoundingClientRect().bottom)) {
    await member(musician).scrollIntoViewIfNeeded()
    await capture('tree-end')
  }
  await center.getByRole('button',{name:'关闭',exact:true}).click()
  await center.waitFor({state:'hidden'})
  await capture('sidebar',page.locator('.rail'))
  await open.click()
  await group(main.id).click()
  for (const sid of ids.slice(0,5)) await expectMember(sid,sid===planner ? '' : sid===crawler ? programmer : planner)

  const badge = sid => action('permissions',member(sid))
  const policy = sid => stored(sid).members.find(m=>m.sid===sid)
  const permissions = editor('permissions')
  const item = key => permissions.locator(`[data-permission="${key}"]`)
  assert.match(await badge(planner).innerText(),/指挥官/)
  assert.match(await badge(programmer).innerText(),/执行成员/)
  await menu(member(programmer),'permissions')
  await permissions.locator('[name=profile]').selectOption('advisor')
  await item('write').selectOption('allow')
  await item('history').selectOption('deny')
  await capture('permissions')
  await submit('permissions')
  await badge(programmer).filter({hasText:'已调整'}).waitFor()
  assert.match(await badge(programmer).innerText(),/参谋/)
  assert.deepEqual(policy(programmer).overrides,{write:true,history:false})
  assert.deepEqual(policy(programmer).permissions,{...main.profiles.advisor,write:true,history:false})
  await badge(programmer).click()
  assert.equal(await item('history').inputValue(),'deny')
  await item('write').selectOption('')
  await submit('permissions')
  assert.deepEqual(policy(programmer).overrides,{history:false})
  await badge(programmer).click()
  await action('reset',permissions).click()
  await submit('permissions')
  await badge(programmer).filter({hasText:'已调整'}).waitFor({state:'hidden'})
  assert.deepEqual(policy(programmer).overrides,{})
  assert.deepEqual(policy(programmer).permissions,main.profiles.advisor)
  await badge(planner).click()
  await item('write').selectOption('deny')
  await submit('permissions')
  await badge(planner).filter({hasText:'已调整'}).waitFor()
  assert.equal(policy(planner).permissions.write,false)
  topics.run({op:'permissions',sid:musician,profile:'observer',overrides:{}},planner)
  await badge(musician).filter({hasText:'观察员'}).waitFor()
  await checkSidebar(ids.slice(0,5),true)

  const grant = editor('grant')
  await menu(member(programmer),'grant')
  assert.equal(await grant.locator('[name=sid]').inputValue(),programmer)
  assert.equal(await grant.locator(`[name=targetSid] option[value="${programmer}"]`).count(),0)
  for (const [minutes,once] of [[1,true],[1440,false]]) {
    if (!once) {
      await action('grant').click()
      await pick(grant,programmer)
    }
    await grant.locator('[name=targetSid]').selectOption(artist)
    await grant.locator('[name=minutes]').fill(String(minutes))
    await grant.locator('[name=once]').setChecked(once)
    if (!once) await grant.getByText(/替换/).waitFor()
    const start = Date.now()
    await submit('grant')
    const grants = stored(programmer).grants
    assert.equal(grants.length,1)
    const row = grants[0]
    assert.equal(row.sid,programmer)
    assert.equal(row.targetSid,artist)
    assert.equal(row.once,once)
    assert(row.expiresAt >= start+minutes*60000 && row.expiresAt <= Date.now()+minutes*60000)
    await center.locator(`.topic-grant[data-id="${row.id}"]`).filter({hasText:once?'单次':'有效期内多次'}).waitFor()
  }
  await capture('grants')
  await action('revoke').click()
  await submit('revoke')
  await center.getByText('暂无有效授权').waitFor()
  assert.deepEqual(stored(programmer).grants,[])
  await action('board').click()
  const note = text => center.locator('.topic-note').filter({hasText:text})
  const decision = '两张同级卡片合成一张高一级卡片。'
  const result = '普通、稀有、史诗三套卡框已完成。'
  const reviews = [
    ['suggestion',programmer,'建议保留一次撤销。','accepted','采用一次撤销。'],
    ['risk',artist,'大卡图可能超出内存。','disputed','已验证目标设备上的峰值。'],
    ['objection',musician,'不同意默认关闭音效。','escalated','请确认首次启动的音效设置。'],
  ]
  for (const [kind,sid,text,status,reason] of [['decision',planner,decision],['result',artist,result],...reviews]) {
    await action('note',center.locator('.topic-board-head')).click()
    const form = editor('note')
    await form.locator('[name=kind]').selectOption(kind)
    await form.locator('[name=sid]').selectOption(sid)
    await form.locator('[name=text]').fill(text)
    await submit('note')
    await note(text).waitFor()
    if (!status) {
      assert.equal(await action('respond',note(text)).count(),0)
      continue
    }
    const id = await note(text).getAttribute('data-id')
    await action('respond',note(text)).click()
    const reply = editor('respond')
    await reply.locator('[name=response]').selectOption(status)
    if (kind==='suggestion') {
      await reply.locator('[name=text]').fill('   ')
      await reply.locator('[type=submit]').click()
      await reply.getByRole('alert').waitFor()
    }
    await reply.locator('[name=text]').fill(reason)
    await submit('respond')
    await note(text).locator(`.topic-response[data-status="${status}"]`).filter({hasText:reason}).waitFor()
    const entry = stored(planner).notes.find(n=>n.id===id)
    assert.equal(entry.sid,sid)
    assert.equal(entry.text,text)
    assert.equal(entry.response.sid,null)
    assert.equal(entry.response.status,status)
    assert.equal(entry.response.text,reason)
  }
  const risk = note(reviews[1][2])
  const riskId = await risk.getAttribute('data-id')
  topics.run({op:'respond',id:riskId,response:'accepted',text:'补充低内存设备测试。'},planner)
  await risk.locator(`.topic-response small[title="${planner}"]`).waitFor()
  assert.equal(await note(result).locator('small').getAttribute('title'),artist)
  await capture('board')
  await action('deleteNote',note(result)).click()
  await submit('deleteNote')
  await note(result).waitFor({state:'hidden'})
  await note(decision).waitFor()
  await action('history').click()
  await note(result).waitFor()
  assert.match(await note(result).innerText(),/已删除/)
  const past = note(reviews[1][4])
  assert.equal(await past.getAttribute('data-id'),riskId)
  assert.match(await past.innerText(),/已反驳/)
  assert.match(await past.innerText(),/手动回应/)
  assert.equal(await action('respond').count(),0)
  await action('tree').click()

  await menu(member(crawler),'member')
  await editor('member').locator('[name=parentSid]').selectOption(artist)
  await submit('member')
  await expectMember(crawler,artist)
  await menu(member(artist),'detach')
  await submit('detach')
  await expectMember(artist)
  await expectMember(crawler,artist)
  assert.equal(stored(artist).ownerSid,planner)
  await menu(member(artist),'remove')
  await submit('remove')
  await member(artist).waitFor({state:'hidden'})
  await expectMember(crawler)
  assert.equal(stored(artist),null)
  await checkSidebar([planner,programmer,musician,crawler],true)
  for (const id of [main.id,other.id]) {
    await menu(group(id),'disband')
    await submit('disband')
    await group(id).waitFor({state:'hidden'})
    if (id === main.id) {
      await member(designer).waitFor()
      await checkSidebar([],true)
    }
  }
  assert.deepEqual(topics.run({op:'list'}).groups,[])
  await center.getByRole('button',{name:'关闭',exact:true}).click()
  await checkSidebar([],false)
  assert.deepEqual(await page.evaluate(()=>window.unexpectedCalls),[])
}

async function test() {
  const dist = path.resolve(process.env.FORGE_SEND_DIST || path.join(__dirname,'../dist-v2'))
  const ui = path.join(dist,'index.html')
  assert(fs.existsSync(ui),`Missing ${ui}. Set FORGE_SEND_DIST to the built renderer directory.`)
  const ids = process.env.FORGE_TOPIC_IDS ? process.env.FORGE_TOPIC_IDS.split(',').map(s=>s.trim().toLowerCase()) : roles.map(()=>randomUUID())
  assert(ids.length===roles.length && new Set(ids).size===roles.length && ids.every(s=>/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s)),
    'FORGE_TOPIC_IDS must contain five distinct UUIDs in 策划,程序,美术,音乐,爬取 order')
  ids.push(randomUUID()) // The unrelated example group always has a synthetic conversation.
  const shot = process.env.FORGE_TOPIC_SHOT && path.resolve(process.env.FORGE_TOPIC_SHOT)
  if (shot) fs.mkdirSync(shot,{recursive:true})
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-topics-'))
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
    // This entry's Electron branch provides a sandboxed, hidden, non-focusable window with networking blocked.
    app = await launchDesktop({entry:require.resolve('./project-drag-ui-smoke.cjs'),env})
    const page = await app.firstWindow({timeout:10000}), errors = []
    page.setDefaultTimeout(8000)
    page.on('pageerror',error=>errors.push(error))
    const topics = createTopics({dataDir:env.FORGE_DATA,broadcast(event){
      page.evaluate(e=>window.forge.emit(e),event).catch(error=>errors.push(error))
    }})
    await page.exposeFunction('runTopics',p=>topics.run(p))
    await page.setViewportSize({width:1440,height:1120})
    await page.emulateMedia({colorScheme:'dark'})
    await page.addInitScript(install,{base,cwd,game,example,ids,titles})
    await page.goto(pathToFileURL(ui).href)
    await exercise(page,topics,ids,shot)
    if (errors.length) throw new AggregateError(errors,'Topic renderer errors')
    console.log('Topic groups UI passed')
  } finally {
    if (app) await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:150})
  }
}

test().catch(error=>{console.error(error);process.exitCode=1})
