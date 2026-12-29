'use strict'
// node backend/reading-marks-ui-smoke.cjs after building dist-v2. Use the static,
// offscreen send-latency host, without desktop, preload, daemon or model access.
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

function install({ base, cwd, sessions }) {
  // The partition starts empty. A reload must restore the user's actual selection,
  // reading marks and timeline anchors from the previous renderer.
  if (!localStorage.getItem('forge.last')) localStorage.setItem('forge.last', JSON.stringify(sessions[0].id))
  const listeners = new Set()
  const emit = event => { for (const fn of listeners) fn(event) }
  const state = id => ({ sessionId: id, isStreaming: false, isSettled: true })
  function snapshot(id) {
    const { title, lastPrompt } = sessions.find(row => row.id === id)
    const lines = Array.from({ length: id === sessions[2].id ? 0 : 64 }, (_, i) => `第 ${i + 1} 项检查结果已记录。`)
    const text = [title + '正文开头', ...lines, title + '正文结束'].join('\n\n')
    return { sid: id, state: state(id), busy: false, messages: [
      { role: 'user', timestamp: lastPrompt - 2000, content: '先检查概况' },
      { role: 'assistant', timestamp: lastPrompt - 1000, content: '概况已核对。', stopReason: 'stop' },
      { role: 'user', timestamp: lastPrompt, content: '请列出逐项结果' },
      { role: 'assistant', timestamp: lastPrompt + 1000, content: [{ type: 'text', text }], stopReason: 'stop' },
    ] }
  }
  async function call(method, p) {
    switch (method) {
      case 'info': return { home: base, dataDir: base, defaultWork: cwd }
      case 'desktopOptions': return { motion: 'reduce', bell: 'off' }
      case 'windowTheme': return
      case 'brokerStatus': return { legacy: false }
      case 'scopeGet': return { config: {}, templates: [], global: {} }
      case 'projectTree': return { nodes: [], members: {} }
      case 'history': return sessions
      case 'workers': case 'nativeModes': case 'agyList': case 'plugins': case 'restoreCatalog':
      case 'jobs': case 'sidecars': case 'fuseLinks': case 'probeReferences': return []
      case 'compactions': return { rows: [], native: [] }
      case 'fuseState': return { groups: [] }
      case 'modelCatalog': return { models: [] }
      case 'offlineHistory': case 'connect': return snapshot(p.sid)
      case 'rpc':
        if (p.cmd.type === 'get_state') return state(p.id)
        if (p.cmd.type === 'get_subagents') return { subagents: [] }
        if (p.cmd.type === 'get_available_commands') return { commands: [] }
        if (p.cmd.type === 'get_model_picker') return { rows: [] }
        break
    }
    const error = `Unexpected reading fixture call: ${method} ${p?.cmd?.type || ''}`
    console.error(error)
    throw Error(error)
  }
  window.forge = { call, emit, on(fn) { listeners.add(fn); return () => listeners.delete(fn) } }
  window.completeReply = (id, index = -1) => {
    const rpc = frame => emit({ type: 'rpc', id, sid: id, frame })
    const message = snapshot(id).messages.at(index)
    rpc({ type: 'agent_start' })
    rpc({ type: 'message_end', messageId: 'answer', message })
    rpc({ type: 'agent_end', isTerminal: true, messages: [message] })
    rpc({ type: 'session_settled' })
  }
}

async function checkDot(dot, kind) {
  const label = { unread: '有未读回复', partial: '未读完', later: '待读' }[kind]
  await dot.waitFor()
  assert.equal(await dot.getAttribute('aria-label'), label)
  const style = await dot.evaluate(el => {
    const css = getComputedStyle(el)
    const ctx = document.createElement('canvas').getContext('2d')
    function rgba(color) {
      ctx.clearRect(0, 0, 1, 1)
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
      return [...ctx.getImageData(0, 0, 1, 1).data]
    }
    return { fill: rgba(css.backgroundColor), rim: rgba(css.borderTopColor), width: parseFloat(css.borderTopWidth),
      round: parseFloat(css.borderTopLeftRadius) > 0, visible: el.checkVisibility({ opacityProperty: true }) }
  })
  const [r, g, b, alpha] = kind === 'partial' ? style.rim : style.fill
  assert.ok(style.round && style.visible && alpha > 0, `${label} 指示点不可见`)
  if (kind === 'partial') assert.ok(style.width > 0 && style.fill[3] === 0, '未读完应为空心圆')
  assert.ok(kind === 'later' ? b > r && r > g : b > g && g > r, `${label} 色彩不符 ${JSON.stringify(style)}`)
}

