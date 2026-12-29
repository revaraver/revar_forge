// node backend/attachment-ui-smoke.cjs [--installed] — hidden desktop, real OMP, loopback vision model.
// --installed uses the distribution under revar_forge with a private SQLite profile.
'use strict'
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), assert = require('node:assert/strict')
const { once } = require('node:events'), { execFileSync } = require('node:child_process')
const { profile, respond, text } = require('./fuse-smoke.cjs')

const installed = process.argv.includes('--installed')
const dropCaption = '对照视频和原图，描述画面。'

const marker = 'FORGE_TXT_CONTENT_72e5bc', answer = 'ATTACHMENT_RECEIVED_6471'
// profile() clears FORGE_* before launching the isolated desktop.
const captureDir = process.env.FORGE_ATTACHMENT_CAPTURE && path.resolve(process.env.FORGE_ATTACHMENT_CAPTURE)
function fixtures(cwd) {
  const media = path.join(cwd, '参考 素材 ' + 'long_directory_'.repeat(4))
  fs.mkdirSync(media)
  const image = path.join(media, '照片 原图 (1).png'), video = path.join(media, '片段 样例 (2).mp4')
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

async function checkVideoRequest(page, { body, urls }, video) {
  assert(body.includes(`视频引用\n${video}`) && !body.includes(`@"${video}"`), 'Expected a direct video reference')
  assert(body.includes('Preview grid: 6 frames (3x2)'), 'Missing six-frame video preview')
  assert.equal(urls.length, 2, 'Expected a still image and a video contact sheet')
  const sizes = await imageSizes(page, urls)
  // OMP may resample small images to the provider's minimum resolution.
  assert(sizes.some(([w, h]) => w >= 64 && 3 * w === 2 * h), `Missing portrait fixture: ${JSON.stringify(sizes)}`)
  assert(sizes.some(([w, h]) => w >= 3 * 160 && h >= 2 * 90 && w > h), `Missing contact sheet: ${JSON.stringify(sizes)}`)
}

async function checkStorage(page, video, original, wav) {
  const runtime = installed ? path.join(process.env.FORGE_DATA, 'runtime') : path.join(process.env.PI_CODING_AGENT_DIR, 'sessions')
  const encoded = original.toString('base64'), encodedWav = wav.toString('base64')
  function checkFile(name, bytes) {
    assert.doesNotMatch(name, /\.mp4$/i, `Unexpected video sidecar: ${name}`)
    assert(!bytes.includes(original) && !bytes.includes(encoded), `Original video embedded in ${name}`)
    assert(!bytes.includes(wav) && !bytes.includes(encodedWav), `Audio copied into ${name}`)
  }
  let foundTurn = false
  for (const entry of fs.readdirSync(runtime, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name), bytes = fs.readFileSync(file)
    checkFile(file, bytes)
    if (file.endsWith('.jsonl') && bytes.includes(dropCaption)) foundTurn = true
  }
  assert(foundTurn, 'Dropped media turn missing from the runtime journal')
  if (!installed) return

  const status = await page.evaluate(() => window.forge.call('refreshConversationStorage'))
  assert.equal(status.mode, 'sqlite', status.error)
  assert.equal(status.primary, true)
  assert.equal(status.pending, 0, status.error)
  assert.equal(status.file, path.join(process.env.FORGE_DATA, 'conversations.sqlite'))
  const db = new (require('node:sqlite').DatabaseSync)(status.file, { readOnly: true })
  try {
    // Compare logical files, including extensionless blobs and data inside compressed journals.
    db.exec('BEGIN')
    const read = require('./conversation-store.cjs').rangeReader(db)
    let saved
    for (const row of db.prepare('SELECT id, name, size, sid FROM files').iterate()) {
      const bytes = read(row.id, 0, row.size)
      checkFile(row.name, bytes)
      if (row.sid && bytes.includes(dropCaption)) saved = bytes
    }
    assert(saved, 'Dropped media turn missing from SQLite')
    const { asMessage } = require('./history.cjs')
    const messages = saved.toString().trimEnd().split('\n').map(line => asMessage(JSON.parse(line))).filter(Boolean)
    const drop = messages.findLastIndex(m => m.role === 'user' && JSON.stringify(m.content).includes(dropCaption))
    assert(drop >= 0, 'Missing stored user prompt')
    const previews = messages.slice(drop + 1).filter(m => m.customType === 'forge-file-mention')
      .flatMap(row => row.details.files).filter(file => file.path === video)
    assert.equal(previews.length, 1, 'Expected a single video reference in the dropped turn')
    assert.equal(previews[0].video.sourcePath, video)
    assert(previews[0].video.preview?.data, 'Video preview missing from SQLite')
  } finally { db.close() }
}

async function exercise(page, cwd, files, loopback, projectId) {
  const { turns } = loopback
  const { image, second, jpg, video, audio, note } = files
  const nav = page.locator('.forge-nav')
  if (!installed) await nav.getByTitle('添加项目文件夹', { exact: true }).click()
  const group = installed ? nav.locator(`.on-group[data-project-id="${projectId}"]`)
    : nav.locator('.on-group').filter({ has: page.getByTitle(cwd, { exact: true }) })
  await group.hover()
  await group.getByTitle(installed ? '新建 Forge 对话' : '新建 OMP 对话', { exact: true }).click()
  const editor = page.locator('.primary-view .oc-compose textarea:not([readonly]):enabled')
  const cards = page.locator('.primary-view .oc-attachments > span')
  const card = file => cards.filter({ hasText: path.basename(file) })
  const paste = (value, items = []) => transfer('paste', value, items)
  async function transfer(type, value, items) {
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
    const { accepted, paths } = await editor.evaluate((field, { type, value, input, items }) => {
      const dataTransfer = new DataTransfer()
      if (value) dataTransfer.setData('text/plain', value)
      let index = 0
      for (const item of items) {
        dataTransfer.items.add(typeof item === 'string' ? input.files[index++] :
          new File([new Uint8Array(item.bytes)], item.name, { type: item.mimeType }))
      }
      input?.remove()
      const options = { dataTransfer, bubbles: true, cancelable: true }
      if (type === 'drop') field.dispatchEvent(new DragEvent('dragover', options))
      const event = type === 'drop' ? new DragEvent(type, options) : new ClipboardEvent(type, { ...options, clipboardData: dataTransfer })
      const paths = Array.from(dataTransfer.files, file => window.forge.filePath(file))
      return { accepted: field.dispatchEvent(event), paths }
    }, { type, value, input, items })
    await input?.dispose()
    assert.deepEqual(paths, items.map(item => typeof item === 'string' ? item : ''), `Unexpected ${type} file origins`)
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
    assert.equal(await cards.getByRole('button', { name: /放大查看/ }).count(), 0)
    assert.equal(await editor.inputValue(), '', 'Media paths leaked into the text draft')
  }
  const lightbox = page.getByRole('dialog', { name: '图片预览', exact: true })
  async function checkLightbox(item, close, { name, keyboard, capture } = {}) {
    const before = turns.length, text = await editor.inputValue()
    const thumbnail = item.locator('img')
    const measure = async img => {
      await img.decode()
      return { src: img.src, width: img.width, height: img.height }
    }
    const small = await thumbnail.evaluate(measure)
    if (keyboard) await item.getByRole('button', { name: /放大查看/ }).press('Enter')
    else if (name) await item.getByText(name, { exact: true }).click()
    else await thumbnail.click()
    const full = lightbox.locator('img')
    const large = await full.evaluate(measure)
    assert.equal(large.src, small.src, 'Preview opened a different attachment')
    assert(large.width > small.width && large.height > small.height, 'Draft image did not enlarge')
    if (capture && captureDir) {
      fs.mkdirSync(captureDir, { recursive: true })
      await page.screenshot({ path: path.join(captureDir, 'draft-preview.png') })
    }
    await full.click()
    assert(await lightbox.isVisible(), 'Clicking the image dismissed the preview')
    if (close === 'Escape') await page.keyboard.press('Escape')
    else if (close === 'backdrop') await lightbox.click({ position: { x: 8, y: 80 } })
    else await lightbox.getByRole('button', { name: '关闭图片预览' }).click()
    await lightbox.waitFor({ state: 'detached' })
    assert.equal(await editor.inputValue(), text, 'Preview changed the draft text')
    assert.equal(turns.length, before, 'Preview sent a prompt')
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
  await checkLightbox(card(image), 'button')

  await editor.fill('请检查附件 @说明')
  await page.getByRole('listbox', { name: '插入引用' }).getByRole('option').filter({ hasText: path.basename(note) }).click()
  assert.equal((await editor.inputValue()).trim(), `请检查附件 @"${note}"`)
  const first = await send(1)
  assert(first.body.includes(note) && first.body.includes(marker), 'Missing contents of the @ file')
  assert(first.body.includes(audio) && first.body.includes('audio/wav') && first.body.includes('pcm_s16le'), 'Missing WAV metadata')
  await checkVideoRequest(page, first, video)
  async function checkGallery(row) {
    const media = row.locator('.oc-user-media')
    const still = media.getByTitle(image, { exact: true }).locator('img')
    const grid = media.locator('.oc-user-video button.oc-image img')
    await still.waitFor()
    await grid.waitFor()
    assert.equal(await grid.evaluate(img => img.closest('button').title), video)
    await media.locator('.oc-user-video').getByText(path.basename(video), { exact: true }).waitFor()
    const measure = async img => { await img.decode(); return img.naturalWidth / img.naturalHeight }
    assert(Math.abs(await still.evaluate(measure) - 2 / 3) < 0.02, 'Missing portrait thumbnail')
    assert(await grid.evaluate(measure) > 1, 'Expected a landscape video grid')
    assert.equal(await row.locator('img').count(), 2, 'Unexpected duplicate thumbnail')
    const body = await row.locator('.oc-body').textContent()
    for (const text of [image, video, '视频引用']) assert(!body.includes(text), `Visible auto-generated reference: ${text}`)
  }
  async function checkHistory() {
    const mentions = page.locator('.primary-view .oc-mention-files')
    for (const file of [audio, note]) await mentions.getByText(path.basename(file), { exact: true }).waitFor({timeout:4000})
    await checkGallery(page.locator('.primary-view .oc-user'))
    assert.equal(await mentions.locator('img').count(), 0, 'Media duplicated in file mentions')
    assert.equal(await mentions.getByText(path.basename(video), { exact: true }).count(), 0)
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

  // Screenshots commonly share one synthetic filename, without any on-disk path.
  const sameName = { ...bitmap, bytes: Array.from(fs.readFileSync(second)) }
  const draftText = '预览两张同名截图'
  await editor.fill(draftText)
  await paste('', [sameName, bitmap])
  const previews = card(bitmap.name).locator('img')
  await previews.nth(1).waitFor()
  await checkLightbox(cards.first(), 'backdrop', { name: bitmap.name })
  await page.reload()
  await editor.waitFor()
  await previews.nth(1).waitFor()
  assert.equal(await editor.inputValue(), draftText)
  assert.deepEqual(await previews.evaluateAll(images => images.map(img => img.src)),
    [sameName, bitmap].map(item => `data:image/png;base64,${Buffer.from(item.bytes).toString('base64')}`))
  await checkLightbox(cards.nth(1), 'button', { capture: true })
  await cards.first().getByTitle('移除附件', { exact: true }).click()
  assert.equal(await cards.count(), 1)
  assert.equal(await previews.getAttribute('src'), `data:image/png;base64,${Buffer.from(bitmap.bytes).toString('base64')}`)
  await checkLightbox(cards, 'Escape', { keyboard: true })
  await editor.fill('')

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
  async function reopenAtLatest(n) {
    await page.reload({ timeout: 10000 })
    await editor.waitFor()
    // An unfocused window can reopen at the first unread reply. The virtual
    // timeline mounts the last turn only after navigating back to the bottom.
    const chat = page.locator('.primary-view')
    const bottom = chat.getByTitle('回到底部', { exact: true })
    if (await bottom.isVisible()) await bottom.click()
    await chat.locator('.oc-assistant').filter({ hasText: answer + n }).waitFor()
  }
  await reopenAtLatest(11)
  await checkImageMessage(lastPicture, [jpg], '')

  const caption = '请查看排队的方图', edited = '请检查方图的颜色'
  const queued = await whileBusy('图片排队', async () => {
    await pasteImages([second], caption)
    await transfer('drop', '', [image])
    await checkPreview(card(image), image)
    const row = await enqueueImage('Enter', `${caption}\n\n@"${image}"`)
    await row.getByTitle('从队列撤回并编辑', { exact: true }).click()
    await row.waitFor({ state: 'detached' })
    await page.locator('.primary-view .oc-edit-banner').waitFor()
    assert.equal(await editor.inputValue(), caption)
    assert.equal(await cards.count(), 2)
    await checkPreview(card(image), image)
    await checkLightbox(card(image), 'button')
    await card(image).getByTitle('移除附件', { exact: true }).click()
    await checkPreview(cards, second)
    await checkLightbox(cards, 'Escape')
    assert(await stop.isVisible(), 'Closing the preview interrupted the held turn')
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

  // Drag actual disk-backed File objects together, without toggling attachment modes.
  page.setDefaultTimeout(17000)
  const original = fs.readFileSync(video)
  await editor.fill(dropCaption)
  await transfer('drop', '', [video, image])
  for (const file of [video, image]) {
    await card(file).getByTitle('仅发送路径', { exact: true }).waitFor()
    assert.equal(await card(file).getAttribute('title'), file)
  }
  assert.equal(await cards.count(), 2)
  assert.equal(await editor.inputValue(), dropCaption)
  await checkPreview(card(image), image)
  const dropped = await send(16)
  assert(dropped.body.includes(dropCaption))
  await checkVideoRequest(page, dropped, video)
  const message = users.filter({ hasText: dropCaption })
  async function checkDropped() {
    await checkGallery(message)
    assert.equal(await message.locator('.oc-body').textContent(), dropCaption)
    assert.equal(await cards.count(), 0)
    assert.equal(await editor.inputValue(), '')
  }
  await checkDropped()
  // Release flushes the final journal. Hide only the synthetic fixture before reopening history.
  const workers = await page.evaluate(() => window.forge.call('workers'))
  assert.equal(workers.length, 1)
  await page.evaluate(id => window.forge.call('release', { id }), workers[0].id)
  await checkStorage(page, video, original, fs.readFileSync(audio))
  fs.renameSync(video, video + '.offline')
  await reopenAtLatest(16)
  await checkDropped()
  assert.equal(turns.length, 16, 'Reopening history sent another request')
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-attachment-'))
  const cwd = path.join(base, 'project'), dataDir = path.join(base, 'data')
  const loopback = { turns: [], hold: null }
  let app, page, daemon, projectId, isolated = false, failure
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    try {
      req.setEncoding('utf8')
      let input = ''
      for await (const chunk of req) input += chunk
      const body = JSON.parse(input)
      if (!body.tools?.length) return respond(res, body, text('Offline title'))
      assert.equal(body.model, 'demo-root')
      assert(loopback.turns.length < 16, 'Unexpected extra prompt')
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
    Object.assign(process.env, { HOME: base, USERPROFILE: base, APPDATA: base, LOCALAPPDATA: base })
    const { privateProfile, openDaemon } = require('./empty-chat-smoke.cjs')
    const setup = installed ? privateProfile : profile
    setup(base, cwd, dataDir, server.address().port)
    Object.assign(process.env, { TEMP: base, TMP: base, TMPDIR: base, HERMES_HOME: path.join(base, 'hermes-home'),
      OMP_DAEMON_DIR: path.join(base, 'daemon'), HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1,localhost' })
    const agent = installed ? path.join(base, 'home', '.omp', 'agent') : process.env.PI_CODING_AGENT_DIR
    if (!installed) {
      const file = path.join(agent, 'config.yml'), config = JSON.parse(fs.readFileSync(file, 'utf8'))
      config.models = { offline: true }
      config.advisor = { enabled: false }
      fs.writeFileSync(file, JSON.stringify(config))
    }
    const config = path.join(agent, 'models.yml')
    const models = JSON.parse(fs.readFileSync(config, 'utf8'))
    for (const model of models.providers['demo-local'].models) model.input = ['text', 'image']
    fs.writeFileSync(config, JSON.stringify(models))
    fs.writeFileSync(path.join(dataDir, 'desktop-options.json'), JSON.stringify({ acceleration: false, tray: false, bell: 'off' }))
    const files = fixtures(cwd)
    if (installed) {
      daemon = await openDaemon(dataDir, () => {})
      await daemon.call('titleSettings', { enabled: false, model: 'demo-local/demo-root' })
      await daemon.call('scopeUpdate', { scope: 'global', patch: { model: { provider: 'demo-local', id: 'demo-root' } } })
      projectId = (await daemon.call('projectEdit', { action: 'create', name: '附件测试', cwd })).projectId
    }
    app = await require('./smoke-launch.cjs')({ entry: __filename })
    page = await app.firstWindow()
    page.setDefaultTimeout(17000)
    page.on('pageerror', error => { failure ??= error })
    const info = await page.evaluate(() => window.forge.call('info'))
    assert.equal(info.dataDir, dataDir)
    assert.equal(info.home, base)
    if (installed) assert.equal(info.privateAgent, agent)
    isolated = true
    await app.evaluate(({ dialog }, { cwd, audio }) => {
      dialog.showOpenDialog = async (...args) => {
        const { properties } = args.at(-1)
        if (properties.includes('openDirectory')) return { canceled: false, filePaths: [cwd] }
        if (properties.includes('openFile')) return { canceled: false, filePaths: [audio] }
        throw Error('Unexpected picker')
      }
    }, { cwd, audio: files.audio })
    await exercise(page, cwd, files, loopback, projectId)
    if (failure) throw failure
  } catch (error) {
    throw failure || error
  } finally {
    if (!daemon && isolated && !page.isClosed()) await page.evaluate(() => window.forge.call('shutdown')).catch(() => {})
    if (app) await app.close().catch(() => {})
    try { await daemon?.close() } finally {
      process.chdir(original)
      server.close()
      server.closeAllConnections()
      await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 160 })
    }
  }
}
if (process.versions.electron) {
  const releaseRoot = process.env.FORGE_UPDATE_SMOKE_ROOT
  require('./smoke-host.cjs').start(releaseRoot ? { release: true, releaseRoot } : {})
} else test().then(() => {
  console.log(`Attachment UI OK: draft previews, same-name screenshots, mixed video/image drop, restored thumbnails without the source, no original in runtime${installed ? ' or SQLite' : ''}, clipboard, queue, @ file, WAV, picker and path-only conversion`)
  process.exit(0)
}, error => { console.error(String(error.stack || error).slice(0, 1800)); process.exit(1) })
