// node backend/attachment-ui-smoke.cjs — hidden desktop, real OMP, loopback vision model.
'use strict'
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), assert = require('node:assert/strict')
const { once } = require('node:events'), { execFileSync } = require('node:child_process')
const launchDesktop = require('./smoke-launch.cjs'), { profile, respond, text } = require('./fuse-smoke.cjs')

const marker = 'FORGE_TXT_CONTENT_72e5bc', answer = 'ATTACHMENT_RECEIVED_6471'
// profile() clears FORGE_* before launching the isolated desktop.
const captureDir = process.env.FORGE_ATTACHMENT_CAPTURE && path.resolve(process.env.FORGE_ATTACHMENT_CAPTURE)
function fixtures(cwd) {
  const image = path.join(cwd, '照片 原图 (1).png'), video = path.join(cwd, '片段 样例 (2).mp4')
  const audio = path.join(cwd, '声音 样例 (3).wav'), note = path.join(cwd, '说明 文档 (4).txt')
  const second = path.join(cwd, '照片 方图 (6).png'), jpg = path.join(cwd, '微信 横图 (7).jpg')
  execFileSync('ffmpeg', [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=64x96:rate=1:duration=1',
    '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=6:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-f', 'lavfi', '-i', 'color=red:size=96x96:duration=1',
    '-f', 'lavfi', '-i', 'color=blue:size=128x64:duration=1',
    '-map', '0:v', '-frames:v', '1', '-threads', '1', '-update', '1', image,
    '-map', '3:v', '-frames:v', '1', '-threads', '1', '-update', '1', second,
    '-map', '4:v', '-frames:v', '1', '-threads', '1', '-update', '1', jpg,
    '-map', '1:v', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', video,
    '-map', '2:a', '-c:a', 'pcm_s16le', audio,
  ], { windowsHide: true, timeout: 10000, maxBuffer: 16384 })
  fs.writeFileSync(note, `附件内容校验 ${marker}\n`)
  return { image, second, jpg, video, audio, note }
}

function userTurn(messages) {
  // Later requests also carry earlier turns' media in their history.
  const turn = messages.slice(messages.findLastIndex(m => m.role === 'assistant') + 1)
  const parts = turn.filter(m => m.role === 'user').flatMap(m => m.content)
  const body = parts.map(p => typeof p === 'string' ? p : p.text).join('\n')
  const urls = parts.filter(p => p.type === 'image_url').map(p => p.image_url.url)
  return { body, urls }
}

async function imageSizes(page, urls) {
  assert(urls.every(url => url.startsWith('data:image/')), 'Expected embedded images')
  return page.evaluate(urls => Promise.all(urls.map(async url => {
    const img = new Image()
    img.src = url
    await img.decode()
    return [img.naturalWidth, img.naturalHeight]
  })), urls)
}

async function checkRequest(page, { body, urls }, { video, audio, note }) {
  assert(body.includes(note) && body.includes(marker), 'Missing contents of the @ file')
  assert(body.includes(video) && body.includes('Preview grid: 6 frames (3x2)'), 'Missing six-frame video preview')
  assert(body.includes(audio) && body.includes('audio/wav') && body.includes('pcm_s16le'), 'Missing WAV metadata')
  assert.equal(urls.length, 2, 'Expected a still image and a video contact sheet')
  const sizes = await imageSizes(page, urls)
  // OMP may resample small images to the provider's minimum resolution.
  assert(sizes.some(([w, h]) => w >= 64 && 3 * w === 2 * h), `Missing portrait fixture: ${JSON.stringify(sizes)}`)
  assert(sizes.some(([w, h]) => w >= 3 * 160 && h >= 2 * 90 && w > h), `Missing contact sheet: ${JSON.stringify(sizes)}`)
}

