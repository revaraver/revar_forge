'use strict'
// node backend/media-gallery-ui-smoke.cjs — source dist-v2, hidden Electron, ffmpeg on PATH.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { profile } = require('./fuse-smoke.cjs')
const launchDesktop = require('./smoke-launch.cjs')
const capture = process.env.FORGE_GALLERY_SCREENSHOT
async function screenshot(page, name) {
  if (capture) await page.screenshot({ path: path.join(capture, name + '.png') })
}

function history(cwd) {
  // Distinct sizes identify each picture independently of the viewer's current index.
  const widths = [960, 320, 800, 640, 480, 400]
  const images = widths.map(width => path.join(cwd, `画面 ${width}.png`))
  const video = path.join(cwd, '短片 预览.webm')
  const mp4 = path.join(cwd, '竖屏 #1.mp4')
  execFileSync('ffmpeg', [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12:duration=2',
    ...images.flatMap((file, i) => ['-map', '0:v', '-vf', `scale=${widths[i]}:-2`, '-frames:v', '1', '-threads', '1', '-update', '1', file]),
    '-map', '0:v', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-threads', '1', video,
    '-map', '0:v', '-vf', 'transpose=1', '-c:v', 'libx264', '-preset', 'ultrafast', mp4,
  ], { windowsHide: true, timeout: 10000 })
  const files = images.map((file, i) => {
    const image = { type: 'image', mimeType: 'image/png', data: fs.readFileSync(file, 'base64') }
    return i === 1 ? { path: video, video: { sourcePath: video, preview: image, metadata: { durationSeconds: 2 } } }
      : { path: file, image }
  })
  const id = randomUUID(), start = Date.now() - 12000, timestamp = new Date(start).toISOString()
  const rows = [{ type: 'session', version: 3, id, cwd, timestamp, title: '混合附件预览' }]
  function add(message) {
    const at = start + rows.length * 1000
    rows.push({ type: 'message', id: String(rows.length).padStart(8, '0'), parentId: rows.length === 1 ? null : rows.at(-1).id,
      timestamp: new Date(at).toISOString(), message: { ...message, timestamp: at } })
  }
  function turn(title, attachments, text) {
    const content = [title, '', ...attachments.map(file => `@"${file.path}"`)].join('\n')
    add({ role: 'user', attribution: 'user', content: [{ type: 'text', text: content }] })
    add({ role: 'fileMention', files: attachments })
    add({ role: 'assistant', provider: 'demo-local', model: 'demo-root', api: 'openai-completions', stopReason: 'stop',
      content: [{ type: 'text', text }] })
  }
  // Leave scroll room and unrelated media on both sides of the selected message.
  const paragraphs = Array.from({ length: 14 }, (_, i) => `第 ${i + 1} 段说明。`).join('\n\n')
  turn('上一条消息', [files.at(-1)], paragraphs)
  turn('按顺序查看附件', files, paragraphs)
  turn('下一条消息', [{path:mp4,video:{sourcePath:mp4,preview:files[0].image}}], '已查看。')
  const dir = path.join(process.env.PI_CODING_AGENT_DIR, 'sessions', '-project')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, timestamp.replace(/[.:]/g, '-') + '_' + id + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  return { id, widths, mp4 }
}

// Playwright's wheel promise finishes before Chromium applies the scroll.
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))
async function wheel(page, delta) {
  await page.mouse.wheel(0, delta)
  await settle(page)
}

