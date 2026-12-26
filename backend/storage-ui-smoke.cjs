'use strict'
// node backend/storage-ui-smoke.cjs — hidden standalone desktop and disposable SQLite history.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { randomUUID } = require('node:crypto')

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return () => assert.equal(fs.readFileSync(file, 'utf8'), content, file)
}

function journal(base, cwd, title, text, at, log = '') {
  const id = randomUUID(), timestamp = new Date(at).toISOString()
  const file = path.join(base, 'home/.omp/agent/sessions/-project', `${timestamp.replace(/[.:]/g, '-')}_${id}.jsonl`)
  const rows = [
    { type: 'session', version: 3, id, cwd, title, timestamp },
    { type: 'message', id: '00000001', parentId: null, timestamp,
      message: { role: 'user', attribution: 'user', content: [{ type: 'text', text }], timestamp: at } },
  ]
  const original = writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  const checkLog = log && writeFile(path.join(file.slice(0, -6), 'local/tool.log'), log)
  return { id, title, text, log, original, checkLog }
}

async function checkRanking(database, chats, largest) {
  const rows = database.locator('.st-chat')
  assert.equal(await rows.count(), chats.length)
  for (const [i, chat] of chats.entries()) {
    const row = rows.nth(i), toggle = row.getByRole('button'), detail = row.locator('.st-detail')
    await row.scrollIntoViewIfNeeded()
    assert.equal(await toggle.locator('strong').textContent(), chat.title)
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
    await toggle.click()
    await detail.getByText(chat.id, { exact: true }).waitFor()
    assert.match(await toggle.textContent(), /原始 .* · 压缩块 /)
    assert.match(await detail.textContent(), /独占压缩块 .* · 与其他对话共享 0 B/)
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
    const sizes = await detail.locator('dt').evaluateAll(terms => Object.fromEntries(
      terms.map(term => [term.textContent, term.nextElementSibling.textContent])))
    const main = largest[i].mainBytes
    assert.deepEqual(sizes, {
      主会话: main < 1024 ? `${main} B` : `${+(main / 1024).toFixed(2)} KiB`,
      子代理: '0 B', 工具日志: `${Buffer.byteLength(chat.log)} B`, 附件: '0 B', 其他: '0 B',
    })
    await toggle.click()
    await detail.waitFor({ state: 'hidden' })
  }
}

async function checkBackup(app, backups, dir) {
  const label = path.basename(dir)
  await backups.getByText(label, { exact: true }).waitFor()
  await app.evaluate(({ app, shell }) => {
    const previous = shell.openPath
    app.storageLocation = new Promise(resolve => {
      shell.openPath = async dir => {
        shell.openPath = previous
        resolve(dir)
        return ''
      }
    })
  })
  await backups.getByRole('button', { name: `打开位置：${label}`, exact: true }).click()
  const opened = await app.evaluate(async ({ app }) => {
    const result = await Promise.race([app.storageLocation, new Promise(resolve => setTimeout(() => resolve(null), 4000))])
    delete app.storageLocation
    return result
  })
  assert.equal(opened, dir, 'The backup button should open only the selected backup directory')
}

async function checkLayout(settings) {
  const layout = await settings.evaluate(async panel => {
    await document.fonts.ready
    const scroll = panel.querySelector('.pf-scroll'), rect = panel.getBoundingClientRect()
    const left = scroll.getBoundingClientRect().left + scroll.clientLeft
    const controls = [...scroll.querySelectorAll('button,input[type=checkbox]')].filter(node => node.getClientRects().length)
    const bounds = controls.map(node => node.getBoundingClientRect())
    return {
      viewport: [innerWidth, innerHeight],
      inside: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
      overflow: scroll.scrollWidth - scroll.clientWidth,
      clipped: controls.filter((node, i) => bounds[i].left < left - 1 || bounds[i].right > left + scroll.clientWidth + 1 ||
        node.scrollWidth > node.clientWidth + 1).map(node => node.outerHTML.slice(0, 160)),
      overlap: bounds.some((a, i) => bounds.slice(i + 1).some(b => Math.min(a.right, b.right) > Math.max(a.left, b.left) + 1 &&
        Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 1)),
    }
  })
  const context = JSON.stringify(layout)
  assert(layout.inside && layout.overflow <= 1 && !layout.overlap, context)
  assert.deepEqual(layout.clipped, [], context)
  return layout.viewport
}

