// node backend/sidebar-ui-smoke.cjs — existing renderer, disposable OMP and Antigravity histories.
'use strict'
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), assert = require('node:assert/strict')
const { once } = require('node:events'), { randomUUID } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite'), { pathToFileURL } = require('node:url')
const launchDesktop=require('./smoke-launch.cjs'), { profile } = require('./fuse-smoke.cjs')

const hour = 3600000, now = Date.now()
const ago = hours => new Date(now - hours * hour)
const today = new Date(now)
const localDay = (days, h = 12, m = 0) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - days, h, m)
const start = localDay(3, 0), end = localDay(2, 23, 59)
const dateValue = date => [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-')

function histories(base, cwd) {
  const dir = path.join(base, '.omp', 'agent', 'sessions', '-project')
  const other = path.join(base, 'older-project')
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(other)
  const conversations = []
  function add(name, project, updated, createdDaysAgo) {
    const id = randomUUID(), created = localDay(createdDaysAgo), timestamp = created.toISOString()
    conversations.push({ name, id, cwd: project })
    const prompt = new Date(+created + hour)
    const rows = [
      { type: 'session', version: 3, id, cwd: project, timestamp, title: `Sidebar ${name}` },
      { type: 'message', id: '00000001', parentId: null, timestamp: prompt.toISOString(),
        message: { role: 'user', attribution: 'user', content: name, timestamp: +prompt } },
      { type: 'message', id: '00000002', parentId: '00000001', timestamp: updated.toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'Reply' }], stopReason: 'stop', timestamp: +updated } },
    ]
    const file = path.join(dir, `${timestamp.replace(/[.:]/g, '-')}_${id}.jsonl`)
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    fs.utimesSync(file, updated, updated)
  }
  // The most recently active project has both the newest and oldest replies.
  // Creation and prompt order differ from activity order, including for pins B and D.
  add('A', cwd, localDay(1), 8)
  add('B', other, end, 6)
  add('C', other, start, 7)
  add('D', other, localDay(4), 5)
  add('E', other, localDay(10), 12)
  add('F', cwd, localDay(20), 22)

  const root = path.join(base, '.gemini', 'antigravity')
  fs.mkdirSync(root, { recursive: true })
  // Antigravity hides cloud rows whose project is missing from the native catalog.
  const projects = path.resolve(root,'../config/projects')
  fs.mkdirSync(projects,{recursive:true})
  fs.writeFileSync(path.join(projects,'workspace.json'),JSON.stringify({id:'workspace',name:'Workspace',
    projectResources:{resources:[{folderUri:pathToFileURL(cwd).href}]}}))
  const db = new DatabaseSync(path.join(root, 'conversation_summaries.db'))
  try {
    db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT,
      preview TEXT, workspace_uris TEXT, last_modified_time TEXT, raw_summary BLOB, project_id TEXT)`)
    const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, 'workspace')`)
    function summary(name, age, cloud, sidecar = '') {
      // Summary.cloud (27) and metadata (17) -> source (12) -> sidecar (2) -> ID (1).
      const bytes = cloud ? [0xd8, 1, 1] : []
      if (sidecar) {
        const n = sidecar.length
        bytes.push(0x8a, 1, n + 6, 0x62, n + 4, 0x12, n + 2, 0x0a, n, ...Buffer.from(sidecar))
      }
      insert.run(randomUUID(), `Sidebar ${name}`, '', JSON.stringify([pathToFileURL(cwd).href]), ago(age).toISOString(), Buffer.from(bytes))
    }
    summary('Local', 1, false)
    summary('Remote', 2, true)
    summary('Job', 3, true, 'scheduled')
    summary('Plugin', 4, true, 'vendor/plugin')
    summary('Old', 192, true)
  } finally { db.close() }
  return conversations
}

