// node backend/right-dock-ui-smoke.cjs — isolated hidden desktop check for the globally closed right dock.
'use strict'
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), assert = require('node:assert/strict')
const { once } = require('node:events'), { randomUUID } = require('node:crypto')
const launchDesktop = require('./smoke-launch.cjs'), { profile } = require('./fuse-smoke.cjs')

const DOCK_VERSION = 2, DEFAULT_WIDTH = 460, LEGACY_WIDTH = 520
const storageKey = id => `forge.dock.${id}`

function fixture(dir, cwd, title, age) {
  const id = randomUUID(), time = Date.now() - age
  const timestamp = new Date(time).toISOString()
  const file = path.join(dir, `${timestamp.replace(/[.:]/g, '-')}_${id}.jsonl`)
  const rows = [
    { type: 'session', version: 3, id, cwd, timestamp, title },
    { type: 'message', id: '00000001', parentId: null, timestamp,
      message: { role: 'user', attribution: 'user', content: `Question ${title}`, timestamp: time } },
    { type: 'message', id: '00000002', parentId: '00000001', timestamp: new Date(time + 1000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: `Reply ${title}` }], timestamp: time + 1000,
        provider: 'demo-local', model: 'demo-root', api: 'openai-completions', stopReason: 'stop' } },
  ]
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  const stamp = new Date(time)
  fs.utimesSync(file, stamp, stamp)
  return { id, title, file }
}

