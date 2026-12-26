// node backend/sidebar-find-ui-smoke.cjs — disposable journals, hidden Electron and real search IPC.
'use strict'
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { randomUUID } = require('node:crypto'), assert = require('node:assert/strict')

function start() {
  const { ipcMain, app } = require('electron')
  const register = ipcMain.handle.bind(ipcMain)
  const calls = app.searchCalls = []
  app.searchPages = []
  const held = app.heldSearch = Promise.withResolvers()
  const release = app.releaseSearch = Promise.withResolvers()
  let failOnce = true
  // Keep a completed real query pending across the next input. Fail one request to exercise recovery.
  ipcMain.handle = (channel, handler) => register(channel, async (event, ...args) => {
    const [method, request] = args
    if (channel === 'forge-call' && method === 'historyPage') app.searchPages.push(request.before)
    if (channel !== 'forge-call' || !['search', 'searchBody', 'archiveSearch', 'legacySearch'].includes(method)) return handler(event, ...args)
    calls.push([method, request.text])
    if (request.text === '重试用例' && failOnce) { failOnce = false; throw Error('检索暂不可用') }
    const result = await handler(event, ...args)
    if (request.text === '旧请求') { held.resolve(); await release.promise }
    return result
  })
  require('./smoke-host.cjs').start()
}

function seed(base, cwd) {
  const dir = path.join(base, '.omp', 'agent', 'sessions', '-project')
  fs.mkdirSync(dir, { recursive: true })
  const now = Date.now()
  return Array.from({ length: 14 }, (_, i) => {
    const id = randomUUID(), updated = now - (i + 1) * 60000 - (i >= 8 ? 12 * 86400000 : 0)
    const timestamp = new Date(updated - 2000).toISOString()
    const title = i === 0 ? '可行性评估与后续工作安排（含补充材料）' : i === 13 ? '标题专属' : `蓝图 ${i}`
    const suffix = ['定位目标', '片段专属', '快速切换', '旧请求', '重试用例'][i] || ''
    const text = `最新蓝图 ${suffix} ${'跨平台布局与回归验收'.repeat(5)}`
    const rows = [
      { type: 'session', version: 3, id, cwd, timestamp, title },
      { type: 'message', id: '00000001', parentId: null, timestamp: new Date(updated - 1000).toISOString(),
        message: { role: 'user', attribution: 'user', content: '初版蓝图，蓝图复核', timestamp: updated - 1000 } },
      { type: 'message', id: '00000002', parentId: '00000001', timestamp: new Date(updated).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: updated } },
    ]
    if (i === 5) {
      for (let n = 0; n < 440; n++) {
        const time = updated - (440 - n) * 3600000
        rows.push({type:'message',id:`old-${n}`,parentId:rows.at(-1).id,timestamp:new Date(time).toISOString(),
          message:{role:n%2?'assistant':'user',timestamp:time,content:n===11?'仅此一条深页命中':'普通消息 '+n}})
      }
    }
    const file = path.join(dir, `${timestamp.replace(/[.:]/g, '-')}_${id}.jsonl`)
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    fs.utimesSync(file, new Date(updated), new Date(updated))
    return { id, title, updated }
  })
}

