// After building dist-v2, run node backend/sidebar-running-ui-smoke.cjs.
// The Electron entry below loads only the static renderer, with no desktop or preload.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { fileURLToPath, pathToFileURL } = require('node:url')
const dist = path.resolve(__dirname, '../dist-v2')
const ui = path.join(dist, 'index.html')

function isolatedEnv(base) {
  // Use an allowlist even on Windows, where environment keys are case insensitive.
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(SystemRoot|windir|ComSpec|Path|PATHEXT|SystemDrive|LANG|LC_ALL|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR)$/i.test(key)) env[key] = value
  }
  return Object.assign(env, {
    HOME: base, USERPROFILE: base, APPDATA: base, LOCALAPPDATA: base, TEMP: base, TMP: base, TMPDIR: base,
    XDG_CONFIG_HOME: base, XDG_CACHE_HOME: base, XDG_DATA_HOME: base,
    FORGE_DATA: path.join(base, 'data'), FORGE_OMP: path.join(base, 'no-omp.exe'),
  })
}

async function hiddenHost() {
  require('./smoke-host.cjs') // Validate the disposable profile and suppress native dialogs. Never call start().
  const { app, BrowserWindow, session } = require('electron')
  const forge = Object.entries(process.env).filter(([key]) => /^FORGE_/i.test(key))
  assert.deepEqual(Object.fromEntries(forge), {
    FORGE_DATA: path.join(process.env.HOME, 'data'), FORGE_OMP: path.join(process.env.HOME, 'no-omp.exe'),
  }, 'Inherited Forge environment')
  app.setPath('userData', process.env.HOME)
  app.setPath('sessionData', process.env.HOME)
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('disable-background-networking')
  await app.whenReady()
  const isolated = session.fromPartition('sidebar-running') // In-memory, scoped to this Electron process.
  isolated.setPermissionRequestHandler((_contents, _permission, reply) => reply(false))
  isolated.webRequest.onBeforeRequest(({ url }, reply) => {
    const target = new URL(url)
    const file = target.protocol === 'file:' && !target.host && path.relative(dist, fileURLToPath(target))
    const local = file && !path.isAbsolute(file) && !file.startsWith('..')
    reply({ cancel: !local && !['about:', 'data:', 'blob:'].includes(target.protocol) })
  })
  const win = new BrowserWindow({ width: 1440, height: 900, show: false, focusable: false, skipTaskbar: true,
    webPreferences: { session: isolated, offscreen: true, backgroundThrottling: false, disableDialogs: true,
      sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const fail = () => { console.error('Unexpected visible or focused window'); app.exit(1) }
  win.on('show', fail); win.on('focus', fail)
  if (win.isVisible() || win.isFocused() || win.isFocusable()) fail()
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.setFrameRate(60)
  await win.loadURL('about:blank')
}

// Playwright installs this before the renderer captures window.forge. Keep snapshots
// in sync with the events so reloadList cannot inadvertently stop a running turn.
function install({ base, cwd }) {
  const query = new URLSearchParams(location.search)
  const fuse = query.has('fuse')
  const agy = query.has('agy')
  const recent = query.has('recent')
  localStorage.clear()
  // Exercise both the untouched defaults and the explicit latest conversation view.
  if (query.has('latest')) localStorage.setItem('forge.sidebar.v1', JSON.stringify({ groupBy: 'none', sortBy: 'last_updated' }))
  const minute = 60000, now = Date.now()
  // A Forge directory named git must not cause a suffix on the imported git project.
  const forgeCwd = agy ? `${base}/git` : cwd
  const session = (id, age) => ({ id, sid: id, title: id, source: 'omp', cwd: forgeCwd, created: now - 60 * minute,
    updated: now - age * minute, messageAt: now - age * minute })
  function recentHistory() {
    const project = 'dir:' + cwd.replaceAll('\\', '/').toLowerCase()
    localStorage.setItem('forge.sidebar.v1', JSON.stringify({
      spaceId: 'dev', spaces: [{ id: 'dev', name: '开发', icon: 'layers', color: '#5281d9', members: { [project]: true, 'session:其他工作区': false } }],
      meta: { 'session:发布计划': { pinned: true } },
      spaceViews: { dev: { expanded: { [project]: true }, projectPins: { omp: [project] } } },
    }))
    // A recent reply can bring a day-old prompt into the one-hour window.
    const row = (id, age, update = age) => ({ ...session(id, update), created: now - 48 * 60 * minute, lastPrompt: now - age * minute })
    return [row('发布计划', 2), row('其他工作区', 2), row('昨日构建', 25 * 60, 1),
      { ...row('旧记录', 26 * 60), updated: now, lastPrompt: undefined, file: `${base}/old.jsonl` },
      row('调整侧栏图标', 8), { ...session('新建草稿', 1), messageAt: 0, created: now - 4 * minute }, row('检查搜索结果', 35, 6),
      ...Array.from({ length: 32 }, (_, i) => row(`界面评审 ${i + 1}`, 90 + 40 * i)), row('整理项目目录', 23 * 60)]
  }
  const history = recent ? recentHistory() : fuse ? [session('Alpha', 7), session('Zulu', 8), session('Root', 9), session('B', 10)]
    : [session('A', 9), session('B', 10)]
  if (query.has('locate')) {
    for (let i=1;i<=60;i++) history.push(session(`History ${i}`, 20+i))
    localStorage.setItem('forge.sidebar.v1', JSON.stringify({sortBy:'fullManual',meta:{
      'session:History 60':{pinned:true,fullOrder:1}, 'session:History 59':{fullOrder:0}
    }}))
  }
  // First dispatch is deliberately opposite to alphabetical order and initial recency.
  const links = fuse ? [
    { sid: 'Zulu', rootSid: 'Root', name: 'Zulu', status: 'completed' },
    { sid: 'Alpha', rootSid: 'Root', name: 'Alpha', status: 'running' },
  ] : []
  const listeners = new Set(), workers = new Map(), errors = []
  const emit = event => { for (const fn of listeners) fn(event) }
  function worker(id, busy, pending = []) {
    const row = { id, sid: id, cwd, busy, pending, fuseRootSid: links.find(link => link.sid === id)?.rootSid }
    workers.set(id, row)
    emit({ type: 'worker', ...structuredClone(row) })
  }
  const owner = fuse ? 'Alpha' : 'A'
  if (!agy && !recent) worker(owner, true) // Attach mid-turn. In the Fuse case the root itself is idle.

  function agyList() {
    const projectKey = id => `agy-project:${id}`
    // Supply projects in reverse recency order, with two IDs sharing one directory.
    const projects = {
      folded: { name: '折叠项目', cwd: 'd:\\folded' },
      git: { name: 'git', cwd: forgeCwd },
      game: { name: '游戏', cwd: forgeCwd },
    }
    const sidebar = {
      groupBy: 'project', sortBy: 'last_updated', pinSortBy: 'last_user_prompt',
      projects: Object.entries(projects).map(([id, project]) => ({ key: projectKey(id), ...project })),
      closed: { [projectKey('folded')]: true }, expanded: {}, order: [],
    }
    function row(projectId, id, title, age, { promptAge = age, pinned = false, archived = false, hidden = false } = {}) {
      return { id: `agy:${id}`, source: 'agy', title, cwd: projects[projectId].cwd,
        updated: now - age * minute, lastPrompt: now - promptAge * minute,
        agyProject: projectKey(projectId), agyMeta: { pinned, archived }, agyHidden: hidden }
    }
    const rows = [
      // Input and update order both disagree with the pinned prompt order.
      row('game', 'update', '置顶更新较新', 1, { pinned: true, promptAge: 20 }),
      row('game', 'prompt', '置顶提示较新', 4, { pinned: true, promptAge: 5 }),
      row('folded', 'inside', '折叠内对话', 30),
      ...Array.from({ length: 9 }, (_, i) => {
        const n = 9 - i
        return row('git', `git-${n}`, `Git ${n}`, 10 + n, { promptAge: 40 - n })
      }),
      row('game', 'main', '游戏主线', 6),
      row('git', 'child', '隐藏子代理', 2, { hidden: true }),
      row('git', 'archive', '归档对话', 3, { archived: true }),
    ]
    return { rows, sidebar }
  }

  async function call(method, p) {
    if (agy && method === 'legacyList') return []
    switch (method) {
      case 'info': return { home: base, dataDir: base, defaultWork: cwd, standalone: agy }
      case 'desktopOptions': return { motion: 'reduce', bell: 'off' }
      case 'windowTheme': return
      case 'brokerStatus': return { legacy: false }
      case 'scopeGet': return { config: {}, templates: [], global: {} }
      case 'projectTree': return { nodes: [], members: {} }
      case 'history': return structuredClone(history).sort((a, b) => b.updated - a.updated)
      case 'workers': return structuredClone([...workers.values()])
      case 'fuseLinks': return structuredClone(links)
      case 'agyList': return agy && p?.sidebar === true ? agyList() : []
      case 'commandRegistration':
        if (p.action !== 'status') throw Error(`Unexpected command registration: ${p.action}`)
        return { registered: true, commands: ['rf', 'fomp'].map(name => ({ name, status: 'managed' })), others: [] }
      case 'searchSources':
        if (!Array.isArray(p.sources) || !Array.isArray(p.hidden)) throw Error('Invalid search sources')
        return { sources: p.sources, hidden: p.hidden }
      case 'nativeModes': case 'plugins': return []
      default:
        errors.push(`Unexpected forge.call(${method})`)
        throw Error(errors.at(-1))
    }
  }
  window.forge = { call, on(fn) { listeners.add(fn); return () => listeners.delete(fn) } }

  function step(action, id, age) {
    const frame = (type, fields) => emit({ type: 'rpc', id, frame: { type, ...fields } })
    switch (action) {
      case 'touch': case 'message': {
        const row = history.find(row => row.id === id)
        row.updated = Date.now()
        if (action === 'touch') row.preview = `Metadata ${row.updated}`
        else row.messageAt = age ? now - age * minute : row.updated
        emit({ type: 'reloadList' })
        return action === 'touch' ? row.preview : `最近消息 · ${new Date(row.messageAt).toLocaleString()}`
      }
      case 'tool':
        frame('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: 'Thinking' } })
        frame('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'Checking' },
          { type: 'toolCall', id: 'check', name: 'read', arguments: {} }], stopReason: 'toolUse', timestamp: Date.now() } })
        frame('tool_execution_start', { toolCallId: 'check', toolName: 'read', args: {} })
        frame('tool_execution_end', { toolCallId: 'check', toolName: 'read' })
        break
      case 'prompt': {
        observer.disconnect()
        const timestamp = now - age * minute
        frame('message_start', { message: { role: 'user', attribution: 'user', content: 'Continue', timestamp } })
        return `最近消息 · ${new Date(timestamp).toLocaleString()}`
      }
      case 'start':
        worker(id, true)
        frame('agent_start')
        break
      case 'wait':
        frame('extension_ui_request', { id: 'approval', method: 'confirm', title: 'Smoke confirmation' })
        worker(id, false, ['approval'])
        break
      case 'resume':
        frame('extension_ui_request', { method: 'cancel', targetId: 'approval' })
        worker(id, true)
        break
      case 'complete':
        frame('message_end', { message: { role: 'assistant', content: 'Done', stopReason: 'stop', timestamp: Date.now() } })
        frame('agent_end', { isTerminal: true })
        frame('session_settled')
        worker(id, false)
        break
      case 'release':
        if (fuse) {
          links.find(link => link.sid === id).status = 'cancelled'
          emit({ type: 'fuse', id: 'Root' })
        }
        frame('session_settled')
        worker(id, false)
        break
      default: throw Error(`Unknown action ${action}`)
    }
  }

  function snapshot() {
    const nav = document.querySelector('.forge-nav')
    const toggle = nav?.querySelector('.on-fuse-toggle')
    const rows = [...(nav?.querySelectorAll('.on-session') || [])].map(el => {
      const button = el.querySelector('.on-open'), rect = el.getBoundingClientRect()
      const name = button.querySelector(':scope > span').textContent.trim()
      const status = button.querySelector('.os-waiting') ? 'waiting' : button.querySelector('.os-busy') ? 'busy'
        : button.querySelector('.os-unread') ? 'unread' : button.querySelector('.os-failed') ? 'failed' : ''
      return { name, label: status ? `${name} ${status}` : name, title: button.title, line: el.dataset.fuse,
        top: rect.top, visible: rect.width > 0 && rect.height > 0 && el.checkVisibility() }
    })
    return { rows, errors, sort: nav?.querySelector('.on-sort')?.title,
      expanded: toggle?.getAttribute('aria-expanded'), running: toggle?.hasAttribute('data-running') }
  }
  // Until the first real prompt, even a transient jump from a tool or reload
  // would move B above the other conversation under the pointer.
  const observer = new MutationObserver(() => {
    const names = snapshot().rows.filter(row => row.visible).sort((a, b) => a.top - b.top).map(row => row.name)
    if (names.includes('B') && names.at(-1) !== 'B') {
      errors.push(`B moved without a message: ${names.join(' > ')}`)
      observer.disconnect()
    }
  })
  function watch() {
    observer.observe(document.querySelector('.forge-nav'), { subtree: true, childList: true, attributes: true })
  }
  window.sidebarSmoke = { step, snapshot, watch }
}

async function exercise(page, fuse, latest) {
  const url = new URL(pathToFileURL(ui))
  if (fuse) url.searchParams.set('fuse', '1')
  if (latest) url.searchParams.set('latest', '1')
  await page.goto(url.href)
  const mode = `${fuse ? 'Fuse' : 'A/B'} · ${latest ? '最新排序' : '默认排序'}`
  let running = true
  async function check(action, expected, id, age) {
    const label = [mode, action, id, age].filter(Boolean).join(' ')
    const expanded = fuse && expected.length === 4
    let clock
    try {
      if (action === 'toggle') await page.locator('.forge-nav .on-fuse-toggle').click()
      else if (action !== 'initial') {
        if (action === 'release') running = false
        clock = await page.evaluate(args => window.sidebarSmoke.step(...args), [action, id, age])
      }
      // Wait for the *input* to appear in the UI, independently of the order
      // under test. In particular a reload with unchanged labels must paint its new time.
      await page.waitForFunction(({ expected, id, clock, fuse, expanded, running }) => {
        const state = window.sidebarSmoke.snapshot()
        if (state.errors.length) return true
        if (fuse && (state.expanded !== String(expanded) || state.running !== running)) return false
        if (clock && !state.rows.find(row => row.name === id)?.title.includes(clock)) return false
        return state.rows.length === expected.length && expected.every(label => state.rows.some(row => row.label === label && row.visible))
      }, { expected, id, clock, fuse, expanded, running })
      const state = await page.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        return window.sidebarSmoke.snapshot()
      })
      assert.deepEqual(state.errors, [])
      assert.equal(state.sort, `排序方式 · ${latest ? '最新排序' : '默认排序'}`)
      assert.deepEqual(state.rows.map(row => row.label), expected)
      assert(state.rows.every((row, i, rows) => row.visible && (!i || row.top > rows[i - 1].top)), 'Row positions disagree with DOM order')
      assert.deepEqual(state.rows.filter(row => row.line).map(row => [row.name, row.line]), expanded ?
        [['Root', 'first'], ['Zulu', 'middle'], ['Alpha', 'last']] : [])
      if (fuse) {
        assert.equal(state.expanded, String(expanded))
        assert.equal(state.running, running)
      }
      if (action === 'initial') await page.evaluate(() => window.sidebarSmoke.watch())
    } catch (error) {
      console.error(label, { expected, clock }, await page.evaluate(() => window.sidebarSmoke?.snapshot()).catch(() => null))
      throw error
    }
  }
  if (!fuse) {
    await check('initial', ['A busy', 'B'])
    await check('touch', ['A busy', 'B'], 'B')
    await check('start', ['A busy', 'B busy'], 'B')
    await check('tool', ['A busy', 'B busy'], 'B')
    await check('wait', ['A busy', 'B waiting'], 'B')
    await check('resume', ['A busy', 'B busy'], 'B')
    await check('prompt', ['B busy', 'A busy'], 'B', 6)
    await check('prompt', ['A busy', 'B busy'], 'A', 5)
    await check('complete', ['B unread', 'A busy'], 'B')
    await check('release', ['B unread', 'A'], 'A')
    await check('message', ['A', 'B unread'], 'A', -1)
  } else {
    const folded = ['Root', 'B'], family = ['Root', 'Zulu', 'Alpha busy']
    await check('initial', folded)
    await check('toggle', [...family, 'B'])
    const status = name => page.locator('.forge-nav .on-session').filter({has:page.getByText(name,{exact:true})}).locator('time')
    assert.equal(await status('Zulu').textContent(), '已完成')
    assert.equal(await status('Alpha').textContent(), '运行中')
    await check('touch', [...family, 'B'], 'B')
    await check('message', [...family, 'B'], 'Zulu', 5)
    await check('message', [...family, 'B'], 'Alpha', 4)
    await check('toggle', folded)
    await check('touch', folded, 'B')
    await check('toggle', [...family, 'B'])
    await check('start', [...family, 'B busy'], 'B')
    await check('prompt', ['B busy', ...family], 'B', 3)
    await check('complete', ['B unread', ...family], 'B')
    await check('release', ['B unread', 'Root', 'Zulu', 'Alpha'], 'Alpha')
    assert.equal(await status('Alpha').textContent(), '已取消')
    assert.match(await page.locator('.forge-nav .on-fuse-toggle').getAttribute('title'), /无运行中的任务/)
  }
  console.log(`${mode} passed`)
}

