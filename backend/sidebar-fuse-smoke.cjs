// node backend/sidebar-fuse-smoke.cjs — isolated Fuse grouping, pinned folding and connector lines.
'use strict'
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), assert = require('node:assert/strict')
const { once } = require('node:events'), { randomUUID } = require('node:crypto')
const launchDesktop = require('./smoke-launch.cjs'), { profile } = require('./fuse-smoke.cjs')

const hour = 3600000, now = Date.now()
const ago = hours => new Date(now - hours * hour)
const rootTitle = 'Root', oneTitle = 'Fuse · One', twoTitle = 'Fuse · Two', otherTitle = 'Other'

function histories(base, cwd) {
  const dir = path.join(base, '.omp', 'agent', 'sessions', '-project')
  fs.mkdirSync(dir, { recursive: true })
  function add(title, updated, prompt) {
    const id = randomUUID(), timestamp = ago(400 + updated).toISOString()
    const rows = [
      { type: 'session', version: 3, id, cwd, timestamp, title },
      { type: 'message', id: '00000001', parentId: null, timestamp: ago(prompt).toISOString(),
        message: { role: 'user', attribution: 'user', content: title, timestamp: +ago(prompt) } },
      { type: 'message', id: '00000002', parentId: '00000001', timestamp: ago(updated).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'Reply' }], stopReason: 'stop', timestamp: +ago(updated) } },
    ]
    const file = path.join(dir, `${timestamp.replace(/[.:]/g, '-')}_${id}.jsonl`)
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    fs.utimesSync(file, ago(updated), ago(updated))
    return id
  }
  // The root is older than both captains so parent-first ordering cannot come from timestamps.
  const rootSid = add(rootTitle, 6, 8)
  const oneSid = add(oneTitle, 2, 4)
  const twoSid = add(twoTitle, 1, 3)
  add(otherTitle, 3, 5)
  return { rootSid, oneSid, twoSid }
}

async function readRows(page) {
  return page.evaluate(() => {
    const nav = document.querySelector('.forge-nav')
    return [...nav.querySelectorAll('.on-session')].map(session => {
      const span = session.querySelector('.on-open > span')
      const row = session.closest('.on-row') || session
      const sessionRect = session.getBoundingClientRect(), spanRect = span?.getBoundingClientRect()
      return {
        title: span?.textContent.trim(),
        fuse: session.getAttribute('data-fuse'),
        visible: sessionRect.width > 0 && sessionRect.height > 0 && !!spanRect && spanRect.width > 0 && spanRect.height > 0,
        titleLeft: spanRect?.left,
        lines: [...row.querySelectorAll('.on-fuse-line')].map(line => {
          const rect = line.getBoundingClientRect(), style = getComputedStyle(line)
          const border = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth)
          return { left: rect.left, right: rect.right, width: rect.width, height: rect.height, visible: rect.height > 0 && (rect.width > 0 || border > 0) }
        }),
      }
    })
  })
}

function checkLayout(rows, expectedLeft) {
  assert.equal(rows.length, 4)
  const byTitle = new Map(rows.map(row => [row.title, row]))
  for (const title of [rootTitle, oneTitle, twoTitle, otherTitle]) assert(byTitle.has(title), `missing session ${title}`)
  const unrelated = byTitle.get(otherTitle)
  assert.equal(unrelated.fuse, null)
  assert.equal(unrelated.lines.length, 0)
  const fused = rows.filter(row => row.fuse)
  assert.deepEqual(fused.map(row => row.fuse), ['first', 'middle', 'last'])
  assert.deepEqual(fused.map(row => row.title), [rootTitle, oneTitle, twoTitle])
  assert.equal(rows.indexOf(fused[2]), rows.indexOf(fused[0]) + 2, 'fused sessions must be adjacent')
  const left = fused[0].titleLeft
  for (const row of fused) {
    assert(row.visible, `${row.title} should be visible`)
    assert(Math.abs(row.titleLeft - left) <= 0.5, `${row.title} title left edge must align with the group`)
    assert.equal(row.lines.length, 1, `${row.title} needs one corresponding .on-fuse-line`)
    const line = row.lines[0]
    assert(line.visible, `${row.title} fuse line should be visible`)
    assert(line.left < row.titleLeft && line.right <= row.titleLeft + 0.5, `${row.title} fuse line should sit left of the title`)
    assert(row.titleLeft - line.right <= 7, `${row.title} has extra space after the connector`)
  }
  assert(Math.abs(left - expectedLeft) <= 0.5, 'root title moved when expanding or unpinning')
  return left
}