async function exercise(app, page, sessions, shot) {
  const nav = page.locator('.forge-nav'), input = nav.getByLabel('搜索对话', { exact: true })
  const mode = nav.getByRole('button', { name: '搜索范围', exact: true }), menu = page.getByRole('menu')
  const titles = nav.locator('.on-session .on-open > span'), bodies = nav.locator('.on-body-result')
  const headings = nav.locator('.on-result-heading'), empty = nav.getByText('没有匹配的对话', { exact: true })
  const more = label => nav.getByRole('button', { name: new RegExp(`搜索更多${label}`) })
  const calls = () => app.evaluate(({ app }) => app.searchCalls)
  const radio = name => menu.getByRole('menuitemradio', { name, exact: true })
  async function open() {
    await page.keyboard.press('Control+k')
    await nav.locator('.on-search input:focus').waitFor()
  }
  async function switchMode(name) {
    await mode.click()
    await radio(name).click()
    await nav.locator('.on-search input:focus').waitFor()
  }
  async function filters(name, role = 'menuitemradio') {
    await nav.getByRole('button', { name: '筛选器' }).click()
    await menu.getByRole(role, { name, exact: true }).click()
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
  }
  await nav.getByText(sessions[0].title, { exact: true }).waitFor()
  await open()
  await mode.click()
  assert.equal(await radio('标题和正文').getAttribute('aria-checked'), 'true')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await input.fill('片段专属')
  await empty.waitFor()
  await input.fill('蓝图')
  await more('标题').waitFor()
  assert.deepEqual(await titles.allTextContents(), sessions.slice(1, 6).map(s => s.title))
  await input.press('ArrowUp')
  await nav.locator('.on-result-more.cursor').waitFor()
  await input.press('Enter')
  assert.equal(await titles.count(), 10)
  await more('标题').click()
  assert.equal(await titles.count(), 12)
  assert.deepEqual(await calls(), [], 'title-only search touched message history')
  await page.reload()
  await nav.getByText(sessions[0].title, { exact: true }).waitFor()
  await open()
  await mode.click()
  assert.equal(await radio('只搜标题').getAttribute('aria-checked'), 'true')
  await radio('标题和正文').click()
  await input.fill('蓝图')
  await more('正文').waitFor()
  assert.deepEqual(await headings.allTextContents(), ['标题12', '正文14'])
  assert.equal(await titles.count(), 5)
  assert.equal(await bodies.count(), 6)
  assert.equal(await nav.getByTitle('搜索结果', { exact: true }).textContent(), '14')
  const first = bodies.first()
  assert.equal(await first.getAttribute('data-source'), 'omp')
  assert.equal(await first.locator('.on-result-source').textContent(), 'OMP')
  assert.equal(await nav.locator('.on-session[data-source="omp"] .on-result-source').first().textContent(), 'OMP')
  assert.equal(await first.locator('.on-result-title').textContent(), sessions[0].title)
  assert.match(await first.locator('.on-result-preview').textContent(), /最新蓝图 定位目标/)
  assert.equal(await first.locator('mark').textContent(), '蓝图')
  assert.match(await first.locator('.on-result-meta').textContent(), /助手.+2 条匹配/)
  assert.ok(await first.locator('time').getAttribute('title'))
  await page.locator('.rail > .resize').hover()
  await page.mouse.down(); await page.mouse.move(200, 100); await page.mouse.up()
  await page.waitForFunction(() => document.querySelector('.rail')?.offsetWidth === 215)
  assert.deepEqual(await nav.evaluate(root => {
    const rows = [...root.querySelectorAll('.on-row')].map(el => el.getBoundingClientRect())
    const problems = [...root.querySelectorAll('.on-search, .on-result-more, .on-body-result, .on-result-meta')]
      .filter(el => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight).map(el => el.className)
    if (rows.some((row, i) => i && rows[i - 1].bottom > row.top)) problems.push('overlap')
    return problems
  }), [])
  if (shot) await nav.screenshot({ path: shot })
  await more('正文').click()
  await nav.locator('.on-body-result.cursor').filter({ hasText: sessions[6].title }).waitFor()
  assert.match(await more('正文').textContent(), /剩余 2$/)
  await more('正文').click()
  await nav.locator('.on-body-result.cursor').filter({ hasText: sessions[12].title }).waitFor()
  assert.equal(await more('正文').count(), 0)
  await open()
  await input.fill('片段专属')
  await bodies.filter({ hasText: sessions[1].title }).waitFor()
  assert.equal(await titles.count(), 0)
  await bodies.first().click({ button: 'right' })
  await menu.getByRole('menuitem', { name: '归档', exact: true }).click()
  await input.fill('蓝图')
  await more('正文').waitFor()
  await filters('仅归档', 'menuitemcheckbox')
  assert.deepEqual(await headings.allTextContents(), ['标题1', '正文1'])
  assert.equal(await first.locator('.on-result-title').textContent(), sessions[1].title)
  await filters('仅归档', 'menuitemcheckbox')
  await filters('最近 7 天')
  assert.deepEqual(await headings.allTextContents(), ['标题7', '正文8'])
  await filters('运行中')
  const filteredEmpty = nav.locator('.on-empty')
  await filteredEmpty.getByRole('button', { name: '清除状态筛选', exact: true }).waitFor()
  assert.equal(await filteredEmpty.textContent(), '没有匹配的对话清除状态筛选')
  assert.equal(await nav.locator('.on-row').count(), 0)
  await filters('重置筛选器', 'menuitem')
  await more('正文').waitFor()
  await switchMode('只搜正文')
  assert.equal(await titles.count(), 0)
  await input.fill('标题专属')
  await empty.waitFor()
  await input.fill('重试用例')
  await nav.getByRole('alert').filter({ hasText: '检索暂不可用' }).waitFor()
  await nav.getByRole('button', { name: '重试', exact: true }).click()
  await bodies.filter({ hasText: sessions[4].title }).waitFor()
  await input.fill('旧请求')
  await app.evaluate(({ app }) => Promise.race([app.heldSearch.promise, new Promise((_, reject) => setTimeout(() => reject(Error('missing held search')), 5000))]))
  await input.fill('快速切换')
  await bodies.filter({ hasText: sessions[2].title }).waitFor()
  await app.evaluate(({ app }) => app.releaseSearch.resolve())
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  assert.deepEqual(await bodies.locator('.on-result-title').allTextContents(), [sessions[2].title])
  await input.press('Escape')
  assert.equal(await input.inputValue(), '')
  await open()
  await input.fill('蓝图')
  await more('正文').waitFor()
  await input.press('ArrowDown')
  await nav.locator('.on-body-result.cursor').filter({ hasText: sessions[0].title }).waitFor()
  await page.evaluate(() => {
    window.addEventListener('forge:locate-message', event => {
      window.sidebarLocation = { ...event.detail, selected: document.querySelector('.primary-view .titlebar > strong')?.textContent }
    }, { once: true })
  })
  await first.click()
  await page.waitForFunction(() => !!window.sidebarLocation)
  const detail = await page.evaluate(() => window.sidebarLocation)
  assert.equal(detail.selected, sessions[0].title)
  assert.equal(detail.sid, sessions[0].id)
  assert.equal(detail.id, sessions[0].id)
  assert.equal(detail.searchText, '蓝图')
  assert.equal(detail.role, 'assistant')
  assert.equal(detail.timestamp, sessions[0].updated)
  assert.equal(detail.eid, '00000002')
  assert.match(detail.snippet, /定位目标/)
  assert.equal(await input.inputValue(), '')
  const find = page.locator('.primary-view .ot-find input[aria-label="查找当前对话"]')
  await find.waitFor()
  assert.equal(await find.inputValue(), '蓝图')
  await page.waitForFunction(() => {
    const current = CSS.highlights.get('forge-current')
    if (current?.size !== 1) return false
    const [range] = current
    const answer = range.startContainer.parentElement.closest('.primary-view .oc-assistant .oc-body')
    return answer?.textContent.includes('最新蓝图 定位目标') && range.toString() === '蓝图'
  })
  await find.press('Escape')
  await open()
  await input.fill('深页命中')
  await bodies.filter({hasText:sessions[5].title}).click()
  await find.waitFor()
  assert.equal(await find.inputValue(),'深页命中')
  await page.waitForFunction(()=>{
    const [range] = CSS.highlights.get('forge-current') || []
    return range?.toString()==='深页命中' && !!range.startContainer.parentElement.closest('.primary-view [data-unit="m:13"]')
  })
  const pages = await app.evaluate(({app})=>app.searchPages)
  assert.equal(pages.length,1,`Unexpected history reads ${pages}`)
  assert.ok(pages[0]>13 && pages[0]<=109)
  assert.ok((await calls()).every(([method]) => method === 'searchBody'), 'obsolete full-file search requested')
}