async function checkStrip(page, strip, widths) {
  const thumbs = strip.locator('button.oc-image img')
  await thumbs.nth(widths.length - 1).waitFor()
  await strip.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
  const order = await thumbs.evaluateAll(images => Promise.all(images.map(async img => {
    await img.decode()
    return img.naturalWidth
  })))
  assert.deepEqual(order, widths)
  await strip.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
  await thumbs.first().hover()
  await settle(page)
  const offsets = () => strip.evaluate(node => {
    const chat = node.closest('.ot-scroll')
    return { left: node.scrollLeft, overflow: node.scrollWidth - node.clientWidth,
      top: chat.scrollTop, below: chat.scrollHeight - chat.clientHeight - chat.scrollTop }
  })
  const before = await offsets()
  assert(before.overflow > 120 && before.top > 120 && before.below > 120, `Insufficient scroll room ${JSON.stringify(before)}`)
  await wheel(page, 120)
  const right = await offsets()
  assert(right.left > before.left, 'Wheel down should scroll the thumbnails right')
  assert.equal(right.top, before.top, 'Wheel down moved the chat')
  await wheel(page, -120)
  const left = await offsets()
  assert(left.left < right.left, 'Wheel up should scroll the thumbnails left')
  assert.equal(left.top, before.top, 'Wheel up moved the chat')
}

function sameBox(actual, expected, action) {
  for (const key of ['x', 'y', 'width', 'height']) {
    assert(Math.abs(actual[key] - expected[key]) < 1, `${action} changed ${key} from ${expected[key]} to ${actual[key]}`)
  }
}

async function checkPhoto(page, dialog, image) {
  const close = dialog.locator('.oc-image-lightbox-close')
  await close.waitFor()
  const caption = await page.locator('.window-bar').boundingBox()
  assert((await close.boundingBox()).y >= caption.y + caption.height, 'Close button overlaps the system caption')
  const base = await image.boundingBox()
  await screenshot(page,'photo')
  const x = base.x + base.width / 2, y = base.y + base.height / 2
  await page.mouse.move(x, y)
  await wheel(page, -240)
  const large = await image.boundingBox()
  assert(large.width > base.width && large.height > base.height, 'Wheel up did not enlarge the photo')
  await wheel(page, 120)
  assert((await image.boundingBox()).width < large.width, 'Wheel down did not shrink the photo')
  await wheel(page, -360)
  const zoomed = await image.boundingBox()
  await page.mouse.down()
  await page.mouse.move(x + 56, y + 32, { steps: 6 })
  await page.mouse.up()
  await settle(page)
  const moved = await image.boundingBox()
  assert(moved.x > zoomed.x + 10 && moved.y > zoomed.y + 5, 'Dragging did not pan the zoomed photo')
  await page.mouse.dblclick(x + 56, y + 32)
  await settle(page)
  sameBox(await image.boundingBox(), base, 'Double-click reset')
  const box = await dialog.boundingBox()
  const blank = { x: box.x + 8, y: Math.max(box.y, caption.y + caption.height) + 12 }
  assert(blank.x < base.x || blank.y < base.y, 'Expected a blank corner outside the photo')
  await page.mouse.click(blank.x, blank.y)
  await dialog.waitFor({ state: 'hidden' })
}

async function checkVideo(page, dialog, video) {
  await video.evaluate(el => el.play())
  await page.waitForFunction(() => {
    const el = document.querySelector('dialog.oc-image-lightbox[open] video')
    return el.readyState >= 2 && el.currentTime > 0 && el.videoWidth === 320 && el.videoHeight === 180
  })
  await video.evaluate(el => el.pause())
  const base = await video.boundingBox()
  await video.hover()
  await wheel(page, -240)
  sameBox(await video.boundingBox(), base, 'Video wheel')
  await dialog.locator('button[aria-label="铺满窗口"]').click()
  const restore = dialog.locator('button[aria-label="还原大小"]')
  await restore.waitFor()
  await settle(page)
  const full = await video.boundingBox()
  await screenshot(page,'video')
  assert(full.width > base.width && full.height > base.height, 'Window fill did not enlarge the video')
  await restore.click()
  await settle(page)
  sameBox(await video.boundingBox(), base, 'Video restore')
}