async function exercise(page, [old, reply, short]) {
  const focus = await page.context().newCDPSession(page)
  await focus.send('Emulation.setFocusEmulationEnabled', { enabled:true })
  await page.waitForFunction(() => document.hasFocus() && !document.hidden)
  // Offscreen Chromium can retain DOM focus after CDP focus emulation is disabled.
  const focusEvent = name => page.evaluate(name => window.dispatchEvent(new FocusEvent(name)), name)
  const nav = page.locator('.forge-nav')
  const row = session => nav.locator('.on-session .on-open').filter({ hasText: session.title })
  const recent = nav.locator(`.on-recent-row[data-session-id="${reply.id}"]`)
  const chat = page.locator('.primary-view .oc-chat')
  const scroll = chat.locator('.ot-scroll')
  const up = chat.locator('.oc-reply-start'), down = chat.locator('.oc-jump')
  const later = chat.locator('.oc-read-later')
  const add = '待会儿再读', cancel = '取消待读'
  const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  async function active(session) {
    await chat.locator('.oc-assistant .oc-body').filter({ hasText: session.title + '正文开头' }).waitFor()
    assert.equal(await row(session).getAttribute('aria-current'), 'page')
  }
  async function open(session) {
    await row(session).click()
    await active(session)
  }
  async function menu(action) {
    await row(reply).click({ button: 'right' })
    await page.getByRole('menuitem', { name: action, exact: true }).click()
  }
  async function button(pressed) {
    const label = pressed ? cancel : add
    await later.waitFor()
    assert.equal(await later.getAttribute('aria-pressed'), String(pressed))
    assert.equal(await later.getAttribute('aria-label'), label)
    assert.equal(await later.getAttribute('title'), label)
  }
  async function mark(kind) {
    const expected = kind ? [`os-${kind}`] : []
    await paint()
    for (const entry of [row(reply), recent]) {
      await entry.waitFor()
      const dots = entry.locator('.os-unread, .os-partial, .os-later')
      assert.deepEqual(await dots.evaluateAll(nodes => nodes.map(el => [...el.classList].find(c => /^os-(unread|partial|later)$/.test(c)))), expected)
    }
    const inactive = await row(reply).getAttribute('aria-current') !== 'page'
    assert.deepEqual(await nav.locator('.os-next').allTextContents(), kind === 'unread' && inactive ? ['1 未读'] : [])
  }
  async function bottom() {
    await down.waitFor({ state: 'detached' })
    await page.waitForFunction(() => {
      const el = document.querySelector('.primary-view .ot-scroll')
      return el && el.scrollTop > el.clientHeight && el.scrollHeight - el.clientHeight - el.scrollTop <= 2
    })
  }
  async function atReplyStart() {
    await down.waitFor()
    const body = scroll.locator('.oc-assistant .oc-body').filter({ hasText: reply.title + '正文开头' })
    const offset = await body.evaluate(el => el.getBoundingClientRect().top - el.closest('.ot-scroll').getBoundingClientRect().top)
    assert.ok(offset >= -2 && offset <= 55, `最新回复开头偏移 ${offset}px`)
  }
  async function scrollBack() {
    await scroll.hover()
    await page.mouse.wheel(0, -600)
    await down.waitFor()
    await page.waitForFunction(() => {
      const el = document.querySelector('.primary-view .ot-scroll')
      return el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop >= 590
    })
  }

  // A deliberate look back in an ordinary conversation must not create work.
  await active(old)
  await bottom()
  await scrollBack()
  await paint()
  assert.equal(await row(old).locator('.os-partial, .os-later, .os-unread').count(), 0)
  await down.click()
  await bottom()

  await page.evaluate(id => { window.completeReply(id, 1); window.completeReply(id) }, short.id)
  await open(short)
  const divider = chat.locator('.ot-unread')
  assert.match(await divider.locator('..').innerText(), /概况已核对/)
  await open(old)
  await checkDot(row(short).locator('.os-unread'), 'unread')
  await open(short)
  await paint()
  await focusEvent('blur')
  await page.waitForTimeout(2100)
  await checkDot(row(short).locator('.os-unread'), 'unread')
  await focusEvent('focus')
  await row(short).locator('.os-unread').waitFor({state:'detached'})
  assert.equal(await row(short).locator('.os-partial').count(), 0)
  await open(old)
  await open(short)
  assert.equal(await divider.count(), 0)
  await open(old)
  await page.evaluate(id => window.completeReply(id), reply.id)
  await checkDot(row(reply).locator('.os-unread'), 'unread')
  await mark('unread')
  // Editing a reminder on an inactive row must leave the new-reply inbox intact.
  await menu(add)
  assert.deepEqual(await nav.locator('.os-next').allTextContents(), ['1 未读'])
  await menu(cancel)
  await mark('unread')
  await open(reply)
  await atReplyStart()
  assert.equal(await divider.innerText(), '以下是未读消息')
  await mark('unread')
  if (process.env.FORGE_READING_SHOT) await page.screenshot({path:process.env.FORGE_READING_SHOT, scale:'css'})
  await open(old)
  await mark('unread')
  await open(reply)
  await atReplyStart()
  await button(false)
  const left = await later.boundingBox(), right = await up.boundingBox()
  assert.ok(left && right && left.x + left.width <= right.x && Math.abs(left.y + left.height / 2 - right.y - right.height / 2) <= 2,
    '待读按钮应位于回复开头按钮左侧并垂直对齐')

  // The divider survives acknowledgement until the reader leaves.
  await checkDot(row(reply).locator('.os-partial'), 'partial')
  await mark('partial')
  assert.equal(await divider.count(), 1)
  await menu('标题颜色')
  const blue = page.getByRole('menuitemradio', {name:'蓝色', exact:true})
  const shade = await blue.evaluate(el=>getComputedStyle(el).color)
  await blue.click()
  assert.equal(await page.locator('.primary-view .titlebar > strong').evaluate(el=>getComputedStyle(el).color), shade)
  await mark('partial')
  await open(old)
  await mark('partial')
  await page.reload()
  await active(old)
  await mark('partial')
  await open(reply)
  await atReplyStart()
  await mark('partial')
  await down.click()
  await bottom()
  await mark(null)

  await later.click()
  await checkDot(row(reply).locator('.os-later'), 'later')
  await mark('later')
  await button(true)
  await page.reload()
  await active(reply)
  await bottom()
  await mark('later')
  await button(true)
  await menu(cancel)
  await mark(null)
  await button(false)
  await menu(add)
  await mark('later')
  await button(true)
  await later.click()
  await mark(null)
  await button(false)

  // Neither scrolling nor selecting the same conversation again ends a visit.
  await later.click()
  await up.click()
  await atReplyStart()
  await mark('later')
  await down.click()
  await bottom()
  await mark('later')
  await open(reply)
  await recent.click()
  await mark('later')
  await focusEvent('blur')
  await focusEvent('focus')
  await mark('later')
  await page.evaluate(id => window.forge.emit({ type: 'reload', id }), reply.id)
  await page.getByText('当前会话已重新连接', { exact: true }).waitFor()
  await bottom()
  await mark('later')
  await button(true)
  await open(old)
  await mark('later')
  await open(reply)
  await bottom()
  await row(reply).locator('.os-later').waitFor({ state: 'detached' })
  await mark(null)
  await button(false)

  // Restore a real mid-answer anchor across renderer teardown. A bottom visit
  // clears the reminder, while this visit must convert it to an unfinished read.
  await scrollBack()
  await later.click()
  await mark('later')
  const anchor = await scroll.evaluate(el => el.scrollTop)
  await open(old)
  await page.reload()
  await active(old)
  await mark('later')
  await open(reply)
  await down.waitFor()
  await row(reply).locator('.os-partial').waitFor()
  await mark('partial')
  assert.ok(Math.abs(await scroll.evaluate(el => el.scrollTop) - anchor) <= 2, '恢复后应保留阅读位置')
  await button(false)
  await down.click()
  await bottom()
  await mark(null)
  await scrollBack()
  await mark(null)
  const readAt = await scroll.evaluate(el => el.scrollTop)
  await open(old)
  await open(reply)
  assert.ok(Math.abs(await scroll.evaluate(el => el.scrollTop) - readAt) <= 2, '已读回看也要保留位置')
  await mark(null)
  await focus.detach()
}