async function exercise(page) {
  const nav = page.locator('.forge-nav')
  const titles = [rootTitle, oneTitle, twoTitle, otherTitle]
  const toggle = nav.locator('.on-fuse-toggle')
  await toggle.waitFor()
  assert.equal(await toggle.getAttribute('aria-expanded'),'false')
  assert.equal(await toggle.getAttribute('data-running'),null)
  assert.deepEqual((await readRows(page)).map(row => row.title), [rootTitle, otherTitle])
  assert.equal(await nav.locator('.on-fuse-line').count(), 0)
  const collapsedLeft = (await readRows(page)).find(row => row.title === rootTitle).titleLeft
  await toggle.click()
  assert.equal(await toggle.getAttribute('aria-expanded'),'true')
  await page.waitForFunction(expected => {
    const spans = [...document.querySelectorAll('.forge-nav .on-session .on-open > span')]
    const names = spans.map(span => span.textContent.trim())
    return names.length === expected.length && expected.every(name => names.includes(name)) &&
      document.querySelectorAll('.forge-nav .on-session[data-fuse]').length === 3
  }, titles)
  const expandedRows = await readRows(page)
  assert.deepEqual(await nav.locator('.on-session[data-fuse="middle"] time, .on-session[data-fuse="last"] time').allTextContents(), ['已完成','已完成'])
  const initialLeft = checkLayout(expandedRows, collapsedLeft)
  const captain = expandedRows.find(row => row.title === oneTitle)
  console.log(`Root x: ${collapsedLeft} -> ${initialLeft}, captain connector gap: ${captain.titleLeft - captain.lines[0].right}px`)

  assert.deepEqual(await nav.locator('.on-group .on-name').allTextContents(), ['已置顶'])
  await nav.locator('.on-group .on-toggle').click()
  await page.waitForFunction(titles => {
    const spans = [...document.querySelectorAll('.forge-nav .on-session .on-open > span')]
    return spans.length === 1 && spans[0].textContent.trim() === titles.one &&
      !document.querySelector('.forge-nav .on-session[data-fuse]')
  }, { one: otherTitle })
  assert.deepEqual((await readRows(page)).map(row => row.title), [otherTitle])
  await nav.locator('.on-group .on-toggle').click()
  await page.waitForFunction(expected => {
    const names = [...document.querySelectorAll('.forge-nav .on-session .on-open > span')].map(span => span.textContent.trim())
    return names.length === expected.length && expected.every(name => names.includes(name)) &&
      document.querySelectorAll('.forge-nav .on-session[data-fuse]').length === 3
  }, titles)

  await nav.locator('.on-session').filter({ has: page.getByText(rootTitle, { exact: true }) }).locator('.on-open').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '置顶范围', exact: true }).click()
  const pinMenu = page.getByRole('menu', { name: '置顶范围', exact: true })
  await pinMenu.getByRole('menuitem', { name: '取消全局置顶', exact: true }).click()
  await page.waitForFunction(expected => {
    const names = [...document.querySelectorAll('.forge-nav .on-session .on-open > span')].map(span => span.textContent.trim())
    return !document.querySelector('.forge-nav .on-group') && names.length === expected.length &&
      expected.every(name => names.includes(name)) && document.querySelectorAll('.forge-nav .on-session[data-fuse]').length === 3
  }, titles)
  checkLayout(await readRows(page), initialLeft)
  assert.deepEqual((await readRows(page)).map(row => row.title), [otherTitle, rootTitle, oneTitle, twoTitle])
  await toggle.click()
  assert.deepEqual((await readRows(page)).map(row => row.title), [otherTitle, rootTitle])
  assert.equal((await readRows(page)).find(row => row.title === rootTitle).titleLeft, initialLeft)
  await toggle.focus()
  await page.keyboard.press('Enter')
  checkLayout(await readRows(page), initialLeft)
  await page.reload()
  await toggle.waitFor()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  assert.deepEqual((await readRows(page)).map(row => row.title), [otherTitle, rootTitle])
  await toggle.click()
  async function change(title,action) {
    await nav.locator('.on-session').filter({has:page.getByText(title,{exact:true})}).locator('.on-open').click({button:'right'})
    await page.getByRole('menuitem',{name:action,exact:true}).click()
    await nav.getByText(title,{exact:true}).waitFor({state:'hidden'})
  }
  await change(oneTitle,'归档')
  assert.deepEqual((await readRows(page)).map(row=>row.title),[otherTitle,rootTitle,twoTitle])
  await change(twoTitle,'归档')
  await toggle.waitFor({state:'detached'})
  const archive=nav.locator('.on-footer button[aria-pressed]')
  await page.reload()
  await archive.filter({hasText:'2'}).waitFor()
  assert.deepEqual((await readRows(page)).map(row=>row.title),[otherTitle,rootTitle])
  await archive.click()
  await nav.getByText(oneTitle,{exact:true}).waitFor()
  assert.deepEqual((await readRows(page)).map(row=>row.title).sort(),[oneTitle,twoTitle])
  await change(oneTitle,'取消归档')
  await archive.click()
  await toggle.waitFor()
  if(await toggle.getAttribute('aria-expanded')==='false')await toggle.click()
  await nav.getByText(oneTitle,{exact:true}).waitFor()
  assert.deepEqual((await readRows(page)).map(row=>row.title),[otherTitle,rootTitle,oneTitle])
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sidebar-fuse-'))
  const cwd = path.join(base, 'project'), dataDir = path.join(base, 'data')
  const errors = []
  let app, page, isolated = false, requests = 0
  const server = http.createServer((_req, res) => { requests++; res.writeHead(403); res.end() })
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    // This fixture supplies its own JSONL history, independent of the caller's SQLite profile.
    for (const key of Object.keys(process.env)) if (key.startsWith('FORGE_')) delete process.env[key]
    profile(base, cwd, dataDir, server.address().port)
    const { rootSid, oneSid, twoSid } = histories(base, cwd)
    fs.writeFileSync(path.join(dataDir, 'fuse-tasks.json'), JSON.stringify({ groups: [
      { sid: oneSid, id: oneSid, rootSid, name: 'One', workers: [], status: 'completed', cost: 0, cwd },
      { sid: twoSid, id: twoSid, rootSid, name: 'Two', workers: [], status: 'completed', cost: 0, cwd },
    ] }))
    fs.writeFileSync(path.join(dataDir, 'desktop-options.json'), JSON.stringify({ acceleration: false, tray: false, bell: 'off' }))
    const userData = path.join(dataDir, 'desktop')
    app = await launchDesktop({ env: { ...process.env, APPDATA: base, LOCALAPPDATA: base } })
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), userData)
    page = await app.firstWindow()
    page.setDefaultTimeout(12000)
    page.on('pageerror', error => errors.push(error.message))
    assert.equal(await page.evaluate(async () => (await window.forge.call('info')).dataDir), dataDir)
    isolated = true
    const layout = { groupBy: 'none', sortBy: 'last_updated', meta: { [`session:${rootSid}`]: { pinned: true } } }
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), ['forge.sidebar.v1', JSON.stringify(layout)])
    await page.reload()
    await exercise(page)
    assert.equal(requests, 0, 'sidebar actions must not send model requests')
    assert.deepEqual(errors, [])
  } finally {
    if (isolated && !page.isClosed()) await page.evaluate(() => window.forge.call('shutdown')).catch(() => {})
    if (app) await app.close().catch(() => {})
    process.chdir(original); server.close(); server.closeAllConnections()
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 140 })
  }
}
test().then(() => { console.log('Sidebar Fuse smoke passed'); process.exit(0) }, error => { console.error(error); process.exit(1) })