async function exercise(page, widths, mp4) {
  const strip = page.locator('.primary-view .oc-user-media-scroll')
  await checkStrip(page, strip, widths)
  const dialog = page.locator('dialog.oc-image-lightbox[open]')
  const image = dialog.locator('.oc-image-lightbox-image'), video = dialog.locator('video')
  const prev = dialog.locator('button[aria-label="上一个"]'), next = dialog.locator('button[aria-label="下一个"]')
  async function selected(i) {
    if (i === 1) return video.waitFor()
    await image.waitFor()
    const width = await image.evaluate(async img => { await img.decode(); return img.naturalWidth })
    assert.equal(width, widths[i], `Wrong photo at position ${i + 1}`)
  }
  async function edge(i, button, key) {
    assert(!await button.isVisible() || await button.isDisabled(), `Unexpected navigation beyond position ${i + 1}`)
    await page.keyboard.press(key)
    await settle(page)
    await selected(i)
  }
  await strip.locator('button.oc-image').first().click()
  await selected(0)
  await edge(0, prev, 'ArrowLeft')
  await checkPhoto(page, dialog, image)
  await strip.locator('.oc-user-video button.oc-image').click()
  await selected(1)
  await checkVideo(page, dialog, video)
  await prev.click()
  await selected(0)
  await next.click()
  await selected(1)
  await page.keyboard.press('ArrowRight')
  await selected(2)
  await page.keyboard.press('ArrowLeft')
  await selected(1)
  for (let i = 2; i < widths.length; i++) {
    await next.click()
    await selected(i)
  }
  await edge(widths.length - 1, next, 'ArrowRight')
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  const clip = page.locator('.primary-view .oc-user').last().locator('.oc-user-video button.oc-image')
  await clip.click()
  await video.evaluate(el => el.play())
  await page.waitForFunction(() => document.querySelector('.oc-media-stage video')?.videoHeight === 320)
  assert.equal(await next.count(),0)
  await dialog.locator('.oc-image-lightbox-close').click()
  await dialog.waitFor({state:'hidden'})
  fs.renameSync(mp4, mp4 + '.offline')
  await clip.click()
  await dialog.getByText(/视频文件已移动/).waitFor()
  assert(await dialog.locator('img').evaluate(async img => { await img.decode(); return img.naturalWidth > 0 }))
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-media-gallery-'))
  const cwd = path.join(base, 'project'), dataDir = path.join(base, 'data'), errors = []
  let app, page, isolated = false
  const call = method => page.evaluate(name => window.forge.call(name), method)
  try {
    profile(base, cwd, dataDir, 1)
    Object.assign(process.env, { APPDATA: base, LOCALAPPDATA: base, TEMP: base, TMP: base, TMPDIR: base,
      XDG_CONFIG_HOME: base, XDG_CACHE_HOME: base, HERMES_HOME: path.join(base, 'hermes-home'), OMP_DAEMON_DIR: path.join(base, 'daemon'),
      HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1' })
    const configFile = path.join(process.env.PI_CODING_AGENT_DIR, 'config.yml')
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'))
    config.models = { offline: true }
    config.advisor = { enabled: false }
    config.startup.checkUpdate = false
    fs.writeFileSync(configFile, JSON.stringify(config))
    fs.writeFileSync(path.join(dataDir, 'desktop-options.json'), JSON.stringify({ acceleration: false, tray: false, bell: 'off', motion: 'reduce' }))
    const { id, widths, mp4 } = history(cwd)
    app = await launchDesktop()
    page = await app.firstWindow()
    page.setDefaultTimeout(12000)
    page.on('pageerror', error => errors.push(error))
    const info = await call('info')
    assert.equal(info.dataDir, dataDir)
    assert.equal(info.home, base)
    isolated = true
    await page.setViewportSize({ width: 1100, height: 760 })
    await page.evaluate(id => localStorage.setItem('forge.last', JSON.stringify(id)), id)
    await page.reload()
    await exercise(page, widths, mp4)
    assert.deepEqual(await call('workers'), [])
    assert.deepEqual(errors, [])
    console.log('Media gallery passed: horizontal wheel, photo zoom/pan/reset, caption clearance, video playback and fill, bounded mixed navigation and dismissal.')
  } finally {
    if (isolated && !page.isClosed()) await call('shutdown').catch(() => {})
    if (app) await app.close().catch(() => {})
    process.chdir(original)
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 })
  }
}

test().catch(error => { console.error(error); process.exitCode = 1 })
