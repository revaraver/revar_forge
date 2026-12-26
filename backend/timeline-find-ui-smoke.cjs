'use strict'
// node backend/timeline-find-ui-smoke.cjs  (optional FORGE_SEND_DIST and FORGE_FIND_SCREENSHOT)
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { install } = require('./send-latency-ui-smoke.cjs')
const { standaloneEnv } = require('./standalone-ui-smoke.cjs')

// Deliberately far from both the wall clock and the sidebar's updated time.
// The loaded page straddles the 48-hour cutoff. Older matches are outside the
// 170-character previews and one of the oldest messages has two occurrences.
function transcript() {
  const last = Date.UTC(2023, 8, 21, 12, 34), messages = [], before = 384
  const labels = new Set([10, 78, 120, 199, 213, 237])
  const padding = '本段用于记录各个项目的核对过程。'.repeat(12)
  let target, latest
  for (let n = 0; n < 240; n++) {
    const hours = n < 48 ? 44 * 24 : n < 100 ? 14 * 24 : n < 190 ? 4 * 24 : n < 210 ? 49 : n < 225 ? 47 : 0
    const timestamp = last - hours * 3600000 - (239 - n) * 3000
    messages.push({ role: 'user', content: `历史提问 ${n}`, timestamp: timestamp - 1000 })
    let text = `历史回复 ${n}`
    if (n === 120) target = messages.length
    if (n === 237) latest = messages.length
    if (labels.has(n)) text += `。${n < 192 ? padding : ''}窗口校验`
    if (n === 120 || n === 237) text += '，跨页核对完成。'
    if (n === 10) text += '，跨页核对开始，跨页核对结束。'
    messages.push({ role: 'assistant', stopReason: 'stop', timestamp, content: [{ type: 'text', text }] })
    if (n === 232) messages.push({ role: 'compactionSummary', id: 'sample', summary: '压缩专有词仅出现在摘要中。', timestamp: timestamp + 1000 })
  }
  return { messages, before, last, target, latest, token: randomUUID() }
}

function installPages({ messages, before, token }) {
  const trace = window.findTrace = { finds: [], pages: [] }
  const call = window.forge.call
  const body = m => m.role === 'user' ? m.content : m.content[0].text
  window.forge.call = async (method, args) => {
    if (method === 'releaseHistory') return
    if (method === 'historyFind' || method === 'historyPage') {
      const end = args.before
      if (args.token !== token || !Number.isInteger(end) || end <= 0 || end > before) {
        const error = `Invalid ${method} request ${JSON.stringify(args)}`
        window.sendTrace.errors.push(error)
        throw Error(error)
      }
      if (method === 'historyPage') {
        const from = Math.max(0, end - 96)
        trace.pages.push({ from, before: end })
        return { from, messages: structuredClone(messages.slice(from, end)) }
      }
      const { text, since } = args, hits = []
      trace.finds.push({ text, since, before: end })
      for (let index = 0; index < end; index++) {
        const m = messages[index]
        if (m.timestamp < since) continue
        const count = body(m).split(text).length - 1
        if (count) hits.push({ index, count })
      }
      return hits
    }
    const result = await call(method, args)
    if (method === 'offlineHistory') {
      result.historyPage = { token, before }
      result.messages = messages.map((m, index) => {
        if (index >= before) return structuredClone(m)
        const stub = { role: m.role, timestamp: m.timestamp, hidden: true, deferred: true, content: body(m).slice(0, 170) }
        return m.role === 'user' ? { ...stub, turn: true } : { ...stub, calls: [] }
      })
    }
    return result
  }
}

const chat = '.primary-view .oc-chat'
const find = '.ot-find input[aria-label="查找当前对话"]'
async function openFind(page) {
  await page.locator(`${chat} .oc-compose textarea`).focus()
  await page.keyboard.press('Control+f')
  await page.locator(`${chat} ${find}:focus`).waitFor()
}
function count(page, total, current = 1) {
  const label = total ? new RegExp(`^${current}\\s*/\\s*${total}$`) : /^无匹配$/
  return page.locator(`${chat} .ot-find > span[aria-live]`).filter({ hasText: label }).waitFor()
}