async function test() {
  const dist = path.resolve(process.env.FORGE_SEND_DIST || path.join(__dirname, '../dist-v2'))
  const ui = path.join(dist, 'index.html')
  assert.ok(fs.existsSync(ui), `Missing ${ui}. Build the renderer first.`)
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-reading-marks-'))
  const cwd = path.join(base, 'project'), now = Date.now(), errors = []
  const sessions = ['普通历史', '后台答复', '短消息'].map((title, i) => {
    const id = randomUUID(), updated = now - (3 - i) * 60000
    return { id, sid: id, title, source: 'omp', file: path.join(base, id + '.jsonl'), cwd,
      created: updated - 3000, updated, lastPrompt: updated - 1000 }
  })
  const env = { HOME: base, USERPROFILE: base, APPDATA: base, LOCALAPPDATA: base, TEMP: base, TMP: base, TMPDIR: base,
    XDG_CONFIG_HOME: base, XDG_CACHE_HOME: base, XDG_DATA_HOME: base, FORGE_SEND_DIST: dist,
    FORGE_DATA: path.join(base, 'data'), FORGE_OMP: path.join(base, 'no-omp.exe') }
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(SystemRoot|windir|ComSpec|Path|PATHEXT|SystemDrive|LANG|LC_ALL|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR)$/i.test(key)) env[key] = value
  }
  let app
  try {
    fs.mkdirSync(cwd)
    app = await require('./smoke-launch.cjs')({ entry: require.resolve('./send-latency-ui-smoke.cjs'), env })
    const page = await app.firstWindow({ timeout: 10000 })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => { if (message.text().startsWith('Unexpected reading fixture call:')) errors.push(message.text()) })
    await page.addInitScript(install, { base, cwd, sessions })
    await page.goto(pathToFileURL(ui).href)
    await exercise(page, sessions)
    assert.deepEqual(errors, [])
    console.log('Reading marks passed: unread, partial, reminder, reselect, reconnect, restore and clear')
  } finally {
    if (app) await app.close().catch(() => {})
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  }
}

test().catch(error => { console.error(error); process.exitCode = 1 })
