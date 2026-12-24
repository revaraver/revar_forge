'use strict'
// node backend/forge-migration-ui-smoke.cjs — real preload and dist-v2, no desktop, broker or OMP.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { fileURLToPath, pathToFileURL } = require('node:url')
const dist = path.resolve(__dirname, '../dist-v2')
const ui = path.join(dist, 'index.html')

async function hiddenHost() {
  require('./smoke-host.cjs') // Validate the temporary profile and suppress native dialogs and shell actions.
  const { app, BrowserWindow, ipcMain, session } = require('electron')
  const { HOME: base, FORGE_DATA: dataDir } = process.env
  app.setPath('userData', base)
  app.setPath('sessionData', base)
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('disable-background-networking')
  await app.whenReady()
  const isolated = session.fromPartition('forge-migration-ui') // In memory, shared only across this window's reloads.
  isolated.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
  isolated.webRequest.onBeforeRequest(({ url }, reply) => {
    const target = new URL(url)
    const file = target.protocol === 'file:' && !target.host && path.relative(dist, fileURLToPath(target))
    const local = file && !path.isAbsolute(file) && !file.startsWith('..')
    reply({ cancel: !local && !['about:', 'data:', 'blob:'].includes(target.protocol) })
  })
  const win = new BrowserWindow({ width: 1440, height: 900, show: false, focusable: false, skipTaskbar: true,
    webPreferences: { session: isolated, offscreen: true, backgroundThrottling: false, disableDialogs: true,
      preload: path.resolve(__dirname, '../preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const fail = () => { console.error('Migration window became visible or focused'); app.exit(1) }
  win.on('show', fail)
  win.on('focus', fail)
  if (win.isVisible() || win.isFocused() || win.isFocusable()) fail()
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.setAudioMuted(true)

  // Only supply the desktop responses needed to open one offline chat. Storage belongs to Chromium.
  const chat = { id: 'sid', sid: 'sid', source: 'omp', title: '迁移测试', cwd: base,
    file: path.join(base, 'sid.jsonl'), updated: Date.now() }
  ipcMain.handle('forge-call', (_event, method, params) => {
    switch (method) {
      case 'gestures': return false
      case 'info': return { home: base, defaultWork: base, dataDir }
      case 'desktopOptions': return { motion: 'reduce', bell: 'off' }
      case 'windowTheme': return
      case 'brokerStatus': return { legacy: false }
      case 'scopeGet': return { config: {}, templates: [], global: { approvalMode: 'yolo' } }
      case 'projectTree': return { nodes: [], members: {} }
      case 'history': return [chat]
      case 'promptTimes': return {}
      case 'workers': case 'nativeModes': case 'agyList': case 'plugins': case 'legacyList':
      case 'jobs': case 'sidecars': case 'fuseLinks': case 'probeReferences': case 'restoreCatalog': return []
      case 'compactions': return { rows: [], native: [] }
      case 'fuseState': return { groups: [] }
      case 'offlineHistory':
        assert.equal(params.sid, chat.sid)
        return { sid: chat.sid, state: { sessionId: chat.sid, isSettled: true }, messages: [], busy: false }
      case 'confirmAction': return params.label === '放弃编辑'
      default: throw Error(`Unexpected migration UI call: ${method}`)
    }
  })
  await win.loadURL('about:blank')
}

// Executed in the loaded file origin. A read must never create a missing database or store.
async function drafts({ name, records }) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open(name, 1)
    open.onupgradeneeded = () => {
      if (!records) return open.transaction.abort()
      open.result.createObjectStore('text')
      open.result.createObjectStore('files')
    }
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
    open.onblocked = () => reject(Error(`Blocked opening ${name}`))
  })
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['text', 'files'], records ? 'readwrite' : 'readonly')
      const text = tx.objectStore('text'), files = tx.objectStore('files')
      if (records) {
        for (const [key, value] of Object.entries(records)) {
          text.put(value.text, key)
          files.put(value.files, key)
        }
        tx.oncomplete = () => resolve()
      } else {
        const read = key => [text.get(key), files.get(key)]
        const sid = read('forge.chat.draft.sid'), keep = read('forge.chat.draft.keep')
        const value = ([body, attachments]) => ({ text: body.result, files: attachments.result })
        tx.oncomplete = () => resolve({ sid: value(sid), keep: value(keep) })
      }
      tx.onabort = () => reject(tx.error)
    })
  } finally { db.close() }
}