async function exercise(page, conversations) {
  const nav = page.locator('.forge-nav'), menu = page.getByRole('menu')
  const section = nav.locator('.on-section'), mode = section.locator('.on-group-mode')
  const sorting = section.locator('.on-sort'), view = section.locator('.on-view')
  const pins = nav.getByRole('button', { name: /^置顶排序方式/ })
  const archive = nav.getByRole('button', { name: /^已归档/ })
  const row = name => nav.locator('.on-session').filter({ has: page.getByText(`Sidebar ${name}`, { exact: true }) })
  const folder = name => nav.locator('.on-group').filter({ has: page.getByText(name, { exact: true }) })
  const radio = name => menu.getByRole('menuitemradio', { name, exact: true })
  const check = name => menu.getByRole('menuitemcheckbox', { name, exact: true })
  const item = name => menu.getByRole('menuitem', { name, exact: true })
  const dateInput = name => menu.locator(`input[aria-label="${name}"]`)
  async function close() {
    if (await menu.isVisible()) await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
  }
  async function expectMode(name) {
    await mode.waitFor({ state: 'visible' })
    assert.equal((await mode.innerText()).trim(), name)
  }
  async function expectModeChoices() {
    await mode.click()
    await menu.waitFor({ state: 'visible' })
    for (const name of ['默认模式', '项目模式', '对话模式']) await radio(name).waitFor()
    assert.equal(await menu.getByRole('menuitemradio').count(), 3)
    assert.equal(await radio('默认模式').getAttribute('aria-checked'), 'true')
    await close()
  }
  async function switchMode(name) {
    await mode.click()
    await menu.waitFor({ state: 'visible' })
    await radio(name).click()
    await menu.waitFor({ state: 'hidden' })
    await expectMode(name)
  }
  async function expectMenuOpen() {
    assert.equal(await menu.isVisible(), true, 'filter menu must stay visible')
  }
  async function expectNoEnvironmentControls() {
    for (const name of ['本机', '远程', '显示自动化', '显示插件']) assert.equal(await menu.getByText(name, { exact: true }).count(), 0)
    assert.equal(await menu.getByRole('menuitemradio', { name: /^(本机|远程)$/ }).count(), 0)
    assert.equal(await menu.getByRole('menuitemcheckbox', { name: /^(显示自动化|显示插件)$/ }).count(), 0)
  }
  async function sort(name, button = sorting) {
    await button.click()
    await radio(name).click()
    await menu.waitFor({ state: 'hidden' })
  }
  async function expectSort(name, button = sorting) {
    await button.click()
    assert.equal(await radio(name).getAttribute('aria-checked'), 'true')
    await close()
  }
  async function filters() {
    if (!await menu.isVisible()) await view.click()
    await menu.waitFor()
  }
  async function filterBy(name) { await filters(); await radio(name).click(); await expectMenuOpen() }
  async function toggle(name) { await filters(); await check(name).click(); await expectMenuOpen() }
  async function reset() { await filters(); await item('重置筛选器').click(); await expectMenuOpen() }
  async function date(name, value) {
    await filters()
    await dateInput(name).waitFor({ state: 'visible' })
    await dateInput(name).fill(dateValue(value))
    await expectMenuOpen()
  }
  async function action(name, command) {
    await row(name).locator('.on-open').click({ button: 'right' })
    await item(command).click()
    await close()
  }
  async function before(name, target, locate = row) {
    await locate(name).dragTo(locate(target), { targetPosition: { x: 55, y: 5 } })
  }
  async function expectOrder(selector, expected) {
    try {
      await page.waitForFunction(({ selector, expected }) => {
        const visible = document.querySelectorAll(selector)
        return visible.length === expected.length && expected.every((title, i) => visible[i].textContent === title)
      }, { selector, expected })
    } catch (error) {
      assert.deepEqual(await page.locator(selector).allTextContents(), expected)
      throw error
    }
  }
  const expectRows = (...names) => expectOrder('.forge-nav .on-session .on-open > span', names.map(name => `Sidebar ${name}`))
  const expectGroups = (...names) => expectOrder('.forge-nav .on-group .on-name', names)

  await expectMode('默认模式')
  await expectModeChoices()
  for (const [button, label] of [[sorting, /^排序方式/], [view, /^筛选器/]]) {
    assert.match(await button.getAttribute('aria-label'), label)
    await button.locator('svg').waitFor()
    assert.equal((await button.innerText()).trim(), '')
  }
  await sorting.click()
  await menu.waitFor()
  assert.ok(await menu.getByRole('group', { name: '排序方式' }).count() || await menu.getByText('排序方式', { exact: true }).count(), 'sort menu must expose 排序方式 title/group')
  for (const name of ['默认排序', '按时间排序', '最新排序', '手动排序', '最新提示词']) await radio(name).waitFor()
  assert.equal(await menu.getByRole('menuitemradio').count(), 5)
  assert.equal(await radio('默认排序').getAttribute('aria-checked'), 'true')
  await close()
  await filters()
  for (const name of ['全部时间', '最近 7 天', '最近 14 天', '最近 30 天', '指定日期']) await radio(name).waitFor()
  assert.equal(await radio('全部时间').getAttribute('aria-checked'), 'true')
  await expectNoEnvironmentControls()
  await close()

  await folder('project').waitFor()
  await folder('older-project').waitFor()
  const initial = await nav.locator('.on-group .on-name').allTextContents()
  assert.deepEqual([...initial].sort(), ['older-project', 'project'])
  const [first, second] = initial
  await before(second, first, folder)
  await expectGroups(second, first)
  await before(first, second, folder)
  await expectGroups(first, second)

  await switchMode('项目模式')
  await expectGroups('project', 'older-project')
  await sort('最新排序')
  await expectGroups('project', 'older-project')
  await expectRows('A', 'F', 'B', 'C', 'D', 'E')
  await switchMode('对话模式')
  await expectRows('A', 'B', 'C', 'D', 'E', 'F')
  await expectGroups()

  await filterBy('最近 7 天'); await expectRows('A', 'B', 'C', 'D')
  await filterBy('最近 14 天'); await expectRows('A', 'B', 'C', 'D', 'E')
  await filterBy('最近 30 天'); await expectRows('A', 'B', 'C', 'D', 'E', 'F')
  await filterBy('指定日期')
  await dateInput('开始日期').waitFor({ state: 'visible' })
  await dateInput('结束日期').waitFor({ state: 'visible' })
  await date('开始日期', start)
  await date('结束日期', end)
  await expectRows('B', 'C')
  await date('开始日期', end)
  await expectRows('B')
  await filterBy('全部时间')
  await expectRows('A', 'B', 'C', 'D', 'E', 'F')
  await close()

  await sort('默认排序')
  await expectRows('A', 'B', 'C', 'D', 'E', 'F')
  await sort('按时间排序')
  await expectRows('D', 'B', 'C', 'A', 'E', 'F')
  await sort('最新提示词')
  await expectRows('D', 'B', 'C', 'A', 'E', 'F')
  await sort('手动排序')
  await expectRows('D', 'B', 'C', 'A', 'E', 'F')
  await sort('最新排序')
  await expectRows('A', 'B', 'C', 'D', 'E', 'F')
  await before('C', 'A')
  await expectRows('C', 'A', 'B', 'D', 'E', 'F')
  await expectSort('手动排序')
  await sort('默认排序')
  await expectSort('默认排序')
  await sort('按时间排序')
  await expectRows('D', 'B', 'C', 'A', 'E', 'F')
  await sort('手动排序')
  await expectRows('C', 'A', 'B', 'D', 'E', 'F')
  await action('B', '置顶'); await action('D', '置顶')
  const pinnedGroups = await nav.locator('.on-group .on-name').allTextContents()
  assert.ok(pinnedGroups.every(name => name === '已置顶'), `expected conversation mode groups, got ${JSON.stringify(pinnedGroups)}`)
  assert.ok(!pinnedGroups.includes('project') && !pinnedGroups.includes('older-project'))
  await sort('最新排序', pins)
  await expectRows('B', 'D', 'C', 'A', 'E', 'F')
  await sort('按时间排序', pins)
  await expectRows('D', 'B', 'C', 'A', 'E', 'F')
  await sort('最新排序', pins)
  await expectRows('B', 'D', 'C', 'A', 'E', 'F')
  await before('D', 'B')
  await expectRows('D', 'B', 'C', 'A', 'E', 'F')
  await expectSort('手动排序', pins)
  await expectSort('手动排序')
  await action('F', '归档')
  await expectRows('D', 'B', 'C', 'A', 'E')
  await filters()
  await expectNoEnvironmentControls()
  const statuses = menu.getByRole('menuitemradio', { name: /运行中|等待处理|待处理|未读|失败/ })
  await statuses.first().waitFor()
  const running = menu.getByRole('menuitemradio', { name: /运行中/ })
  const status = (await running.count()) ? running : statuses.first()
  await status.click()
  await expectMenuOpen()
  await expectRows()
  await reset()
  await expectRows('D', 'B', 'C', 'A', 'E')
  await filterBy('最近 7 天')
  await expectRows('D', 'B', 'C', 'A')
  await close()
  await archive.click()
  await expectRows()
  await filters()
  assert.equal(await radio('最近 7 天').getAttribute('aria-checked'), 'true')
  await expectMenuOpen()
  await filterBy('全部时间')
  await expectRows('F')
  await close()
  await action('F', '取消归档')
  await expectRows()
  await archive.click()
  await expectRows('D', 'B', 'C', 'A', 'E', 'F')
  await filterBy('最近 7 天')
  await expectRows('D', 'B', 'C', 'A')
  await close()
  await page.reload()
  await expectMode('对话模式')
  const reloadedGroups = await nav.locator('.on-group .on-name').allTextContents()
  assert.ok(reloadedGroups.every(name => name === '已置顶'), `expected conversation mode groups, got ${JSON.stringify(reloadedGroups)}`)
  assert.ok(!reloadedGroups.includes('project') && !reloadedGroups.includes('older-project'))
  await expectRows('D', 'B', 'C', 'A')
  await expectSort('手动排序')
  await expectSort('手动排序', pins)
  await filters()
  assert.equal(await radio('最近 7 天').getAttribute('aria-checked'), 'true')
  await expectNoEnvironmentControls()
  await close()

  await nav.getByRole('button', { name: 'Antigravity', exact: true }).click()
  await filterBy('最近 7 天')
  await expectRows('Local', 'Remote', 'Job', 'Plugin')
  await radio('本机').waitFor()
  await radio('远程').waitFor()
  await check('显示自动化').waitFor()
  await check('显示插件').waitFor()
  assert.equal(await menu.getByRole('menuitemradio', { name: /运行中|等待处理|待处理|失败|未读/ }).count(), 0)
  await reset()
  await expectRows('Local', 'Remote', 'Job', 'Plugin', 'Old')
  await filterBy('远程'); await filterBy('最近 7 天')
  await expectRows('Remote', 'Job', 'Plugin')
  await toggle('显示自动化'); await expectRows('Remote', 'Plugin')
  await toggle('显示插件'); await expectRows('Remote')
  await toggle('显示自动化'); await expectRows('Remote', 'Job')
  await close(); await sort('最新排序'); await before('Job', 'Remote')
  await expectRows('Job', 'Remote')
  await reset()
  await expectRows('Local', 'Job', 'Remote', 'Plugin', 'Old')
  await close()

  // The first source is omp (Forge in standalone builds, OMP otherwise).
  await nav.locator('.on-source button').first().click()
  await switchMode('默认模式')
  await filters()
  if (await item('重置筛选器').isEnabled()) await reset()
  assert.equal(await radio('全部时间').getAttribute('aria-checked'), 'true')
  await close()
  const child = 'project', parent = 'older-project'
  const projectTree = () => page.evaluate(() => window.forge.call('projectTree'))
  const edit = '编辑项目与上级'
  const dialog = page.getByRole('dialog', { name: edit })
  const select = dialog.locator('select')
  async function folderMenu(name) {
    await folder(name).click({ button: 'right' })
    await item(edit).waitFor()
    return menu.getByRole('menuitem').allTextContents()
  }
  async function expectProjects(nested) {
    const title = nested ? `${parent} / ${child}` : child
    await folder(child).locator(`.on-name[title="${title}"]`).waitFor()
    const { nodes, members } = await projectTree()
    assert.equal(nodes.length, 2)
    const byName = new Map(nodes.map(node => [node.name, node]))
    const root = byName.get(parent), moved = byName.get(child)
    assert.ok(root?.id && moved?.id && root.id !== moved.id)
    assert.equal(root.parentId, null)
    assert.equal(moved.parentId, nested ? root.id : null)
    for (const node of nodes) {
      assert.equal(await folder(node.name).count(), 1)
      assert.equal(await folder(node.name).getAttribute('data-project-id'), node.id)
    }
    for (const { name, id, cwd } of conversations) {
      const owner = byName.get(path.basename(cwd))
      assert.equal(owner.cwd, cwd)
      assert.equal(members[`sid:${id}`], owner.id, `Sidebar ${name} project`)
      await row(name).waitFor()
      assert.equal(await row(name).count(), 1)
    }
    return root.id
  }

  const originalTree = await projectTree()
  assert.deepEqual(originalTree.nodes, [])
  await folderMenu(parent)
  await close()
  await folderMenu(child)
  await item(edit).click()
  assert.equal(await select.inputValue(), '')
  const option = select.getByRole('option', { name: `${parent} · 目录分组`, exact: true })
  const directory = await option.getAttribute('value')
  assert.match(directory, /^dir:.+/)
  await select.selectOption({ value: directory })
  assert.equal(await select.inputValue(), directory)
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(await projectTree(), originalTree)

  const target = folder(parent)
  const center = await target.evaluate(el => ({ x: el.clientWidth / 2, y: el.clientHeight / 2 }))
  await folder(child).locator('.on-name').dragTo(target, { targetPosition: center })
  const parentId = await expectProjects(true)
  await folderMenu(child)
  await item(edit).click()
  assert.equal(await select.inputValue(), parentId)
  await select.selectOption({ value: '' })
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await expectProjects(false)
  const parentMenu = await folderMenu(parent)
  await close()
  assert.deepEqual(await folderMenu(child), parentMenu)
  await close()
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sidebar-'))
  const cwd = path.join(base, 'project'), dataDir = path.join(base, 'data')
  const errors = []
  let app, page, isolated = false, requests = 0
  const server = http.createServer((_req, res) => { requests++; res.writeHead(403); res.end() })
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    for (const key of Object.keys(process.env)) if (key.startsWith('FORGE_')) delete process.env[key]
    profile(base, cwd, dataDir, server.address().port)
    const conversations = histories(base, cwd)
    fs.writeFileSync(path.join(dataDir, 'desktop-options.json'), JSON.stringify({ acceleration: false, tray: false, bell: 'off' }))
    const userData = path.join(dataDir, 'desktop')
    app = await launchDesktop({env:{...process.env,APPDATA:base,LOCALAPPDATA:base}})
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), userData)
    page = await app.firstWindow()
    page.setDefaultTimeout(12000)
    page.on('pageerror', error => errors.push(error.message))
    assert.equal(await page.evaluate(async () => (await window.forge.call('info')).dataDir), dataDir)
    isolated = true
    await exercise(page, conversations)
    assert.equal(requests, 0, 'sidebar actions must not send model requests')
    assert.deepEqual(errors, [])
  } finally {
    if (isolated && !page.isClosed()) await page.evaluate(() => window.forge.call('shutdown')).catch(() => {})
    if (app) await app.close().catch(() => {})
    process.chdir(original); server.close(); server.closeAllConnections()
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 140 })
  }
}
test().then(() => { console.log('Sidebar UI smoke passed'); process.exit(0) }, error => { console.error(error); process.exit(1) })