async function exercise(page, fixtures) {
  const { legacy, fuseRoot, fuseCaptain, cwd } = fixtures
  const nav = page.locator('.forge-nav')
  const row = title => nav.locator('.on-session .on-open').filter({ has: page.getByText(title, { exact: true }) })
  const activeRow = title => nav.locator('.on-session.active .on-open').filter({ has: page.getByText(title, { exact: true }) })
  const dockToggle = () => page.locator('.titlebar button[title="切换工作面板 Ctrl+Shift+B"]')
  const dockClose = () => page.locator('aside.dock button[title="收起工作面板"]')

  async function dockView(id) {
    return page.evaluate(key => {
      const el = document.querySelector('aside.dock')
      const style = el ? getComputedStyle(el) : null
      const rect = el ? el.getBoundingClientRect() : null
      const visible = !!el && !!style && style.display !== 'none' && style.visibility !== 'hidden'
        && rect.width > 0 && rect.height > 0
      const tabs = [...document.querySelectorAll('aside.dock [role="tab"]')].map(tab => ({
        title: tab.getAttribute('title'),
        text: tab.textContent.trim(),
        selected: tab.getAttribute('aria-selected') === 'true',
      }))
      let stored = null
      try { stored = JSON.parse(localStorage.getItem(key) || 'null') } catch {}
      return {
        mounted: !!el, visible, display: style?.display ?? null,
        width: el?.style.getPropertyValue('--dock') ?? null, tabs, stored,
      }
    }, storageKey(id))
  }

  async function waitDock(id, visible, label) {
    try {
      await page.waitForFunction(visible => {
        const el = document.querySelector('aside.dock')
        if (!el) return false
        const style = getComputedStyle(el), rect = el.getBoundingClientRect()
        const shown = style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
        return shown === visible
      }, visible, { timeout: 15000 })
    } catch (error) {
      const state = await dockView(id).catch(() => null)
      throw Error(`${label} did not become ${visible ? 'visible' : 'hidden'}: ${JSON.stringify(state)}`)
    }
  }

  async function waitStored(id, expected, label) {
    const key = storageKey(id)
    try {
      await page.waitForFunction(({ key, expected }) => {
        const raw = localStorage.getItem(key)
        if (!raw) return false
        let value
        try { value = JSON.parse(raw) } catch { return false }
        if (!value || value.version !== expected.version) return false
        if (expected.show !== undefined && value.show !== expected.show) return false
        if (expected.key !== undefined && value.key !== expected.key) return false
        if (expected.width !== undefined && value.width !== expected.width) return false
        if (expected.files && !(Array.isArray(value.tabs) && value.tabs.some(tab => tab.kind === 'files'))) return false
        return true
      }, { key, expected }, { timeout: 15000 })
    } catch (error) {
      const state = await dockView(id).catch(() => null)
      throw Error(`${label} did not persist ${JSON.stringify(expected)}: ${JSON.stringify(state)}`)
    }
  }

  // 1. Legacy OMP session with a pre-v2 auto-persisted open dock.
  const legacyLayout = {
    tabs: [{ key: 'overview', kind: 'overview' }, { key: 'files', kind: 'files', title: '文件' }],
    key: 'files', show: true, width: LEGACY_WIDTH, reveal: { key: 'files', previous: 'overview' },
  }
  await page.evaluate(({ id, key, layout }) => {
    localStorage.setItem('forge.last', JSON.stringify(id))
    localStorage.setItem(key, JSON.stringify(layout))
  }, { id: legacy.id, key: storageKey(legacy.id), layout: legacyLayout })
  await page.reload()
  await activeRow(legacy.title).waitFor()
  assert.equal(await page.evaluate(async id => (await window.forge.call('workers')).some(w => w.id === id || w.sid === id), legacy.id), false, 'legacy history must load without creating a worker')
  await waitDock(legacy.id, false, 'legacy dock on load')
  await waitStored(legacy.id, { version: DOCK_VERSION, show: false, key: legacyLayout.key, width: LEGACY_WIDTH }, 'legacy migration')
  let state = await dockView(legacy.id)
  assert.equal(state.stored.show, false, 'legacy show:true must be forced closed')
  assert.deepEqual(state.stored.tabs, legacyLayout.tabs, 'legacy tabs must be preserved')
  assert.equal(state.stored.key, legacyLayout.key, 'legacy active key must be preserved')
  assert.equal(state.stored.width, LEGACY_WIDTH, 'legacy width must be preserved')
  assert.deepEqual(state.stored.reveal, legacyLayout.reveal, 'legacy reveal must be preserved')
  assert.equal('full' in state.stored, false, 'full must not be persisted')
  assert.equal(state.width, `${LEGACY_WIDTH}px`, 'dock CSS width must use the stored width')
  assert.equal(state.tabs.filter(tab => tab.selected).map(tab => tab.text).join(','), '文件')
  console.log('Legacy dock migration ok: hidden with tabs/key/width/reveal preserved')

  await dockToggle().click()
  await waitDock(legacy.id, true, 'legacy dock manual open')
  await waitStored(legacy.id, { version: DOCK_VERSION, show: true, key: legacyLayout.key, width: LEGACY_WIDTH }, 'legacy manual open')
  state = await dockView(legacy.id)
  assert.deepEqual(state.stored.tabs, legacyLayout.tabs, 'manual open must keep tabs')
  assert.equal(state.width, `${LEGACY_WIDTH}px`)
  await page.reload()
  await activeRow(legacy.title).waitFor()
  await waitDock(legacy.id, true, 'legacy dock after manual-open reload')
  await waitStored(legacy.id, { version: DOCK_VERSION, show: true, key: legacyLayout.key, width: LEGACY_WIDTH }, 'legacy manual-open reload')
  assert.equal((await dockView(legacy.id)).width, `${LEGACY_WIDTH}px`)

  await dockClose().click()
  await waitDock(legacy.id, false, 'legacy dock manual close')
  await waitStored(legacy.id, { version: DOCK_VERSION, show: false }, 'legacy manual close')
  assert.deepEqual((await dockView(legacy.id)).stored.tabs, legacyLayout.tabs, 'collapse must keep tabs')
  await page.reload()
  await activeRow(legacy.title).waitFor()
  await waitDock(legacy.id, false, 'legacy dock after close reload')
  await waitStored(legacy.id, { version: DOCK_VERSION, show: false }, 'legacy manual-close reload')
  console.log('Legacy manual open/close ok: remembered across reloads')

  await dockToggle().click()
  const strip = page.locator('aside.dock .dock-head > .tabs')
  const middle = { button: 'middle' }
  await strip.click({ ...middle, position: { x: 300, y: 15 } })
  await waitDock(legacy.id, false, 'middle click on blank tab strip')
  await waitStored(legacy.id, { version: DOCK_VERSION, show: false, key: 'files' }, 'middle click collapse')
  assert.deepEqual((await dockView(legacy.id)).stored.tabs, legacyLayout.tabs)
  await dockToggle().click()
  await strip.locator('[title="概览"]').click()
  const overview = page.locator('aside.dock .overview:visible')
  await overview.locator('button.entry').first().click(middle)
  assert(await overview.isVisible(), 'middle click on a control must not collapse the dock')
  await overview.click({ ...middle, position: { x: 60, y: 4 } })
  await waitDock(legacy.id, false, 'middle click on dock content')
  await dockToggle().click()
  const filesTab = strip.locator('[title="文件"]')
  await filesTab.locator('span').click(middle)
  await filesTab.waitFor({ state: 'detached' })
  assert.equal(await strip.locator('[aria-selected="true"]').innerText(), '概览')
  await overview.locator('button.entry').filter({ hasText: /^文件$/ }).click()
  await filesTab.locator('svg').first().click(middle)
  await filesTab.waitFor({ state: 'detached' })
  assert(await overview.isVisible(), 'closing the active tab should reveal its neighbour')
  await strip.locator('[title="概览"]').click(middle)
  await waitDock(legacy.id, false, 'middle click on last tab')
  console.log('Middle click collapsed the dock, preserved tabs and closed background, active and last tabs')

  // 2. A brand-new OMP conversation starts closed and stays closed.
  const group = nav.locator('.on-group').filter({ hasText: 'project' })
  await group.hover()
  await group.getByTitle('新建 OMP 对话', { exact: true }).click()
  await row('新对话').waitFor()
  await activeRow('新对话').waitFor()
  const freshId = await page.evaluate(() => JSON.parse(localStorage.getItem('forge.last')))
  assert.ok(freshId && freshId !== legacy.id, 'new OMP conversation needs its own id')
  await waitDock(freshId, false, 'new conversation dock')
  await waitStored(freshId, { version: DOCK_VERSION, show: false, key: 'overview', width: DEFAULT_WIDTH }, 'new conversation defaults')
  state = await dockView(freshId)
  assert.equal(state.stored.tabs.length, 1)
  assert.equal(state.stored.tabs[0].kind, 'overview')
  assert.equal(state.width, `${DEFAULT_WIDTH}px`)
  await page.locator('.primary-view .oc-compose textarea:not([readonly]):enabled').waitFor()
  await page.waitForFunction(async id => (await window.forge.call('workers'))
    .some(worker => (worker.id === id || worker.sid === id) && worker.busy === false), freshId, { polling: 100 })
  await page.reload()
  await nav.locator('.on-session.active').waitFor()
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('forge.last'))), freshId)
  await waitDock(freshId, false, 'new conversation dock after reload')
  await waitStored(freshId, { version: DOCK_VERSION, show: false, key: 'overview', width: DEFAULT_WIDTH }, 'new conversation after reload')
  await page.locator('.primary-view .oc-compose textarea:not([readonly]):enabled').waitFor()
  console.log('New OMP conversation defaults ok: hidden before and after reload')

  // 4. Automatic renderer event paths must register tabs quietly, never reveal the dock.
  await page.evaluate(() => window.forge.emit({ type: 'navigate', tab: { kind: 'files' } }))
  await waitStored(freshId, { version: DOCK_VERSION, show: false, files: true }, 'quiet navigate')
  state = await dockView(freshId)
  assert.equal(state.visible, false, 'navigate must not reveal the dock')
  assert.equal(state.stored.show, false, 'navigate must not persist show:true')
  assert.equal(state.stored.reveal ?? null, null, 'quiet navigate must not set reveal')
  assert.equal(state.stored.width, DEFAULT_WIDTH)
  const requestId = randomUUID()
  await page.evaluate(({ id, requestId }) => window.forge.emit({
    type: 'workspacePanel', id, sid: id, requestId, tab: { kind: 'overview' },
  }), { id: freshId, requestId })
  await waitStored(freshId, { version: DOCK_VERSION, show: false, key: 'overview' }, 'quiet workspacePanel')
  await page.waitForTimeout(150)
  state = await dockView(freshId)
  assert.equal(state.visible, false, 'workspacePanel must not reveal the dock')
  assert.equal(state.stored.show, false, 'workspacePanel must not persist show:true')
  assert.equal(state.stored.reveal ?? null, null, 'quiet workspacePanel must not set reveal')
  console.log('Background navigate/workspacePanel ok: quiet tabs, dock stays hidden')

  // 3. Fuse family sessions and automatic config.layout restoration stay quiet.
  const fuseRootRow = nav.locator('.on-session').filter({ has: page.getByText(fuseRoot.title, { exact: true }) })
  await fuseRootRow.waitFor()
  await fuseRootRow.locator('.on-fuse-toggle[aria-expanded="false"]').click()
  await row(fuseCaptain.title).waitFor()
  assert.equal(await nav.locator('.on-session[data-fuse]').filter({ has: page.getByText(fuseCaptain.title, { exact: true }) }).count(), 1,
    'Fuse captain should be linked in the sidebar family')
  await row(fuseRoot.title).click()
  await activeRow(fuseRoot.title).waitFor()
  assert.equal(await page.evaluate(async id => (await window.forge.call('workers')).some(w => w.id === id || w.sid === id), fuseRoot.id), false, 'Fuse root history must load without creating a worker')
  await waitDock(fuseRoot.id, false, 'Fuse root dock')
  await waitStored(fuseRoot.id, { version: DOCK_VERSION, show: false, width: DEFAULT_WIDTH }, 'Fuse root defaults')

  await page.evaluate(({ id, cwd }) => window.forge.call('scopeUpdate', {
    id, cwd, scope: 'session', patch: { layout: 'code' },
  }), { id: fuseCaptain.id, cwd })
  await row(fuseCaptain.title).click()
  await activeRow(fuseCaptain.title).waitFor()
  await waitDock(fuseCaptain.id, false, 'Fuse captain dock with auto layout')
  await waitStored(fuseCaptain.id, { version: DOCK_VERSION, show: false, files: true }, 'Fuse auto config.layout')
  state = await dockView(fuseCaptain.id)
  assert.equal(state.visible, false, 'auto config.layout must not reveal a hidden dock')
  assert.equal(state.stored.show, false)
  assert.equal(state.stored.reveal ?? null, null, 'auto config.layout quiet open must not set reveal')

  // Automatic focus layout must not erase a manually opened dock.
  await dockToggle().click()
  await waitDock(fuseCaptain.id, true, 'Fuse captain dock manual open')
  await waitStored(fuseCaptain.id, { version: DOCK_VERSION, show: true }, 'Fuse captain manual open')
  await page.evaluate(({ id, cwd }) => window.forge.call('scopeUpdate', {
    id, cwd, scope: 'session', patch: { layout: 'focus' },
  }), { id: fuseCaptain.id, cwd })
  await page.locator('.rail').waitFor({ state: 'detached' })
  await page.locator('.primary-view .oc-compose textarea:not([readonly]):enabled').waitFor()
  assert.equal(await page.evaluate(async id => (await window.forge.call('workers')).some(w => w.id === id || w.sid === id), fuseCaptain.id), false, 'Fuse captain history must stay offline without a worker')
  state = await dockView(fuseCaptain.id)
  assert.equal(state.visible, true, 'auto focus layout closed a manually opened dock')
  assert.equal(state.stored.show, true, 'auto focus layout erased manual open memory')
  console.log('Fuse sessions and auto config.layout ok: hidden automatically, manual open remembered')
}

