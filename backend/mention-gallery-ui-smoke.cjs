'use strict'
// node backend/mention-gallery-ui-smoke.cjs [--installed] — hidden desktop, private SQLite history, no prompts.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { randomUUID } = require('node:crypto')

// Distinct dimensions make a duplicate preview or a swapped path detectable.
const pictures = [
  { size: [192, 320], data: 'iVBORw0KGgoAAAANSUhEUgAAAMAAAAFAAQAAAADCYE7GAAAAHElEQVR42u3BAQEAAACAkP6v7ggKAAAAAAAAABgfQAABJj3HiQAAAABJRU5ErkJggg==' },
  { size: [360, 240], data: 'iVBORw0KGgoAAAANSUhEUgAAAWgAAADwAQAAAAAF3MPiAAAAIUlEQVR42u3BAQ0AAADCoPdPbQ8HFAAAAAAAAAAAAAD8GCsgAAHANuB2AAAAAElFTkSuQmCC' },
]

function history(base, cwd) {
  const id = randomUUID(), dir = path.join(base, 'home/.omp/agent/sessions/-project')
  const start = Date.now() - 12000, timestamp = new Date(start).toISOString()
  const rows = [{ type: 'session', version: 3, id, cwd, timestamp, title: '图片引用排版' }]
  function add(message) {
    const at = start + rows.length * 1000
    rows.push({ type: 'message', id: String(rows.length).padStart(8, '0'), parentId: rows.length === 1 ? null : rows.at(-1).id,
      timestamp: new Date(at).toISOString(), message: { ...message, timestamp: at } })
  }
  const user = text => add({ role: 'user', attribution: 'user', content: [{ type: 'text', text }] })
  const reply = text => add({ role: 'assistant', provider: 'demo-local', model: 'demo-root', api: 'openai-completions',
    stopReason: 'stop', content: [{ type: 'text', text }] })
  function customMention(files, { data }) {
    add({ role: 'custom', customType: 'forge-file-mention', display: true, attribution: 'user', content: files.join('\n'),
      details: { files: files.map(file => ({ path: file, image: { type: 'image', mimeType: 'image/png', data } })) } })
  }
  const paths = pictures.map((_, i) => path.win32.join(cwd, '参考 图片', `${i + 1} ${'long_filename_'.repeat(6)}原图.png`))
  const manual = `请保留句内引用 @"${paths[0]}" 的原文。\n\n@"${paths[1]}"`
  user(manual) // No corresponding media in this turn, even for the trailing line.
  reply('已记录引用。')
  const prompt = '比较这两张图片的构图。'
  user([prompt, '', ...paths.map(file => `@"${file}"`)].join('\n'))
  add({ role: 'fileMention', files: pictures.map(({ data }, i) => ({ path: paths[i], image: { type: 'image', mimeType: 'image/png', data } })) })
  reply('一张竖图，一张横图。')
  const scrollPrompt = '按顺序查看这六张横图。'
  const scrollPaths = Array.from({ length: 6 }, (_, i) => path.win32.join(cwd, '参考 图片', `横图 ${i + 1}.png`))
  user([scrollPrompt, '', ...scrollPaths.map(file => `@"${file}"`)].join('\n'))
  customMention(scrollPaths, pictures[1])
  reply('已按顺序查看六张横图。')
  const steerPath = path.win32.join(cwd, '临时 图片', '插话截图.png')
  user(`@"${steerPath}"`)
  customMention([steerPath], pictures[0])
  reply('已查看插话截图。')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, timestamp.replace(/[.:]/g, '-') + '_' + id + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  return { id, manual, prompt, paths, scrollPrompt, scrollPaths, steerPath }
}