// The selected range must cover the actual message (not its stub or a search
// excerpt), be inside the scroll viewport and be unobscured after navigation.
async function highlight(page, selector, text) {
  await page.waitForFunction(({ selector, text }) => {
    const active = CSS.highlights.get('forge-current')
    if (active?.size !== 1) return false
    const [range] = active, el = range.startContainer.parentElement
    if (range.toString() !== text || !el?.closest(selector)) return false
    const view = el.closest('.oc-scroll').getBoundingClientRect()
    return [...range.getClientRects()].some(r => {
      const x = r.left + r.width / 2, y = r.top + r.height / 2
      return r.width && r.height && x > view.left && x < view.right && y > view.top && y < view.bottom &&
        el.contains(document.elementFromPoint(x, y))
    })
  }, { selector: `${chat} .oc-scroll ${selector}`, text })
}

async function paged(page, url, { last, before, latest, target }) {
  const root = page.locator(chat), input = root.locator(find), range = root.locator('.ot-find-range')
  const more = root.locator('.ot-find-more'), options = root.locator('.ot-find-options')
  const menu = root.locator('.ot-find-menu'), summary = menu.locator('input[name="summary"]')
  const all = menu.locator('input[value="all"]'), latestBody = `[data-unit="m:${latest}"] .oc-body`
  async function open() {
    await root.locator('.oc-scroll').getByText('历史回复 239', { exact: true }).waitFor()
    await openFind(page)
  }
  async function setOption(option, checked) {
    await options.click()
    assert.equal(await option.isChecked(), !checked)
    await option.click()
    if (await menu.isVisible()) await options.click()
    await menu.waitFor({ state: 'hidden' })
  }
  await page.goto(url)
  await open()
  await input.fill('窗口校验')
  for (const [days, hits] of [[2, 2], [7, 4], [30, 5], [0, 6]]) {
    if (days !== 2) await more.click()
    await range.filter({ hasText: days ? new RegExp(`近\\s*${days}\\s*天`) : '全部' }).waitFor()
    await count(page, hits)
    await highlight(page, latestBody, '窗口校验')
    const trace = await page.evaluate(() => window.findTrace)
    assert.deepEqual(trace.pages, [], `Expanded range loaded history pages at ${days} days`)
    // The two-day range is entirely resident and may skip the RPC.
    if (days !== 2 || trace.finds.length) assert.deepEqual(trace.finds.at(-1), {
      text: '窗口校验', before, since: days ? last - days * 86400000 : 0
    })
  }
  await input.fill('压缩专有词')
  await count(page, 0)
  await setOption(summary, true)
  await count(page, 1)
  await highlight(page, '.occ-summary', '压缩专有词')
  await setOption(summary, false)
  await count(page, 0)
  await input.fill('窗口校验')
  await setOption(all, true)
  await count(page, 6)
  await highlight(page, latestBody, '窗口校验')
  assert.deepEqual(await page.evaluate(() => window.findTrace.pages), [])
  assert.deepEqual(await page.evaluate(() => window.sendTrace.errors), [])

  await page.reload()
  await open()
  await options.click()
  assert(await all.isChecked(), 'All-history preference lost on reload')
  await options.click()
  await input.fill('跨页核对')
  await range.filter({ hasText: '全部' }).waitFor()
  await count(page, 4)
  await highlight(page, latestBody, '跨页核对')
  const trace = await page.evaluate(() => window.findTrace)
  assert.deepEqual(trace.finds.at(-1), { text: '跨页核对', since: 0, before })
  assert.deepEqual(trace.pages, [], 'Counting older hits materialized their messages')
  await root.locator('.ot-find button[title^="下一处"]').click()
  await count(page, 4, 2)
  await highlight(page, `[data-unit="m:${target}"] .oc-body`, '跨页核对')
  const pages = await page.evaluate(() => window.findTrace.pages)
  assert.equal(pages.length, 1, `Expected a direct jump, got ${JSON.stringify(pages)}`)
  assert(pages[0].from <= target && target < pages[0].before, 'Requested page missed the selected message')
  if (process.env.FORGE_FIND_SCREENSHOT) await page.screenshot({ path: process.env.FORGE_FIND_SCREENSHOT })
  assert.deepEqual(await page.evaluate(() => window.sendTrace.errors), [])
}

