// node backend/delete-session-smoke.cjs — hidden desktop with disposable OMP history.
'use strict'
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), assert = require('node:assert/strict')
const { once } = require('node:events'), { randomUUID } = require('node:crypto')
const launchDesktop = require('./smoke-launch.cjs'), { profile } = require('./fuse-smoke.cjs')

function fixture(dir, cwd, title) {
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
  return { id, title, file, contents }
}

async function exercise(app, page, closed, idle, failed, keep) {
  const nav = page.locator('.forge-nav'), dialog = page.getByRole('dialog'), home = page.locator('.welcome')
  const row = title => nav.locator('.on-session .on-open').filter({ has: page.getByText(title, { exact: true }) })
  const calls = () => app.evaluate(() => process.getBuiltinModule('fs/promises').unlink.calls)
  const cancel = dialog.getByRole('button', { name: '取消', exact: true })
  const confirm = dialog.getByRole('button', { name: '删除对话', exact: true })
  async function prompt(title) {
    await row(title).click({ button: 'right' })
    await page.getByRole('menuitem', { name: '删除对话', exact: true }).click()
    await dialog.getByText(title, { exact: true }).waitFor()
    await dialog.getByText(/无法恢复/).waitFor()
  }
  async function remove(title) {
    await prompt(title)
    assert(await confirm.evaluate(el=>el===document.activeElement))
    await page.keyboard.press('Enter')
    await page.waitForFunction(()=>!document.querySelector('#on-delete-title')||!!document.querySelector('dialog [role=alert]'))
    if(await dialog.isVisible())throw Error(`${title}: ${await dialog.innerText()}`)
    await row(title).waitFor({ state: 'detached' })
    await home.waitFor()
    await row(keep.title).waitFor()
  }
  const idleWorker = id => page.waitForFunction(async id => (await window.forge.call('workers'))
    .some(w => (!id || w.id === id) && w.busy === false), id, { polling: 100 })

  await prompt(closed.title)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(await calls(), [])
  assert.equal(fs.readFileSync(closed.file, 'utf8'), closed.contents)
  await remove(closed.title)
  assert(!fs.existsSync(closed.file))
  await page.reload()
  await row(idle.title).waitFor()
  assert.equal(await row(closed.title).count(), 0)

  await row(idle.title).click()
  await page.locator('.primary-view .oc-markdown').filter({ hasText: `Reply ${idle.title}` }).waitFor()
  assert.equal(await page.evaluate(async id => (await window.forge.call('workers')).some(w => w.id === id || w.sid === id), idle.id), false)
  await page.evaluate(async id=>{
    const row=(await window.forge.call('history')).find(s=>s.id===id)
    await window.forge.call('connect',{id,sid:id,cwd:row.cwd})
  },idle.id)
  await idleWorker(idle.id)
  idle.file=await page.evaluate(async id=>(await window.forge.call('history')).find(s=>s.id===id).file,idle.id)
  await remove(idle.title)
  assert(!fs.existsSync(idle.file))
  assert.equal(await page.evaluate(async () => (await window.forge.call('workers')).length), 0)

  const group = nav.locator('.on-group').filter({ hasText: 'project' })
  await group.hover()
  await group.getByTitle('新建 OMP 对话', { exact: true }).click()
  await row('新对话').waitFor()
  await page.locator('.primary-view .oc-compose textarea:not([readonly]):enabled').waitFor()
  await page.locator('.primary-view .oc-compose textarea').fill('未发送的临时草稿')
  await idleWorker(null)
  const freshId=await page.evaluate(()=>JSON.parse(localStorage.getItem('forge.last')))
  await remove('新对话')
  assert.equal(await page.evaluate(async () => (await window.forge.call('workers')).length), 0)
  assert.deepEqual(await calls(), [closed.file, idle.file])
  assert.equal(await page.evaluate(async id=>{
    const db=await new Promise(resolve=>{const r=indexedDB.open('forge.chat.drafts');r.onsuccess=()=>resolve(r.result)})
    const key='forge.chat.draft.'+id
    const text=await new Promise(resolve=>{const r=db.transaction('text').objectStore('text').get(key);r.onsuccess=()=>resolve(r.result)})
    db.close()
    return Boolean(text||localStorage.getItem(key)||JSON.parse(localStorage.getItem('forge.draftSessions')).some(s=>s.id===id))
  },freshId),false)

  // OMP can normalize the entire project bucket when the first worker opens it.
  const snapshot=await page.evaluate(()=>window.forge.call('history'))
  for(const s of [failed,keep])s.file=snapshot.find(row=>row.id===s.id).file
  await prompt(failed.title)
  await confirm.click()
  await dialog.getByRole('alert').waitFor()
  assert.match(await dialog.getByRole('alert').innerText(),/无法删除对话记录/)
  assert.deepEqual(await calls(), [closed.file, idle.file, failed.file])
  await cancel.click()
  await row(failed.title).waitFor()
  await page.reload()
  await home.waitFor()
  for (const session of [failed, keep]) {
    await row(session.title).waitFor()
    assert.equal(fs.readFileSync(session.file, 'utf8'), session.contents)
  }
  assert.equal(await nav.locator('.on-session').count(), 2)
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-'))
  const cwd = path.join(base, 'project'), dataDir = path.join(base, 'data')
  const dir = path.join(base, '.omp', 'agent', 'sessions', '-project')
  let app, page, isolated = false, requests = 0, pageError
  const routes = new Set()
  const server = http.createServer((req, res) => {
    // OMP refreshes its registry and probes local provider health at startup.
    if(req.method==='POST')requests++
    routes.add(req.method+' '+req.url.slice(0,64));res.writeHead(404);res.end()
  })
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    profile(base, cwd, dataDir, server.address().port)
    process.env.OMP_DAEMON_DIR=path.join(base,'daemon')
    fs.mkdirSync(dir, { recursive: true })
    const [closed, idle, failed, keep] = ['Closed', 'Idle', 'Denied', 'Keep'].map(name => fixture(dir, cwd, `Delete ${name}`))
    fs.writeFileSync(path.join(dataDir, 'desktop-options.json'), JSON.stringify({ acceleration: false, tray: false, bell: 'off' }))
    app = await launchDesktop({ env: { ...process.env, APPDATA: base, LOCALAPPDATA: base } })
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), path.join(dataDir, 'desktop'))
    const installed = await app.evaluate((_, { root, allowed, denied }) => {
      const fs = process.getBuiltinModule('fs/promises'), path = process.getBuiltinModule('path')
      const unlink = fs.unlink
      async function guarded(file) {
        const relative = path.relative(root, file)
        if (!path.isAbsolute(file) || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Unexpected deletion outside isolated profile')
        if (file.endsWith('.jsonl')) {
          guarded.calls.push(file)
          if (!allowed.some(id=>file.endsWith(id+'.jsonl'))) throw Error('Unexpected journal')
          if (file.endsWith(denied+'.jsonl')) throw Error('Simulated unlink failure')
        }
        return unlink(file)
      }
      guarded.calls = []
      fs.unlink = guarded
      return fs.unlink === guarded
    }, { root: base, allowed: [closed.id, idle.id, failed.id], denied: failed.id })
    assert.equal(installed, true, 'Refusing to delete without isolated unlink guard')
    page = await app.firstWindow()
    page.setDefaultTimeout(15000)
    page.on('pageerror', error => { pageError ??= error })
    assert.equal(await page.evaluate(async () => (await window.forge.call('info')).dataDir), dataDir)
    isolated = true
    await exercise(app, page, closed, idle, failed, keep)
    console.log('Loopback requests',Array.from(routes).slice(0,12).join(', '))
    assert.equal(requests, 0, 'Deletion must not send model prompts')
    if (pageError) throw pageError
  } catch(error) {
    console.error('Delete test failed',String(error.stack||error).slice(0,680),String(pageError||'').slice(0,250))
    throw error
  } finally {
    if (isolated && !page.isClosed()) await page.evaluate(() => window.forge.call('shutdown')).catch(() => {})
    if (app) await app.close().catch(() => {})
    process.chdir(original); server.close(); server.closeAllConnections()
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 140 })
  }
}

test().then(() => { console.log('Delete session smoke passed'); process.exit(0) }, error => {
  console.error(String(error.stack || error).slice(0, 1800)); process.exit(1)
})