async function exerciseAntigravity(page) {
  const url = new URL(pathToFileURL(ui))
  url.searchParams.set('agy', '1')
  // Fit even the expanded list in the virtualizer's viewport for this last scenario.
  await page.setViewportSize({ width: 1440, height: 1200 })
  await page.goto(url.href)
  const nav = page.locator('.forge-nav')
  const source = (name, pressed) => nav.locator('.on-source').getByRole('button', { name, exact: true, pressed })
  const more = nav.locator('.on-more')
  const folded = nav.locator('.on-name').filter({ hasText: /^折叠项目$/ })
  const archive = nav.locator('.on-footer button[aria-pressed]')

  async function check(name, expected) {
    await source(name, true).waitFor()
    await nav.locator('.on-row').first().waitFor()
    const state = await nav.evaluate(async nav => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const list = nav.querySelector('.on-scroll')
      const rows = [...list.querySelectorAll('.on-row')].map(row => {
        const label = row.querySelector('.on-name, .on-open > span, .on-more')
        return { text: label.textContent.trim(), top: label.getBoundingClientRect().top, visible: label.checkVisibility() }
      }).sort((a, b) => a.top - b.top)
      const { groupBy, sortBy, pinSortBy } = JSON.parse(localStorage.getItem('forge.sidebar.v1'))
      return { rows, fits: list.scrollHeight <= list.clientHeight, errors: window.sidebarSmoke.snapshot().errors,
        group: nav.querySelector('.on-group-mode').textContent.trim(), sort: nav.querySelector('.on-sort').title,
        saved: { groupBy, sortBy, pinSortBy } }
    })
    const forge = name === 'Forge'
    assert.deepEqual(state.errors, [])
    assert(state.fits, `${name} virtual list exceeds viewport`)
    assert.equal(state.group, forge ? '固定项目' : '动态项目')
    assert.equal(state.sort, `排序方式 · ${forge ? '默认排序' : '最新排序'}`)
    assert.deepEqual(state.saved, { groupBy: 'default', sortBy: 'default', pinSortBy: 'default' })
    assert(state.rows.every((row, i, rows) => row.visible && (!i || row.top > rows[i - 1].top)), `${name} hidden or overlapping rows`)
    const labels = state.rows.map(row => row.text)
    assert.doesNotMatch(labels.join('\n'), /git\s*·/i)
    assert.deepEqual(labels, expected)
  }

  const git = Array.from({ length: 9 }, (_, i) => `Git ${i + 1}`)
  const checkForge = () => check('Forge', ['git', 'A', 'B'])
  async function checkAgy({ expanded = false, open = false } = {}) {
    await check('Antigravity', [
      '已置顶', '置顶提示较新', '置顶更新较新', '项目', '游戏', '置顶更新较新', '置顶提示较新', '游戏主线', 'git',
      ...git.slice(0, expanded ? 9 : 6), expanded ? '收起' : '显示其余 3 项',
      '折叠项目', ...(open ? ['折叠内对话'] : []),
    ])
    assert.equal(await folded.getAttribute('aria-expanded'), String(open))
    assert.equal(await nav.locator('.on-group [title^="置顶排序方式"]').getAttribute('title'), '置顶排序方式 · 最新提示词')
  }

  await checkForge()
  await source('Antigravity').click()
  await checkAgy()
  await more.click()
  await checkAgy({ expanded: true })
  await more.click()
  await checkAgy()
  await folded.click()
  await checkAgy({ open: true })
  await folded.click()
  await checkAgy()
  await archive.click()
  await check('Antigravity', ['归档对话'])
  await archive.click()
  await checkAgy()
  await source('Forge').click()
  await checkForge()
  await source('Antigravity').click()
  await checkAgy()
  console.log('Antigravity · Forge 来源切换 passed')
}