async function test() {
  const launchDesktop = require('./smoke-launch.cjs'), { profile } = require('./fuse-smoke.cjs')
  const shot = process.env.FORGE_SEARCH_SCREENSHOT && path.resolve(process.env.FORGE_SEARCH_SCREENSHOT)
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sidebar-find-'))
  const cwd = path.join(base, 'project'), dataDir = path.join(base, 'data'), errors = []
  let app, page, isolated = false
  try {
    profile(base, cwd, dataDir, 9)
    const sessions = seed(base, cwd)
    fs.writeFileSync(path.join(dataDir, 'desktop-options.json'), JSON.stringify({ acceleration: false, tray: false, bell: 'off' }))
    const env = { ...process.env, APPDATA: base, LOCALAPPDATA: base, OMP_DAEMON_DIR: path.join(base, 'daemon'), HERMES_HOME: path.join(base, 'hermes') }
    app = await launchDesktop({ env, entry: __filename })
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), path.join(dataDir, 'desktop'))
    page = await app.firstWindow()
    page.setDefaultTimeout(10000)
    page.on('pageerror', error => errors.push(error.message))
    assert.equal(await page.evaluate(async () => (await window.forge.call('info')).dataDir), dataDir)
    isolated = true
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1200, 1100))
    await exercise(app, page, sessions, shot)
    assert.deepEqual(errors, [])
  } finally {
    if (isolated && !page.isClosed()) await page.evaluate(() => window.forge.call('shutdown')).catch(() => {})
    if (app) await app.close().catch(() => {})
    process.chdir(original)
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 140 })
  }
}
if (process.versions.electron) start()
else test().then(() => { console.log('Sidebar find UI smoke passed'); process.exit(0) }, error => { console.error(error); process.exit(1) })