async function test() {
  const originalCwd = process.cwd(), originalEnv = { ...process.env }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-dock-'))
  const cwd = path.join(base, 'project'), dataDir = path.join(base, 'data')
  let app, page, isolated = false, modelRequests = 0
  const pageErrors = [], routes = new Set()
  const server = http.createServer((req, res) => {
    if (req.method === 'POST') modelRequests++
    routes.add(`${req.method} ${String(req.url || '').slice(0, 64)}`)
    res.writeHead(404)
    res.end()
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    profile(base, cwd, dataDir, server.address().port)
    process.env.OMP_DAEMON_DIR = path.join(base, 'daemon')
    const dir = path.join(base, '.omp', 'agent', 'sessions', '-project')
    fs.mkdirSync(dir, { recursive: true })
    const legacy = fixture(dir, cwd, 'Dock Legacy', 20000)
    const fuseRoot = fixture(dir, cwd, 'Dock Fuse Root', 60000)
    const fuseCaptain = fixture(dir, cwd, 'Fuse · DockCaptain', 40000)
    fs.writeFileSync(path.join(dataDir, 'fuse-tasks.json'), JSON.stringify({
      groups: [{
        sid: fuseCaptain.id, id: fuseCaptain.id, rootSid: fuseRoot.id, name: 'DockCaptain',
        workers: [], status: 'completed', cost: 0, cwd, updated: Date.now() - 40000,
      }],
    }))
    fs.writeFileSync(path.join(dataDir, 'desktop-options.json'), JSON.stringify({
      acceleration: false, tray: false, bell: 'off',
    }))
    app = await launchDesktop({ env: { ...process.env, APPDATA: base, LOCALAPPDATA: base } })
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), path.join(dataDir, 'desktop'))
    page = await app.firstWindow()
    page.setDefaultTimeout(20000)
    page.on('pageerror', error => pageErrors.push(error))
    assert.equal(await page.evaluate(async () => (await window.forge.call('info')).dataDir), dataDir)
    isolated = true
    await exercise(page, { legacy, fuseRoot, fuseCaptain, cwd })
    assert.equal(modelRequests, 0, `Test must not send model requests: ${[...routes].join(', ')}`)
    assert.deepEqual(pageErrors.map(error => String(error.stack || error)), [], 'Renderer raised pageerror')
    console.log('Right dock smoke passed')
  } catch (error) {
    console.error('Right dock test failed', String(error.stack || error).slice(0, 1200))
    if (page && !page.isClosed()) {
      const diagnostics = await page.evaluate(() => {
        const el = document.querySelector('aside.dock')
        const style = el ? getComputedStyle(el) : null
        const rect = el ? el.getBoundingClientRect() : null
        return {
          last: localStorage.getItem('forge.last'),
          docks: Object.fromEntries(Object.keys(localStorage).filter(key => key.startsWith('forge.dock.')).map(key => [key, localStorage.getItem(key)])),
          active: [...document.querySelectorAll('.forge-nav .on-session.active .on-open > span')].map(node => node.textContent),
          aside: el ? { display: style.display, width: rect.width, height: rect.height } : null,
        }
      }).catch(() => null)
      if (diagnostics) console.error('Dock diagnostics', JSON.stringify(diagnostics).slice(0, 1200))
    }
    if (pageErrors.length) console.error('Page errors', pageErrors.map(error => String(error.stack || error)).join('\n').slice(0, 1200))
    if (routes.size) console.error('Loopback routes', [...routes].slice(0, 12).join(', '))
    throw error
  } finally {
    if (isolated && page && !page.isClosed()) {
      await page.waitForFunction(async()=>!(await window.forge.call('workers')).some(w=>w.busy),null,{timeout:6000}).catch(()=>{})
      await page.evaluate(() => window.forge.call('shutdown')).catch(() => {})
    }
    if (app) await app.close().catch(() => {})
    process.chdir(originalCwd)
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key]
    Object.assign(process.env, originalEnv)
    server.close(); server.closeAllConnections()
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
  }
}

test().then(() => process.exit(0), error => {
  console.error(String(error.stack || error).slice(0, 2000))
  process.exit(1)
})