async function locateOriginal(page, shortcut, name) {
  await shortcut.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '定位到原位置', exact: true }).click()
  await page.waitForFunction(name => {
    const scroll = document.querySelector('.forge-nav .on-scroll')
    const target = scroll.querySelector('.on-row.on-located:not([data-shortcut])')
    if (target?.querySelector('.on-open > span')?.textContent !== name) return false
    const row = target.getBoundingClientRect(), box = scroll.getBoundingClientRect()
    return scroll.scrollTop > 0 && row.top >= box.top && row.bottom <= box.bottom
  }, name)
}

async function exerciseLocate(page) {
  const url = new URL(pathToFileURL(ui))
  url.searchParams.set('locate','1')
  await page.goto(url.href)
  const nav = page.locator('.forge-nav')
  const shortcut = nav.locator('.on-row[data-shortcut="session"] .on-open')
  await shortcut.waitFor()
  assert.equal(await nav.locator('.on-sort').getAttribute('title'),'排序方式 · 手动排序')
  assert.deepEqual(await nav.locator('.on-row:not([data-shortcut]) .on-open > span').allTextContents(),['A','B','History 1','History 2','History 3','History 4'])
  await nav.getByText('查看全部 62 个对话',{exact:true}).waitFor()
  await locateOriginal(page, shortcut, 'History 60')
  await nav.locator('.on-more').filter({hasText:'收起'}).waitFor()
  assert.deepEqual((await nav.locator('.on-session .on-open > span').allTextContents()).slice(-2),['History 59','History 60'])
  console.log('Migration and locate beyond the virtualized project preview passed')
}