async function streaming(page, url, { id, text }) {
  // Use the send fixture's normal offline-to-connected transition. Appending
  // text to the same streaming block must update an already open search.
  await page.goto(url + '?live')
  const root = page.locator(chat), compose = root.locator('.oc-compose textarea:not([readonly])')
  await root.getByText('离线历史 39', { exact: true }).waitFor()
  await compose.fill(text)
  await compose.press('Enter')
  await page.waitForFunction(() => window.sendTrace.done)
  const rpc = frame => page.evaluate(event => window.forge.emit(event), { type: 'rpc', id, sid: id, frame })
  const timestamp = Date.now(), messageId = randomUUID(), prefix = '本轮正在核对'
  const answer = text => ({ role: 'assistant', timestamp, content: [{ type: 'text', text }] })
  await rpc({ type: 'agent_start' })
  await rpc({ type: 'message_end', messageId: randomUUID(), message: { role: 'user', content: '继续核对', timestamp: timestamp - 1 } })
  await rpc({ type: 'message_start', messageId, message: answer(prefix) })
  const row = root.locator('.oc-assistant .oc-body').filter({ hasText: prefix })
  await row.waitFor()
  await openFind(page)
  const needle = '实时正文'
  await root.locator(find).fill(needle)
  await count(page, 0)
  await rpc({ type: 'message_update', messageId, message: answer(prefix + needle),
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: needle } })
  await count(page, 1)
  await highlight(page, '.oc-assistant .oc-body', needle)
  await rpc({ type: 'message_end', messageId, message: { ...answer(prefix + needle), stopReason: 'stop' } })
  await rpc({ type: 'session_settled' })
  await root.locator('.oc-compose .oc-stop').waitFor({ state: 'detached' })
  await count(page, 1)
  await highlight(page, '.oc-assistant .oc-body', needle)
  assert.deepEqual(await page.evaluate(() => window.sendTrace.errors), [])
}

async function test() {
  const dist = path.resolve(process.env.FORGE_SEND_DIST || path.join(__dirname, '../dist-v2'))
  const url = pathToFileURL(path.join(dist, 'index.html')).href
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-timeline-find-')), cwd = path.join(base, 'project')
  let app
  try {
    fs.mkdirSync(cwd)
    const env = { ...standaloneEnv(base), FORGE_SEND_DIST: dist }
    app = await require('./smoke-launch.cjs')({ entry: require.resolve('./send-latency-ui-smoke.cjs'), env })
    const page = await app.firstWindow(), errors = []
    page.setDefaultTimeout(6500)
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    const id = randomUUID(), data = transcript()
    const fixture = { base, cwd, id, file: path.join(base, id + '.jsonl'), text: '连接回放', reply: '连接就绪', connectMs: 100, preserveScroll: true }
    await page.addInitScript({ content: `(${install})(${JSON.stringify(fixture)});if(location.search!=='?live')(${installPages})(${JSON.stringify(data)})` })
    try {
      await paged(page, url, data)
      await streaming(page, url, fixture)
      assert.deepEqual(errors, [])
    } catch (error) {
      console.error(await page.evaluate(() => ({ find: document.querySelector('.ot-find')?.innerText,
        trace: window.findTrace, calls: window.sendTrace?.errors })).catch(() => null), errors)
      throw error
    }
    console.log('Timeline find UI passed')
  } finally {
    if (app) await app.close().catch(() => {})
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  }
}
test().catch(error => { console.error(error); process.exitCode = 1 })