async function exercise(page, dataDir) {
  const image = { type: 'image', mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
  const legacy = {
    text: { body: '正在编辑\n第二行', savedText: '暂存的原草稿' },
    files: { current: [{ name: '当前.png', image }], saved: [{ name: '原件.txt', path: 'saved.txt' }] },
  }
  const keep = {
    text: { body: 'Forge 新内容', savedText: 'Forge 暂存' },
    files: { current: [{ name: '保留.txt', path: 'keep.txt' }], saved: [] },
  }
  const backup = JSON.stringify({ text: '备用草稿', files: [] })
  const compose = page.locator('.primary-view .oc-compose')
  const editor = compose.locator('textarea:not([readonly])')
  const attachment = compose.locator('.oc-attachments > span')
  const banner = compose.locator('.oc-edit-banner')
  const read = () => page.evaluate(drafts, { name: 'forge.chat.drafts' })
  async function ready() {
    assert.equal(await page.evaluate(() => typeof window.forge?.call), 'function')
    await page.locator('.forge-nav').waitFor()
    assert.equal(await page.evaluate(async () => (await window.forge.call('info')).dataDir), dataDir)
  }
  async function reload(deleted) {
    await page.reload()
    await ready()
    const expected = {
      'forge.migration.v1': '1', 'forge.queue': 'steer', 'forge:sid:memo': '旧备注',
      'forge.last': JSON.stringify('sid'), 'forge:keep:memo': '新备注', 'forge.chat.draft.backup': deleted ? null : backup,
    }
    const actual = await page.evaluate(keys => Object.fromEntries(keys.map(key => [key, localStorage.getItem(key)])), Object.keys(expected))
    assert.deepEqual(actual, expected)
    await editor.waitFor()
    assert.deepEqual(await read(), { sid: deleted ? { text: undefined, files: undefined } : legacy, keep })
    assert.equal(await editor.inputValue(), deleted ? '' : legacy.text.body)
    assert.equal(await banner.count(), deleted ? 0 : 1)
    assert.equal(await attachment.count(), deleted ? 0 : 1)
  }

  // Let the empty profile boot first. Seed once on that same origin, never in a reload init script.
  await page.goto(pathToFileURL(ui).href)
  await ready()
  await page.locator('.welcome').waitFor()
  await page.evaluate(backup => {
    localStorage.removeItem('forge.migration.v1')
    localStorage.removeItem('forge.queue')
    localStorage.setItem('orbit.queue', 'steer')
    localStorage.setItem('orbit:sid:memo', '旧备注')
    localStorage.setItem('orbit.chat.draft.backup', backup)
    localStorage.setItem('orbit.last', JSON.stringify('obsolete'))
    localStorage.setItem('forge.last', JSON.stringify('sid'))
    localStorage.setItem('orbit:keep:memo', '旧备注')
    localStorage.setItem('forge:keep:memo', '新备注')
  }, backup)
  await page.evaluate(drafts, { name: 'orbit.chat.drafts', records: {
    'orbit.chat.draft.sid': legacy, 'orbit.chat.draft.keep': legacy,
  } })
  await page.evaluate(drafts, { name: 'forge.chat.drafts', records: { 'forge.chat.draft.keep': keep } })
  await reload(false)
  assert.equal(await attachment.getAttribute('title'), legacy.files.current[0].name)
  await attachment.locator('img').evaluate(img => img.decode())

  // Restore the saved half through the actual composer, then clear both stores through its save path.
  await banner.getByRole('button', { name: '放弃编辑' }).click()
  await banner.waitFor({ state: 'detached' })
  assert.equal(await editor.inputValue(), legacy.text.savedText)
  assert.equal(await attachment.getAttribute('title'), legacy.files.saved[0].path)
  await editor.fill('')
  await attachment.locator('button[title="移除附件"]').click()
  await attachment.waitFor({ state: 'detached' })
  assert.deepEqual((await read()).sid, { text: undefined, files: undefined })
  await page.evaluate(() => localStorage.removeItem('forge.chat.draft.backup'))
  await reload(true)

  // Simulate stale originals surviving cleanup. Leave the completion marker intact this time.
  await page.evaluate(backup => localStorage.setItem('orbit.chat.draft.backup', backup), backup)
  await page.evaluate(drafts, { name: 'orbit.chat.drafts', records: { 'orbit.chat.draft.sid': legacy } })
  await reload(true)
}

async function test() {
  const launchDesktop = require('./smoke-launch.cjs')
  assert(fs.existsSync(ui), `Missing renderer: ${ui}`)
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-migration-ui-'))
  const env = { HOME: base, USERPROFILE: base, APPDATA: base, LOCALAPPDATA: base, TEMP: base, TMP: base,
    TMPDIR: base, XDG_CONFIG_HOME: base, XDG_CACHE_HOME: base, FORGE_DATA: path.join(base, 'data') }
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(SystemRoot|windir|ComSpec|Path|PATHEXT|SystemDrive|LANG|LC_ALL|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR)$/i.test(key)) env[key] = value
  }
  let app
  const errors = []
  try {
    app = await launchDesktop({ entry: __filename, env })
    const page = await app.firstWindow({ timeout: 10000 })
    page.setDefaultTimeout(10000)
    page.on('pageerror', error => errors.push(error))
    await exercise(page, env.FORGE_DATA)
    if (errors.length) throw new AggregateError(errors, 'Migration renderer errors')
  } finally {
    try { await app?.close() } finally {
      await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
    }
  }
}

if (process.versions.electron) hiddenHost().catch(error => { console.error(error); require('electron').app.exit(1) })
else test().then(() => console.log('Forge migration UI passed: preferences, notes, drafts, attachments, conflicts and repeated reloads'))
  .catch(error => { console.error(error); process.exitCode = 1 })