async function exerciseRecent(page, shot) {
  const url = new URL(pathToFileURL(ui))
  url.searchParams.set('recent', '1')
  await page.goto(url.href)
  const nav = page.locator('.forge-nav'), tree = nav.locator('.on-scroll')
  const pane = nav.locator('.on-recent-slot .on-recent'), list = pane.locator('.on-recent-scroll')
  const hours = pane.locator('.on-recent-hours'), toggle = pane.locator('.on-recent-toggle')
  const grip = pane.getByRole('separator', { name: '调整最近对话高度' })
  const titles = list.locator('.on-recent-row > span')
  const first = ['发布计划', '昨日构建', '新建草稿', '检查搜索结果', '调整侧栏图标']
  const count = n => toggle.getByText(String(n), { exact: true }).waitFor()
  const saved = (key, value) => page.waitForFunction(([key, value]) =>
    JSON.parse(localStorage.getItem('forge.sidebar.v1')).recentChats?.[key] === value, [key, value])

  const directPin = nav.locator('.on-row[data-shortcut="session"]').getByText('发布计划', { exact: true })
  await directPin.waitFor()
  await list.getByText(first[0], { exact: true }).waitFor()
  const titleLeft = el => el.getBoundingClientRect().left
  assert.equal(await directPin.evaluate(titleLeft), await titles.first().evaluate(titleLeft), 'Pinned and recent titles should align')
  assert.equal(await hours.inputValue(), '24')
  await count(38)
  const recentRow = list.locator('.on-recent-row').filter({hasText:first[0]})
  const originalRow = nav.locator('.on-row:not([data-shortcut]) .on-open').filter({hasText:first[0]})
  assert.equal(await titles.first().textContent(), '昨日构建')
  assert.equal(await recentRow.locator('time').textContent(), '2分')
  const clock = await page.evaluate(id => window.sidebarSmoke.step('message',id),first[0])
  await recentRow.getByText('刚刚',{exact:true}).waitFor()
  assert.deepEqual((await titles.allTextContents()).slice(0, first.length), first)
  for (const row of [recentRow, originalRow, nav.locator('[data-shortcut="session"] .on-open')]) {
    assert.equal(await row.locator('time').textContent(),'刚刚')
    assert.ok((await row.getAttribute('title')).includes(clock))
  }
  if (shot) await page.locator('.rail').screenshot({ path: shot, scale: 'css' })
  await recentRow.hover()
  for (const [step, label] of [['start','运行中'],['wait','待处理'],['resume','运行中'],['complete','未读']]) {
    await page.evaluate(args => window.sidebarSmoke.step(...args), [step, first[0]])
    await originalRow.getByText(label,{exact:true}).waitFor({state:'attached'})
    await recentRow.getByText(label,{exact:true}).waitFor({state:'attached'})
    const color = el => getComputedStyle(el).color
    assert.equal(await recentRow.locator('time').evaluate(color),await originalRow.locator('time').evaluate(color))
  }
  await hours.selectOption('1')
  await count(5)
  await saved('hours', 1)
  assert.deepEqual(await titles.allTextContents(), first, 'Include recent replies to old prompts and the direct pin, exclude nonmembers')
  await hours.selectOption('72')
  await count(39)
  await hours.selectOption('24')
  await count(38)

  // Both running chats follow actual messages until the pointer enters the list.
  const pair = first.slice(0,2)
  const recentButton = id => list.locator(`.on-recent-row[data-session-id="${id}"]`)
  const step = (action,id,age) => page.evaluate(args => window.sidebarSmoke.step(...args),[action,id,age])
  const expectPair = async expected => {
    const visible = await list.locator('.on-recent-row').evaluateAll(rows => rows.slice(0,2).map(el => ({
      id:el.dataset.sessionId, y:el.getBoundingClientRect().top,
    })))
    assert.deepEqual(visible.map(row => row.id),expected)
    assert(visible[0].y < visible[1].y)
  }
  await hours.hover()
  for (const id of pair) {
    await step('start',id)
    await recentButton(id).getByText('运行中',{exact:true}).waitFor()
    await expectPair(pair)
  }
  const reversed = [pair[1],pair[0]]
  async function message(id, age) {
    const clock = await step('message',id,age)
    await page.waitForFunction(([id,clock]) => document.querySelector(`.on-recent-row[data-session-id="${id}"]`)?.title.includes(clock),[id,clock])
  }
  for (let i=1;i<=5;i++) {
    await message(pair[i%2],-i)
    await expectPair(i%2 ? reversed : pair)
  }
  const switchTo = name => nav.locator(`.space-card[aria-label="${name}"]`).click()
  await switchTo('全部')
  await count(39)
  await expectPair(reversed)
  await switchTo('开发')
  await count(38)
  await expectPair(reversed)
  await recentButton(pair[1]).hover()
  await message(pair[0],-6)
  await expectPair(reversed)
  for (const id of pair) {
    await step('release',id)
    await recentButton(id).locator('.os-busy').waitFor({state:'detached'})
    await expectPair(reversed)
  }
  await hours.hover()
  await titles.first().filter({hasText:pair[0]}).waitFor()
  await expectPair(pair)
  console.log('最近对话 · 双任务新消息排序、工作区切换、悬停保护和移出重排 passed')

  await toggle.click()
  await list.waitFor({ state: 'hidden' })
  await saved('collapsed', true)
  await toggle.click()
  await list.waitFor()
  const height = async () => (await pane.boundingBox()).height
  const initial = await height(), box = await grip.boundingBox()
  const x = box.x + box.width / 2, y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x, y + 60, { steps: 4 })
  await page.mouse.up()
  await saved('height', Math.round(initial + 60))
  assert.equal(await height(), initial + 60)
  await grip.dblclick()
  await saved('height', undefined)
  assert.equal(await height(), initial)

  await nav.locator('.on-view').click()
  const show = page.getByRole('menuitemcheckbox', { name: '显示最近对话', exact: true })
  assert.equal(await show.getAttribute('aria-checked'), 'true')
  await show.click()
  await pane.waitFor({ state: 'hidden' })
  await saved('enabled', false)
  if (!await show.isVisible()) await nav.locator('.on-view').click()
  assert.equal(await show.getAttribute('aria-checked'), 'false')
  await show.click()
  await list.waitFor()
  await saved('enabled', true)
  if (await show.isVisible()) await page.keyboard.press('Escape')

  assert(await tree.evaluate(el => el.scrollHeight > el.clientHeight), 'Project tree must also be scrollable')
  const top = await tree.evaluate(el => el.scrollTop)
  await list.hover()
  await page.mouse.wheel(0, 2000)
  await page.waitForFunction(() => {
    const el = document.querySelector('.on-recent-scroll')
    return el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 1
  })
  assert.equal(await tree.evaluate(el => el.scrollTop), top, 'Recent list scrolled the project tree')
  await locateOriginal(page, list.getByText('整理项目目录', { exact: true }), '整理项目目录')
  assert.deepEqual(await page.evaluate(() => window.sidebarSmoke.snapshot().errors), [])
  console.log('最近对话 · 工作区、最近消息、折叠、调整高度、独立滚动和定位 passed')
}