// Hold the real confirmAction call in the isolated Electron main process until its scope is checked.
async function confirmCleanup(app, button, label, response, checkFile) {
  await app.evaluate(({ app, dialog }) => {
    const previous = dialog.showMessageBox
    app.storagePrompt = new Promise(shown => {
      dialog.showMessageBox = (owner, options) => {
        dialog.showMessageBox = previous
        return new Promise(resolve => {
          app.answerStoragePrompt = resolve
          shown(options)
        })
      }
    })
  })
  await button.click()
  const options = await app.evaluate(({ app }) => Promise.race([
    app.storagePrompt, new Promise(resolve => setTimeout(() => resolve(null), 4000)),
  ]))
  assert(options, 'Expected a native confirmation before removing cache files')
  let answer = options.cancelId
  try {
    assert.equal(options.cancelId, 0)
    assert.equal(options.buttons[0], '取消')
    assert.match(options.buttons[1], /清理|删除/)
    assert(options.detail.includes(label), options.detail)
    checkFile()
    answer = response
  } finally {
    await app.evaluate(({ app }, response) => {
      app.answerStoragePrompt({ response })
      delete app.answerStoragePrompt
      delete app.storagePrompt
    }, answer)
  }
}

async function test() {
  const { privateProfile, openDaemon } = require('./empty-chat-smoke.cjs')
  const launch = require('./smoke-launch.cjs')
  // privateProfile changes cwd and removes inherited FORGE_* variables.
  const shot = process.env.FORGE_STORAGE_SHOT && path.resolve(process.env.FORGE_STORAGE_SHOT)
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-storage-ui-'))
  const cwd = path.join(base, 'project'), dataDir = path.join(base, 'data')
  let daemon, app
  try {
    Object.assign(process.env, { HOME: base, USERPROFILE: base, APPDATA: base, LOCALAPPDATA: base })
    privateProfile(base, cwd, dataDir, 1)
    fs.writeFileSync(path.join(dataDir, 'desktop-options.json'), JSON.stringify({ acceleration: false, tray: false, bell: 'off', motion: 'reduce' }))
    const chats = [
      journal(base, cwd, '分镜项目素材整理', '镜头内容与场景记录。'.repeat(320), Date.now() - 20000, 'tool log\n'.repeat(24)),
      journal(base, cwd, '简短的会议记录', '明天继续讨论。', Date.now() - 10000),
    ]
    const cacheDir = path.join(base, 'home/AppData/Local/NVIDIA/GLCache'), file = path.join(cacheDir, 'example.bin')
    const content = 'synthetic-cache-'.repeat(1024), checkFile = writeFile(file, content)
    const old = new Date(Date.now() - 10 * 86400000)
    fs.utimesSync(file, old, old)
    const ordinary = writeFile(path.join(base, 'home/Documents/GLCache/example.bin'), '独立文档，不属于显卡缓存。')
    daemon = await openDaemon(dataDir, () => {})
    app = await launch({ entry: __filename })
    const page = await app.firstWindow(), errors = []
    page.setDefaultTimeout(12000)
    page.on('pageerror', error => errors.push(error.message))
    const call = (method, params) => page.evaluate(([name, args]) => window.forge.call(name, args), [method, params])
    const info = await call('info')
    assert.equal(info.dataDir, dataDir)
    assert.equal(info.standalone, true)
    await page.locator('.on-row').getByText(chats[0].title, { exact: true }).first().waitFor()
    const scan = await call('storageScan')
    assert.equal(path.relative(base, scan.root), '')
    assert.equal(scan.status.primary, true, scan.status.error)
    assert.equal(scan.db?.chats, chats.length, scan.dbError)
    assert.deepEqual(scan.db.largest.map(row => row.id), chats.map(chat => chat.id))
    assert(scan.db.largest[0].rawBytes > scan.db.largest[1].rawBytes)
    const cache = scan.caches.find(item => !path.relative(cacheDir, item.path))
    assert(cache && !cache.blocked, JSON.stringify(scan.caches))
    assert.equal(cache.bytes, Buffer.byteLength(content))

    await page.locator('.on-footer [title="设置"]').click()
    const settings = page.getByRole('dialog', { name: '工作台设置' }), panel = settings.locator('.pf-scroll')
    const button = name => settings.getByRole('button', { name, exact: true })
    const clean = button('清理所选缓存'), checkbox = panel.getByRole('checkbox', { name: cache.label, exact: true })
    await button('存储管理').click()
    await settings.getByRole('heading', { name: '存储管理', exact: true }).waitFor()
    await checkbox.waitFor()
    assert.equal(await panel.getByRole('checkbox', { checked: true }).count(), 0)
    assert(await clean.isDisabled())
    const database = panel.getByRole('region', { name: '数据库', exact: true })
    await checkRanking(database, chats, scan.db.largest)
    await button('检查数据库').click()
    await database.getByRole('status').filter({ hasText: '数据库检查通过' }).waitFor()

    // Both the automatic and manual rescans must pick up files absent from the previous snapshot.
    const firstDir = path.join(base, 'backups/手动备份-20261222')
    const firstBackup = writeFile(path.join(firstDir, 'notes.txt'), '优化前的备份')
    const optimization = panel.getByRole('region', { name: '对话数据库', exact: true })
    await button('优化对话数据库').click()
    const result = optimization.getByRole('status').filter({ hasText: '优化完成' })
    await result.waitFor()
    assert.match(await result.textContent(), /主库和 WAL 合计 [\d.]+ \w+ → [\d.]+ \w+，(?:(?:释放|增加) [\d.]+ \w+|占用不变)/)
    const backups = panel.getByRole('region', { name: '历史备份', exact: true })
    await backups.getByText(path.basename(firstDir), { exact: true }).waitFor()
    await checkRanking(database, chats, scan.db.largest)
    const backupDir = path.join(base, 'backups/手动备份-20261223')
    const backup = writeFile(path.join(backupDir, 'notes.txt'), '应保留的手动备份')
    await button('重新扫描').click()
    await result.waitFor({ state: 'hidden' })
    await checkBackup(app, backups, backupDir)
    assert.equal(await checkbox.isChecked(), false)
    const viewport = await checkLayout(settings)
    if (shot) {
      await panel.evaluate(node => node.scrollTop = 0)
      await settings.screenshot({ path: shot })
    }
    await page.setViewportSize({ width: 900, height: 580 })
    assert.deepEqual(await checkLayout(settings), [900, 580])
    await checkbox.check()
    await confirmCleanup(app, clean, cache.label, 0, checkFile)
    checkFile()
    await checkbox.check()
    await confirmCleanup(app, clean, cache.label, 1, checkFile)
    await panel.getByRole('status').filter({ hasText: '已清理 1 个文件' }).waitFor()
    assert.equal(fs.existsSync(file), false)
    await checkbox.waitFor({ state: 'hidden' })
    assert(await clean.isDisabled())
    await backups.getByText(path.basename(backupDir), { exact: true }).waitFor()
    const after = await call('storageScan')
    assert.equal(after.caches.find(item => item.id === cache.id)?.bytes ?? 0, 0)
    assert(after.backups.some(item => !path.relative(backupDir, item.path)))
    assert.equal(after.db?.chats, chats.length, after.dbError)
    const history = await call('history')
    for (const chat of chats) {
      const row = history.find(item => item.id === chat.id)
      assert.equal(row?.title, chat.title)
      const messages = await call('transcript', { file: row.file })
      assert(JSON.stringify(messages[0].content).includes(chat.text))
      chat.original()
      if (chat.log) chat.checkLog()
    }
    ordinary()
    firstBackup()
    backup()
    assert.deepEqual(await daemon.call('workers'), [])
    assert.deepEqual(errors, [])
    console.log(`Storage settings at ${viewport.join('×')} and 900×580: SQLite ranking, details, check, optimization and rescan, backup location, cancelled and confirmed cleanup, protected files and chats OK.`)
  } finally {
    try { await app?.close() } finally {
      try { await daemon?.close() } finally {
        process.chdir(original)
        await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 })
      }
    }
  }
}

if (process.versions.electron) require('./smoke-host.cjs').start({ standalone: true })
else test().catch(error => { console.error(error.stack); process.exitCode = 1 })