async function checkScrollGallery(gallery, paths) {
  const thumbs = gallery.locator('button.oc-image img')
  await thumbs.nth(paths.length - 1).waitFor()
  await gallery.scrollIntoViewIfNeeded()
  assert.equal(await thumbs.count(), paths.length)
  const { overflowX, overflow, row, start, end } = await gallery.evaluate(async node => {
    const images = [...node.querySelectorAll('button.oc-image img')]
    await Promise.all(images.map(img => img.decode()))
    const overflow = node.scrollWidth - node.clientWidth
    function scrollToImage(left, image) {
      node.scrollTo({ left, behavior: 'instant' })
      const box = node.getBoundingClientRect(), rect = image.getBoundingClientRect()
      const x = box.left + node.clientLeft, y = box.top + node.clientTop
      const visible = rect.width > 0 && rect.height > 0 && rect.left >= x - 1 && rect.right <= x + node.clientWidth + 1 &&
        rect.top >= y - 1 && rect.bottom <= y + node.clientHeight + 1
      return { offset: node.scrollLeft, visible }
    }
    const start = scrollToImage(0, images[0])
    const row = images.map(img => {
      const { top, left, right } = img.getBoundingClientRect()
      return { top, left, right }
    })
    const end = scrollToImage(overflow, images.at(-1))
    return { overflowX: getComputedStyle(node).overflowX, overflow, row, start, end }
  })
  assert.match(overflowX, /^(auto|scroll)$/)
  assert(overflow > 0, 'Six landscape thumbnails should overflow horizontally')
  for (const [i, image] of row.entries()) {
    assert(Math.abs(image.top - row[0].top) <= 2, `Thumbnail ${i + 1} wrapped onto another row`)
    if (i) assert(image.left >= row[i - 1].right, `Thumbnail ${i + 1} overlaps its predecessor`)
  }
  assert(start.visible, 'The first thumbnail must be fully visible at the start')
  assert(end.offset > start.offset, 'The gallery did not scroll horizontally')
  assert(end.visible, 'The last thumbnail must be fully visible after scrolling to the end')
  assert.equal(await thumbs.last().evaluate(img => img.closest('button').title), paths.at(-1))
}

async function checkGallery(page, { manual, prompt, paths, scrollPrompt, scrollPaths, steerPath }) {
  const view = page.locator('.primary-view'), users = view.locator('.oc-user')
  const message = users.filter({ hasText: prompt }), gallery = message.locator('.oc-user-media')
  const thumbs = gallery.locator('button.oc-image img')
  const scrollMessage = users.filter({ hasText: scrollPrompt })
  const steer = users.last(), steerImage = steer.locator('.oc-user-media button.oc-image img')
  await thumbs.nth(1).waitFor()
  await checkScrollGallery(scrollMessage.locator('.oc-user-media'), scrollPaths)
  await steerImage.waitFor()
  await gallery.scrollIntoViewIfNeeded()
  assert.equal(await thumbs.count(), paths.length)
  assert.equal(await view.locator('.oc-user-media').count(), 3)
  assert.equal(await view.locator('.oc-image img').count(), paths.length + scrollPaths.length + 1, 'Unexpected duplicate or separate left-side images')
  assert.equal(await view.locator('.oc-mention-files').count(), 0, 'The image-only mention left a separate file card')
  assert.equal(await users.first().locator('.oc-body').innerText(), manual)
  assert.equal(await message.locator('.oc-body').innerText(), prompt)
  assert.equal(await scrollMessage.locator('.oc-body').innerText(), scrollPrompt)
  assert(!(await steer.innerText()).includes(steerPath), 'The image-only steering message exposed its path')
  assert.equal(await steer.locator('.oc-body:visible').count(), 0, 'The image-only steering message left a blank bubble')

  const [first, second] = await gallery.evaluate(async node => {
    const images = [...node.querySelectorAll('button.oc-image img')]
    await Promise.all(images.map(img => img.decode()))
    const user = node.closest('.oc-user').getBoundingClientRect()
    return images.map(img => {
      const { left, right, top } = img.getBoundingClientRect()
      return { left, right, top, inset: user.right - right }
    })
  })
  const gap = second.left - first.right
  assert(Math.abs(first.top - second.top) <= 2, 'Thumbnails must be on the same row')
  assert(gap >= 0 && gap <= 16, `Long filenames separated the thumbnails by ${gap}px`)
  assert(Math.abs(second.inset) <= 8, `Last image is ${second.inset}px from the right edge of the user message`)

  const preview = page.getByRole('dialog', { name: '图片预览' })
  async function measure(img) {
    await img.decode()
    return { size: [img.naturalWidth, img.naturalHeight], height: img.getBoundingClientRect().height }
  }
  async function checkPreview(image, file, expectedSize) {
    await image.hover()
    assert.equal(await image.evaluate(img => img.closest('button').title), file)
    const thumb = await image.evaluate(measure)
    assert.deepEqual(thumb.size, expectedSize)
    await image.click()
    const enlarged = await preview.locator('img').evaluate(measure)
    assert.deepEqual(enlarged.size, thumb.size)
    assert(enlarged.height > thumb.height, 'Click should enlarge the selected thumbnail')
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'hidden' })
  }
  for (const [i, file] of paths.entries()) await checkPreview(thumbs.nth(i), file, pictures[i].size)
  await checkPreview(steerImage, steerPath, pictures[0].size)
}

