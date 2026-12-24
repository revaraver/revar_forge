// node backend/remove-project-smoke.cjs — hidden desktop, offline OMP history, no session opens.
'use strict'
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), assert = require('node:assert/strict')
const { once } = require('node:events'), { randomUUID } = require('node:crypto')
const launchDesktop = require('./smoke-launch.cjs'), { profile } = require('./fuse-smoke.cjs')

function history(base, cwd, title) {
  const dir = path.join(base, '.omp', 'agent', 'sessions', `-${path.basename(cwd)}`)
  fs.mkdirSync(dir, { recursive: true })
  const id = randomUUID(), time = Date.now() - 10000, timestamp = new Date(time).toISOString()
  const file = path.join(dir, `${timestamp.replace(/[.:]/g, '-')}_${id}.jsonl`)
  const rows = [
    { type: 'session', version: 3, id, timestamp, cwd, title },
    { type: 'message', id: '00000001', parentId: null, timestamp,
      message: { role: 'user', attribution: 'user', content: `Question ${title}`, timestamp: time } },
    { type: 'message', id: '00000002', parentId: '00000001', timestamp: new Date(time + 1000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: `Reply ${title}` }], timestamp: time + 1000,
        provider: 'demo-local', model: 'demo-root', api: 'openai-completions', stopReason: 'stop' } },
  ]
  const contents = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
  fs.writeFileSync(file, contents)
  return { title, file, contents }
}

async function exercise(app, page, empty, project, session, control, files) {
  const nav = page.locator('.forge-nav'), dialog = page.getByRole('dialog')
  const group = cwd => nav.locator('.on-group').filter({ has: page.getByTitle(cwd, { exact: true }) })
  const row = item => nav.locator('.on-session .on-open').filter({ has: page.getByText(item.title, { exact: true }) })
  const target = group(project), conversation = row(session), anchor = row(control)
  async function add(cwd) {
    await nav.getByTitle('添加项目文件夹', { exact: true }).click()
    try{await group(cwd).waitFor({timeout:3000})}catch(error){
      console.error('Picker count',await app.evaluate(({dialog})=>dialog.showOpenDialog.calls),await nav.locator('.on-name').allTextContents(),(await page.evaluate(()=>localStorage.getItem('forge.sidebar.v1')))?.slice(0,680))
      throw error
    }
  }
  async function remove(cwd) {
    await group(cwd).click({ button: 'right' })
    await page.getByRole('menuitem', { name: '从列表移除项目', exact: true }).click()
  }
  async function preserved() {
    for (const cwd of [empty, project]) assert(fs.statSync(cwd).isDirectory())
    for (const { file, contents } of files) assert.equal(fs.readFileSync(file, 'utf8'), contents, file)
    assert.deepEqual(await app.evaluate(({ shell }) => shell.trashItem.calls), [])
    assert.equal(await page.evaluate(async () => (await window.forge.call('workers')).length), 0)
  }
  async function hidden() {
    // Wait for unrelated history to render before checking absence after reload or search.
    await anchor.waitFor()
    assert.equal(await group(empty).count(), 0)
    assert.equal(await target.count(), 0)
    assert.equal(await conversation.count(), 0)
    await preserved()
  }

  await anchor.waitFor()
  await conversation.waitFor()
  assert.equal(await group(empty).count(), 0)
  await add(empty)
  await remove(empty)
  await group(empty).waitFor({ state: 'detached' })
  assert.equal(await dialog.count(), 0)
  await preserved()
  await page.reload()
  await conversation.waitFor()
  await anchor.waitFor()
  assert.equal(await group(empty).count(), 0)

  await remove(project)
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await target.waitFor()
  await conversation.waitFor()
  await preserved()
  await remove(project)
  assert(await dialog.getByRole('button', { name: '移除项目', exact: true }).evaluate(el=>el===document.activeElement))
  await page.keyboard.press('Enter')
  await dialog.waitFor({ state: 'hidden' })
  await target.waitFor({ state: 'detached' })
  await hidden()
  await page.reload()
  await hidden()

  await page.keyboard.press('Control+k')
  await nav.getByLabel('搜索对话', { exact: true }).fill(session.title)
  await conversation.waitFor()
  await anchor.waitFor({ state: 'detached' })
  await nav.getByTitle('清空搜索', { exact: true }).click()
  await hidden()
  await add(project)
  await conversation.waitFor()
  assert.equal(await target.locator('.on-count').innerText(), '1')
  await preserved()
  assert.equal(await app.evaluate(({ dialog }) => dialog.showOpenDialog.calls), 2)
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-remove-project-'))
  const cwd = path.join(base, 'control'), dataDir = path.join(base, 'data')
  const empty = path.join(base, 'no-history'), project = path.join(base, 'with-history')
  let app, page, isolated = false, requests = 0, pageError
  const server = http.createServer((req, res) => { if(req.method==='POST')requests++; res.writeHead(404); res.end() })
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    profile(base, cwd, dataDir, server.address().port)
    process.env.OMP_DAEMON_DIR = path.join(base, 'daemon')
    const files = [empty, project].map(folder => {
      fs.mkdirSync(folder)
      const file = path.join(folder, 'keep.txt'), contents = randomUUID()
      fs.writeFileSync(file, contents)
      return { file, contents }
    })
    const session = history(base, project, 'Orchid transcript'), control = history(base, cwd, 'Control conversation')
    files.push(session, control)
    fs.writeFileSync(path.join(dataDir, 'desktop-options.json'), JSON.stringify({ acceleration: false, tray: false, bell: 'off' }))
    app = await launchDesktop({ env: { ...process.env, APPDATA: base, LOCALAPPDATA: base } })
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), path.join(dataDir, 'desktop'))
    const installed = await app.evaluate(({ dialog, shell }, folders) => {
      async function pick() {
        const folder = folders[pick.calls++]
        if (!folder) throw Error('Unexpected folder picker request')
        return { canceled: false, filePaths: [folder] }
      }
      async function trash(file) {
        trash.calls.push(file)
        throw Error('Project removal must never use the trash')
      }
      pick.calls = 0
      trash.calls = []
      Object.defineProperty(dialog, 'showOpenDialog', { value: pick, writable: false, configurable: false })
      Object.defineProperty(shell, 'trashItem', { value: trash, writable: false, configurable: false })
      return dialog.showOpenDialog === pick && shell.trashItem === trash
    }, [empty, project])
    assert.equal(installed, true, 'Folder picker and trash must be isolated')
    page = await app.firstWindow()
    page.setDefaultTimeout(15000)
    page.on('pageerror', error => { pageError ??= error })
    assert.equal(await page.evaluate(async () => (await window.forge.call('info')).dataDir), dataDir)
    isolated = true
    await exercise(app, page, empty, project, session, control, files)
    assert.equal(requests, 0, 'Project removal must not send model requests')
    if (pageError) throw pageError
  } finally {
    if (isolated && !page.isClosed()) await page.evaluate(() => window.forge.call('shutdown')).catch(() => {})
    if (app) await app.close().catch(() => {})
    process.chdir(original); server.close(); server.closeAllConnections()
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 140 })
  }
}

test().then(() => { console.log('Remove project smoke passed'); process.exit(0) }, error => {
  console.error(String(error.stack || error).slice(0, 1800)); process.exit(1)
})
