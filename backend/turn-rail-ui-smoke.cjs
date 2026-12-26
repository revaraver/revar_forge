'use strict'
// node backend/turn-rail-ui-smoke.cjs  (optional FORGE_SEND_DIST and FORGE_RAIL_SCREENSHOT)
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { install } = require('./send-latency-ui-smoke.cjs')
const { standaloneEnv } = require('./standalone-ui-smoke.cjs')

// Only this in-memory transcript is exposed to the static renderer. The host
// rejects network requests and has no desktop preload, broker or OMP process.
function installHistory(attachment) {
  if (location.search === '?small') return
  const call = window.forge.call
  window.forge.call = async (method, args) => {
    const result = await call(method, args)
    if (method !== 'offlineHistory') return result
    const messages = []
    let timestamp = Date.now() - 40_000_000
    for (let i = 1; i <= 19999; i++) {
      if (i === 1234) messages.push({ role: 'fileMention', files: [{ path: attachment }], timestamp: timestamp += 1000 })
      messages.push({ role: 'user', content: `提问 ${i}`, timestamp: timestamp += 1000 },
        { role: 'assistant', content: [{ type: 'text', text: `回答 ${i}` }], stopReason: 'stop', timestamp: timestamp += 1000 })
    }
    return { ...result, messages }
  }
}

const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
async function exercise(page, url) {
  const chat = page.locator('.primary-view .oc-chat')
  const strip = chat.locator('.ot-markers'), card = chat.locator('.ot-turn-card'), scroll = chat.locator('.ot-scroll')
  const marker = n => strip.locator(`[data-turn="${n - 1}"]`)
  const current = n => strip.locator(`[data-turn="${n - 1}"][aria-current=true]`).waitFor()
  const range = (a, b) => card.getByRole('button', { name: `第 ${a} 至 ${b} 轮`, exact: true })
  await page.goto(url + '?small')
  await current(20)
  assert.equal(await strip.locator('[data-grouped=false]').count(), 20)
  await marker(12).hover()
  await card.getByText('离线历史 22', { exact: true }).waitFor()
  await card.getByText('离线历史 23', { exact: true }).waitFor()
  await marker(12).click()
  await current(12)
  await page.mouse.move(0, 0)
  await marker(12).press('ArrowUp')
  await current(11)
  await marker(11).press('Home')
  await current(1)
  await marker(1).press('End')
  await current(20)
  assert.deepEqual(await page.evaluate(() => window.sendTrace.errors), [])

  await page.setViewportSize({ width: 1440, height: 1100 })
  await page.goto(url)
  await current(19999)
  await scroll.getByText('回答 19999', { exact: true }).waitFor()
  await settle(page)
  assert.equal(await strip.locator('button').count(), 37)
  const sizes = await strip.locator('button').evaluateAll(buttons => Object.fromEntries(buttons.map(button => {
    const glyph = button.querySelector('i')
    return [button.dataset.turnUnit, [glyph.offsetWidth, glyph.offsetHeight]]
  })))
  assert.deepEqual(sizes, { 1: [6,6], 10: [4,12], 100: [7,13], 1000: [10,15], 10000: [14,17] })
  if (process.env.FORGE_RAIL_SCREENSHOT) {
    await chat.locator('.ot-viewport').screenshot({ path: process.env.FORGE_RAIL_SCREENSHOT, animations: 'disabled' })
  }

  await page.setViewportSize({ width: 1180, height: 540 })
  await settle(page)
  const position = await scroll.evaluate(el => el.scrollTop)
  async function checkFade(fraction, top, bottom) {
    await strip.evaluate((el, fraction) => { el.scrollTop = fraction * (el.scrollHeight - el.clientHeight) }, fraction)
    await settle(page)
    const mask = await strip.evaluate(el => getComputedStyle(el).maskImage)
    assert.equal(mask.includes('12%'), top, mask)
    assert.equal(mask.includes('88%'), bottom, mask)
    assert.equal(await scroll.evaluate(el => el.scrollTop), position, 'Browsing the rail moved the chat')
  }
  await checkFade(1, true, false)
  await checkFade(0.5, true, true)
  await checkFade(0, false, true)
  await marker(1).hover()
  await range(1001, 2000).click()
  await range(1201, 1300).click()
  await card.locator('.ot-turn-back').click()
  await range(1201, 1300).click()
  await range(1231, 1240).click()
  await card.locator('button').filter({ hasText: '提问 1234' }).click()
  await current(1234)
  await scroll.getByText('提问 1234', { exact: true }).waitFor()
  const attachment = scroll.locator('[data-unit="m:2466"]')
  await attachment.waitFor()
  await settle(page)
  const offset = await attachment.evaluate(el => el.getBoundingClientRect().top - el.closest('.ot-scroll').getBoundingClientRect().top)
  assert.ok(Math.abs(offset - 16) < 2, `Leading attachment offset ${offset}`)

  await page.mouse.move(0, 0)
  await marker(1234).press('ArrowDown')
  await current(1235)
  await marker(1235).press('Home')
  await current(1)
  await settle(page)
  await marker(11).press('ArrowRight')
  await card.locator('button:focus').waitFor()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await current(12)
  await settle(page)
  await marker(12).press('ArrowRight')
  await card.getByText('回答 12', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await card.waitFor({ state: 'detached' })
  await marker(12).press('End')
  await current(19999)
  await page.setViewportSize({ width: 400, height: 960 })
  await settle(page)
  assert.deepEqual(await strip.evaluate(el => [el.clientWidth, el.scrollWidth]), [18,18])
  assert.equal(await marker(1).locator('i').evaluate(el => el.offsetWidth), 12)
  await marker(1).click()
  await current(1)
  assert.deepEqual(await page.evaluate(() => window.sendTrace.errors), [])
}

async function test() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-turn-rail-'))
  const cwd = path.join(base, 'project'), id = randomUUID()
  const dist = path.resolve(process.env.FORGE_SEND_DIST || path.join(__dirname, '../dist-v2'))
  let app
  try {
    fs.mkdirSync(cwd)
    const env = { ...standaloneEnv(base), FORGE_SEND_DIST: dist }
    app = await require('./smoke-launch.cjs')({ entry: require.resolve('./send-latency-ui-smoke.cjs'), env })
    const page = await app.firstWindow(), errors = []
    page.setDefaultTimeout(6000)
    page.on('pageerror', error => errors.push(error.message))
    const fixture = { base, cwd, id, file: path.join(base, id + '.jsonl') }
    await page.addInitScript({ content: `(${install})(${JSON.stringify(fixture)});(${installHistory})(${JSON.stringify(path.join(cwd, '说明.txt'))})` })
    await exercise(page, pathToFileURL(path.join(dist, 'index.html')).href)
    assert.deepEqual(errors, [])
    console.log('Turn rail UI passed')
  } finally {
    if (app) await app.close().catch(() => {})
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  }
}
test().catch(error => { console.error(error); process.exitCode = 1 })