async function exercise(page, cwd, files, loopback) {
  const { turns } = loopback
  const { image, second, jpg, video, audio, note } = files
  const nav = page.locator('.forge-nav')
  await nav.getByTitle('添加项目文件夹', { exact: true }).click()
  const group = nav.locator('.on-group').filter({ has: page.getByTitle(cwd, { exact: true }) })
  await group.hover()
  await group.getByTitle('新建 OMP 对话', { exact: true }).click()
  const editor = page.locator('.primary-view .oc-compose textarea:not([readonly]):enabled')
  const cards = page.locator('.primary-view .oc-attachments > span')
  const card = file => cards.filter({ hasText: path.basename(file) })
  async function paste(value, items = []) {
    await editor.focus()
    // Keep native paths from the file input and interleave browser-only screenshots.
    const native = items.filter(item => typeof item === 'string')
    let input
    if (native.length) {
      input = await page.evaluateHandle(() => document.body.appendChild(Object.assign(document.createElement('input'), {
        type: 'file', multiple: true, hidden: true,
      })))
      await input.setInputFiles(native)
    }
    const { accepted, paths } = await editor.evaluate((field, { value, input, items }) => {
      const clipboardData = new DataTransfer()
      if (value) clipboardData.setData('text/plain', value)
      let index = 0
      for (const item of items) {
        clipboardData.items.add(typeof item === 'string' ? input.files[index++] :
          new File([new Uint8Array(item.bytes)], item.name, { type: item.mimeType }))
      }
      input?.remove()
      const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
      const paths = Array.from(event.clipboardData.files, file => window.forge.filePath(file))
      return { accepted: field.dispatchEvent(event), paths }
    }, { value, input, items })
    await input?.dispose()
    assert.deepEqual(paths, items.map(item => typeof item === 'string' ? item : ''), 'Unexpected clipboard file origins')
    // Chromium does not perform the default insertion for an untrusted paste event.
    if (accepted && value) await page.keyboard.insertText(value)
  }
  async function checkPathCards(paths) {
    for (const file of paths) {
      await card(file).getByText('仅路径', { exact: true }).waitFor()
      assert.equal(await card(file).getAttribute('title'), file)
    }
  }
  async function checkPathDraft(paths) {
    await editor.waitFor()
    await checkPathCards(paths)
    assert.equal(await cards.count(), paths.length)
    assert.equal(await cards.locator('img').count(), 0)
    assert.equal(await editor.inputValue(), '', 'Media paths leaked into the text draft')
  }
  const stop = page.locator('.primary-view .oc-compose .oc-stop')
  async function completed(n) {
    await page.locator('.primary-view .oc-assistant').filter({ hasText: answer + n }).waitFor()
    await stop.waitFor({ state: 'hidden' })
    assert.equal(turns.length, n)
    return turns[n - 1]
  }
  async function send(n) {
    await page.locator('.primary-view .oc-compose .oc-send').click()
    return completed(n)
  }
  await editor.waitFor()
  await paste(`"${image}" "${video}"\r\n"${audio}"`)
  await checkPathDraft([image, video, audio])
  await page.reload()
  await checkPathDraft([image, video, audio])
  for (const file of [image, video, audio]) {
    const pastedCard = card(file)
    await pastedCard.locator('button[title="作为媒体附件发送"]').click()
    await pastedCard.locator('button[title="仅发送路径"]').waitFor()
  }
  await card(image).locator('img').evaluate(img => img.decode())

  await editor.fill('请检查附件 @说明')
  await page.getByRole('listbox', { name: '插入引用' }).getByRole('option').filter({ hasText: path.basename(note) }).click()
  assert.equal((await editor.inputValue()).trim(), `请检查附件 @"${note}"`)
  await checkRequest(page, await send(1), files)
  async function checkHistory() {
    const mentions = page.locator('.primary-view .oc-mention-files')
    for (const file of [video, audio, note]) await mentions.getByText(path.basename(file), { exact: true }).waitFor({timeout:4000})
    assert.equal(await mentions.locator('img').count(), 1, 'Only the video preview should remain in file mentions')
    const media = page.locator('.primary-view .oc-user .oc-user-media')
    await media.getByTitle(image, { exact: true }).locator('img').evaluate(img => img.decode())
    assert.equal(await media.locator('img').count(), 1)
  }
  await checkHistory()
  await page.reload()
  await editor.waitFor()
  await checkHistory()
  await cards.first().waitFor({ state: 'detached' })
  assert.equal(await editor.inputValue(), '')

  for (const value of [`"${path.join(cwd, '不存在 (5).mp4')}"`, `请阅读 "${video}" 后回复`]) {
    await paste(value)
    await page.waitForFunction(value => document.querySelector('.primary-view .oc-compose textarea')?.value === value, value)
    await page.locator('.primary-view .oc-compose .oc-send:enabled').waitFor()
    await editor.press('Control+End')
    await page.keyboard.insertText('!')
    assert.equal(await editor.inputValue(), value + '!')
    assert.equal(await cards.count(), 0)
    await editor.fill('')
  }

  await editor.evaluate((field, video) => {
    const dataTransfer = new DataTransfer()
    dataTransfer.setData('application/x-forge-artifact', video)
    for (const type of ['dragover', 'drop']) field.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }))
  }, video)
  await card(video).waitFor()
  assert.equal(await card(video).getAttribute('title'), video)
  await page.getByTitle('添加文件或文件夹', { exact: true }).click()
  await page.getByRole('button', { name: '添加文件', exact: true }).click()
  await card(audio).waitFor()
  assert.equal(await card(audio).getAttribute('title'), audio)
  assert.equal(await cards.count(), 2)
  await paste('', [jpg])
  await card(jpg).locator('img').evaluate(img => img.decode())
  const pathOnly = [video, audio, jpg]
  for (const file of pathOnly) {
    await card(file).locator('button[title="仅发送路径"]').click()
  }
  await checkPathDraft(pathOnly)
  const { body, urls } = await send(2)
  for (const file of pathOnly) {
    assert(body.includes(file) && !body.includes(`@"${file}"`), `Expected a plain path for ${path.basename(file)}`)
  }
  assert.equal(urls.length, 0, 'Path-only turn included a preview')
  assert(!body.includes('Preview grid:') && !body.includes('audio/wav'), 'Path-only media was expanded')
  assert.equal(await cards.count(), 0)

  const quoted = `"${image}"\r\n"${second}"`
  const bitmap = { name: 'image.png', mimeType: 'image/png', bytes: Array.from(fs.readFileSync(image)) }
  const users = page.locator('.primary-view .oc-user'), user = users.last()
  async function sendPaths(n, value, items, expected) {
    await paste(value, items)
    await checkPathDraft(expected)
    const { body, urls } = await send(n)
    assert.equal(urls.length, 0, 'Pasted paths were sent as images')
    assert.equal(await user.locator('img').count(), 0)
    assert(!body.includes('Preview grid:') && !body.includes('audio/wav'), 'Pasted media paths were expanded')
    for (const text of [body, await user.locator('.oc-body').textContent()]) {
      assert(text.includes(expected.join('\n')), `Missing original pasted paths: ${text}`)
      assert(!text.includes('@"') && !expected.some(file => text.includes('@' + file)), 'Paste created an @ mention')
    }
  }
  // Reverse the file list so taking files instead of the quoted text cannot pass.
  await sendPaths(3, quoted, [second, image], [image, second])
  await sendPaths(4, quoted, [bitmap], [image, second])
  await sendPaths(5, jpg, [], [jpg])
  await sendPaths(6, '', [video, audio], [video, audio])

  await paste('', [bitmap])
  const preview = card(bitmap.name).locator('img')
  await preview.evaluate(img => img.decode())
  assert.equal(await preview.getAttribute('src'), `data:image/png;base64,${Buffer.from(bitmap.bytes).toString('base64')}`)
  assert.equal(await cards.count(), 1)
  assert.equal(await editor.inputValue(), '')

  // Distinct aspect ratios survive OMP resampling and catch duplicate payloads.
  const ratios = new Map([[jpg, 2], [image, 2 / 3], [second, 1], [bitmap, 2 / 3]])
  async function checkPreview(locator, item) {
    const ratio = await locator.locator('img').evaluate(async img => {
      await img.decode()
      return img.naturalWidth / img.naturalHeight
    })
    assert(Math.abs(ratio - ratios.get(item)) < 0.02, `Wrong preview for ${item.name || item}: ${ratio}`)
  }
  async function checkImageRequest({ body, urls }, images, expected) {
    // OMP can include reminders alongside the user text in the provider request.
    if (expected) assert(body.includes(expected), `Missing user text: ${body}`)
    if (!expected.includes('仅发送路径')) assert(!body.includes('仅发送路径'), `Images sent as paths: ${body}`)
    assert.doesNotMatch(body, /@"|[\\/][^"\r\n]*\.(?:png|jpe?g)\b/i, 'Clipboard image path reached the model')
    assert(!body.includes('Preview grid:') && !body.includes('audio/wav'), 'Mixed paste expanded path-only media')
    assert.equal(urls.length, images.length)
    const sizes = await imageSizes(page, urls)
    for (const item of images) {
      assert(sizes.some(([w, h]) => Math.abs(w / h - ratios.get(item)) < 0.02),
        `Missing ${item.name || item} in model request: ${JSON.stringify(sizes)}`)
    }
  }
  async function checkImageMessage(row, images, expected) {
    const media = row.locator('.oc-user-media').getByTitle('在页面内放大查看', { exact: true })
    for (const [i, item] of images.entries()) await checkPreview(media.nth(i), item)
    assert.equal(await row.locator('img').count(), images.length)
    const body = row.locator('.oc-body')
    assert.equal((await body.allTextContents()).join(''), expected)
    assert.equal(await body.isVisible(), !!expected, 'Unexpected text bubble for pasted images')
  }
  await checkImageRequest(await send(7), [bitmap], '')
  await checkImageMessage(user, [bitmap], '')

  async function pasteImages(items, caption) {
    const images = items.filter(item => ratios.has(item)), paths = items.filter(item => !ratios.has(item))
    if (caption) await editor.fill(caption)
    await paste('', items)
    await checkPathCards(paths)
    for (const item of images) {
      const draft = card(item.name || item)
      await checkPreview(draft, item)
      assert.equal(await draft.getAttribute('title'), item.name || item)
      if (item !== bitmap) await draft.getByTitle('仅发送路径', { exact: true }).waitFor()
    }
    assert.equal(await cards.count(), items.length)
    assert.equal(await cards.locator('img').count(), images.length)
    assert.equal(await editor.inputValue(), caption)
    return { images, paths }
  }
  async function sendImages(n, items, caption = '') {
    const { images, paths } = await pasteImages(items, caption)
    const capture = images.length === 3 && captureDir
    if (capture) {
      fs.mkdirSync(capture, { recursive: true })
      await page.locator('.primary-view .oc-attachments').screenshot({ path: path.join(capture, 'draft.png') })
    }

    const expected = [caption, paths.length && `仅发送路径\n${paths.join('\n')}`].filter(Boolean).join('\n\n')
    await checkImageRequest(await send(n), images, expected)
    await checkImageMessage(user, images, expected)
    if (capture) await user.screenshot({ path: path.join(capture, 'sent.png') })
  }
  await sendImages(8, [jpg, image, second], '请对比微信复制的三张照片')
  await sendImages(9, [jpg, video, bitmap, audio])

  // Keep a real OMP turn streaming until the native queue has accepted the next prompt.
  page.setDefaultTimeout(6000)
  const rows = page.locator('.primary-view .oc-queue > div')
  async function whileBusy(label, enqueue) {
    const n = turns.length + 2
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    await editor.fill(`等待${label}`)
    loopback.hold = { started, release }
    let timer
    try {
      await editor.press('Enter')
      timer = setTimeout(() => started.reject(Error(`No loopback request before ${label}`)), 6000)
      await started.promise
      await stop.waitFor()
      await enqueue()
      assert.equal(turns.length, n - 1, 'Queued prompt bypassed the held turn')
    } finally {
      clearTimeout(timer)
      loopback.hold = null
      release.resolve()
    }
    const request = await completed(n)
    await rows.first().waitFor({ state: 'detached' })
    return request
  }
  async function enqueueImage(key, caption) {
    await page.locator('.primary-view .oc-compose .oc-send:enabled').waitFor()
    await editor.press(key)
    const type = key === 'Alt+Enter' ? '引导' : '排队'
    const row = rows.filter({ has: page.getByText(type, { exact: true }) })
    await row.waitFor()
    assert.equal(await row.locator('span').textContent(), caption || '图片附件')
    assert.equal(await editor.inputValue(), '')
    assert.equal(await cards.count(), 0)
    return row
  }
  const steered = await whileBusy('图片插话', async () => {
    await pasteImages([jpg], '')
    await enqueueImage('Alt+Enter', '')
  })
  await checkImageRequest(steered, [jpg], '')
  const lastPicture = users.filter({ has: page.locator('.oc-user-media') }).last()
  await checkImageMessage(lastPicture, [jpg], '')
  if (captureDir) await lastPicture.screenshot({ path: path.join(captureDir, 'steer.png') })
  await page.reload({ timeout: 10000 })
  await editor.waitFor()
  await checkImageMessage(lastPicture, [jpg], '')

  const caption = '请查看排队的方图', edited = '请检查方图的颜色'
  const queued = await whileBusy('图片排队', async () => {
    await pasteImages([second], caption)
    const row = await enqueueImage('Enter', caption)
    await row.getByTitle('从队列撤回并编辑', { exact: true }).click()
    await row.waitFor({ state: 'detached' })
    await page.locator('.primary-view .oc-edit-banner').waitFor()
    assert.equal(await editor.inputValue(), caption)
    assert.equal(await cards.count(), 1)
    await checkPreview(cards, second)
    await editor.fill(edited)
    await enqueueImage('Enter', edited)
  })
  assert(!queued.body.includes(caption), 'Withdrawn prompt reached the model')
  await checkImageRequest(queued, [second], edited)
  await checkImageMessage(users.filter({ hasText: edited }), [second], edited)
  assert.equal(await users.filter({ hasText: caption }).count(), 0, 'Withdrawn prompt appeared in history')

  const promoted = await whileBusy('纯图改为引导', async () => {
    await pasteImages([image], '')
    const row = await enqueueImage('Enter', '')
    await row.getByTitle('从队列撤回并编辑', { exact: true }).click()
    await page.locator('.primary-view .oc-edit-banner').waitFor()
    assert.equal(await editor.inputValue(), '')
    await checkPreview(cards, image)
    await enqueueImage('Enter', '')
    await editor.press('Alt+Enter')
    await rows.getByText('引导', { exact: true }).waitFor()
    assert.equal(await rows.locator('span').textContent(), '图片附件')
  })
  await checkImageRequest(promoted, [image], '')
  await checkImageMessage(lastPicture, [image], '')
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-attachment-'))
  const cwd = path.join(base, 'project'), dataDir = path.join(base, 'data')
  const loopback = { turns: [], hold: null }
  let app, page, isolated = false, failure
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    try {
      req.setEncoding('utf8')
      let input = ''
      for await (const chunk of req) input += chunk
      const body = JSON.parse(input)
      if (!body.tools?.length) return respond(res, body, text('Offline title'))
      assert.equal(body.model, 'demo-root')
      assert(loopback.turns.length < 15, 'Unexpected extra prompt')
      const n = loopback.turns.push(userTurn(body.messages))
      if (loopback.hold) {
        const { started, release } = loopback.hold
        loopback.hold = null
        started.resolve()
        await release.promise
      }
      respond(res, body, text(answer + n))
    } catch (error) { failure ??= error; res.writeHead(400).end() }
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    profile(base, cwd, dataDir, server.address().port)
    const config = path.join(process.env.PI_CODING_AGENT_DIR, 'models.yml')
    const models = JSON.parse(fs.readFileSync(config, 'utf8'))
    for (const model of models.providers['demo-local'].models) model.input = ['text', 'image']
    fs.writeFileSync(config, JSON.stringify(models))
    fs.writeFileSync(path.join(dataDir, 'desktop-options.json'), JSON.stringify({ acceleration: false, tray: false, bell: 'off' }))
    const files = fixtures(cwd)
    app = await launchDesktop({ env: { ...process.env, APPDATA: base, LOCALAPPDATA: base } })
    page = await app.firstWindow()
    page.setDefaultTimeout(17000)
    page.on('pageerror', error => { failure ??= error })
    assert.equal(await page.evaluate(async () => (await window.forge.call('info')).dataDir), dataDir)
    isolated = true
    await app.evaluate(({ dialog }, { cwd, audio }) => {
      dialog.showOpenDialog = async (...args) => {
        const { properties } = args.at(-1)
        if (properties.includes('openDirectory')) return { canceled: false, filePaths: [cwd] }
        if (properties.includes('openFile')) return { canceled: false, filePaths: [audio] }
        throw Error('Unexpected picker')
      }
    }, { cwd, audio: files.audio })
    await exercise(page, cwd, files, loopback)
    if (failure) throw failure
  } catch (error) {
    throw failure || error
  } finally {
    if (isolated && !page.isClosed()) await page.evaluate(() => window.forge.call('shutdown')).catch(() => {})
    if (app) await app.close().catch(() => {})
    process.chdir(original)
    server.close()
    server.closeAllConnections()
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 160 })
  }
}
test().then(() => {
  console.log('Attachment UI OK: clipboard paths, bitmap, three WeChat images, mixed media, Alt+Enter image steering, queue edit, reload, @ file, image, 6-frame grid, WAV, editable text, drop, picker and path-only conversion')
  process.exit(0)
}, error => { console.error(String(error.stack || error).slice(0, 1800)); process.exit(1) })