async function checkFooters(page, fixture, screenshot) {
  const users = page.locator('.primary-view .oc-user')
  const mixed = users.filter({ hasText: fixture.prompt }), image = users.last()
  await page.waitForSelector('html[data-theme="dark"]')
  const bookmark = image.locator('.ot-bookmark')
  await bookmark.click()
  await image.getByTitle('取消收藏').click()
  await image.getByTitle('收藏消息').waitFor()
  await page.mouse.move(0, 0)
  for (const narrow of [false, true]) {
    if (narrow) await page.setViewportSize({ width: 350, height: 1200 })
    for (const [row, text] of [[mixed, fixture.prompt], [image, '']]) {
      await row.scrollIntoViewIfNeeded()
      const { width, buttons, clock, count, right } = await row.evaluate(el => {
        const rect = node => node.getBoundingClientRect().toJSON()
        const buttons = [...el.querySelectorAll('.oc-message-actions button')]
          .filter(node => node.checkVisibility({opacityProperty:true, visibilityProperty:true}))
          .map(node => ({ title: node.title, ...rect(node) }))
        return { ...rect(el), buttons, clock: rect(el.querySelector('time')), count: rect(el.querySelector('.oc-message-count')) }
      })
      assert.equal(await row.locator('.oc-message-count').innerText(), `${text.length} 字`)
      assert.deepEqual(buttons.map(b => b.title), [...(text ? ['复制'] : []), '从此处创建分支', '收藏消息', '回到这条消息之前'])
      for (const [i, b] of buttons.entries()) {
        assert.equal(b.top, buttons[0].top)
        if (i) assert(b.left >= buttons[i-1].right && b.left - buttons[i-1].right <= 4)
      }
      assert(Math.abs(count.right - right) < 1 && clock.right <= count.left && buttons[0].left >= right - width - 1)
      if (narrow && text) assert(clock.top >= buttons[0].bottom, `Expected wrapping at width ${width}`)
      if (clock.top < buttons[0].bottom) assert(clock.left - buttons.at(-1).right >= 6)
      if (!narrow) assert(Math.abs(clock.top + clock.height/2 - buttons[0].top - buttons[0].height/2) < 2)
    }
    if (screenshot) await page.locator('.primary-view .ot-scroll').screenshot({ path: `${screenshot}-${narrow ? 'narrow' : 'wide'}.png`, animations: 'disabled' })
  }
}

async function test() {
  const { privateProfile, openDaemon } = require('./empty-chat-smoke.cjs')
  const launch = require('./smoke-launch.cjs')
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mention-gallery-'))
  const screenshot = process.env.FORGE_GALLERY_SCREENSHOT && path.resolve(process.env.FORGE_GALLERY_SCREENSHOT)
  const cwd = path.join(base, 'project'), dataDir = path.join(base, 'data')
  let app, daemon
  try {
    Object.assign(process.env, { HOME: base, USERPROFILE: base, APPDATA: base, LOCALAPPDATA: base })
    privateProfile(base, cwd, dataDir, 1)
    const fixture = history(base, cwd)
    fs.writeFileSync(path.join(dataDir, 'scopes.json'), JSON.stringify({ global: { theme: 'dark' }, projects: {}, sessions: {}, templates: [] }))
    fs.writeFileSync(path.join(dataDir, 'desktop-options.json'), JSON.stringify({ acceleration: false, tray: false, bell: 'off' }))
    daemon = await openDaemon(dataDir, () => {})
    app = await launch({ entry: __filename })
    const page = await app.firstWindow()
    page.setDefaultTimeout(12000)
    assert.equal((await page.evaluate(() => window.forge.call('info'))).dataDir, dataDir)
    await page.evaluate(id => localStorage.setItem('forge.last', JSON.stringify(id)), fixture.id)
    await page.reload()
    await checkGallery(page, fixture)
    await checkFooters(page, fixture, screenshot)
    assert.deepEqual(await daemon.call('workers'), [])
    console.log('Offline image mentions kept matched paths in tooltips, opened previews without a blank steering bubble and scrolled through six images in one row.')
  } finally {
    try { await app?.close() } finally {
      try { await daemon?.close() } finally {
        process.chdir(original)
        await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 })
      }
    }
  }
}

if (process.versions.electron) require('./smoke-host.cjs').start(process.env.FORGE_UPDATE_SMOKE_ROOT ? {release:true, releaseRoot:process.env.FORGE_UPDATE_SMOKE_ROOT} : {standalone:true})
else test().catch(error => { console.error(error.stack); process.exitCode = 1 })