async function test() {
  assert(fs.existsSync(ui), `Missing ${ui}. Build the renderer first.`)
  const shot = process.env.FORGE_RECENT_SHOT && path.resolve(process.env.FORGE_RECENT_SHOT)
  // Also protect module resolution in the launcher (e.g. ELECTRON_OVERRIDE_DIST_PATH).
  for (const key of Object.keys(process.env)) {
    if (/^(FORGE_|ORBIT_|OMP_|PI_|ELECTRON_|NODE_|PW_|PLAYWRIGHT_)|_PROXY$/i.test(key)) delete process.env[key]
  }
  const launchDesktop = require('./smoke-launch.cjs')
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sidebar-running-'))
  const cwd = path.join(base, 'project'), errors = []
  let app
  try {
    fs.mkdirSync(cwd)
    app = await launchDesktop({ entry: __filename, env: isolatedEnv(base) })
    const page = await app.firstWindow({ timeout: 10000 })
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => errors.push(error))
    await page.addInitScript(install, { base, cwd })
    for (const latest of [false, true]) {
      for (const fuse of [false, true]) {
        try { await exercise(page, fuse, latest) }
        catch (error) { errors.push(error) }
      }
    }
    try { await exerciseLocate(page) }
    catch (error) { errors.push(error) }
    try { await exerciseRecent(page, shot) }
    catch (error) { errors.push(error) }
    try { await exerciseAntigravity(page) }
    catch (error) { errors.push(error) }
    if (errors.length) throw new AggregateError(errors, 'Sidebar running UI smoke failed')
  } finally {
    if (app) await app.close().catch(() => {})
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  }
}

if (process.versions.electron) hiddenHost().catch(error => { console.error(error); require('electron').app.exit(1) })
else test().catch(error => { console.error(error); process.exitCode = 1 })
