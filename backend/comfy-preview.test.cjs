'use strict'
const assert = require('node:assert/strict')
const { execFileSync, fork } = require('node:child_process')
const { createHash } = require('node:crypto')
const { once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const nodeTest = require('node:test')

const plugin = path.resolve(process.env.TEST_PLUGIN || path.join(__dirname, '../plugins/local-comfyui'))
const test = process.env.TEST_PLUGIN || fs.existsSync(plugin) ? nodeTest : nodeTest.skip
const panel = path.join(plugin, 'sidecars/comfy_monitor/main.mjs')
const hash = id => createHash('sha256').update(id).digest('hex')
const outputFile = (filename, subfolder = '') => ({ filename, subfolder, type: 'output' })
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

async function monitor(t, junction = false) {
  assert.ok(fs.existsSync(panel), panel)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-comfy-preview-'))
  const data = path.join(root, 'plugin-data/local-comfyui')
  const comfy = path.join(root, 'Comfy UI')
  const output = path.join(comfy, 'ComfyUI/output')
  const workspace = path.join(root, 'work')
  const images = path.join(root, 'Images')
  const history = {}, views = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/queue') return res.end(JSON.stringify({ queue_running: [], queue_pending: [] }))
    if (url.pathname === '/history') return res.end(JSON.stringify(history))
    if (url.pathname === '/internal/logs/raw') return res.end('{"entries":[]}')
    if (url.pathname === '/view') {
      views.push(Object.fromEntries(url.searchParams))
      return res.end('via /view ' + url.searchParams.get('filename'))
    }
    res.writeHead(404).end()
  })
  let child, closed
  t.after(async () => {
    child?.kill()
    await closed
    if (server.listening) await new Promise(resolve => server.close(resolve))
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6 })
  })
  fs.mkdirSync(workspace)
  fs.mkdirSync(images)
  fs.mkdirSync(path.join(data, 'sessions'), { recursive: true })
  for (const session_id of ['a', 'b']) {
    fs.writeFileSync(path.join(data, 'sessions', hash(session_id) + '.json'), JSON.stringify({ session_id, workspace }))
  }
  if (junction) {
    const target = path.join(root, '真实输出')
    fs.mkdirSync(target)
    fs.mkdirSync(path.dirname(output), { recursive: true })
    fs.symlinkSync(target, output, 'junction')
  } else fs.mkdirSync(output, { recursive: true })

  // Keep real fetch and the SDK bridge. Intercept GPU probes, registry queries and desktop launches.
  const preload = path.join(root, 'isolate.cjs')
  fs.writeFileSync(preload, `
    const cp = require('node:child_process')
    const fetch = global.fetch
    global.fetch = async (url, options) => {
      if (new URL(url).origin !== 'http://127.0.0.1:' + process.env.FORGE_COMFY_PORT) throw Error('unexpected URL')
      return fetch(url, { ...options, redirect: 'error' })
    }
    cp.execFile = (file, args, options, done) => done(Error('unavailable'))
    cp.spawn = (file, args) => {
      require('node:fs').appendFileSync('launch.jsonl', JSON.stringify([file, args]) + '\\n')
      const child = new (require('node:events').EventEmitter)()
      child.unref = () => {}
      process.nextTick(() => child.emit('spawn'))
      return child
    }
    require('node:module').syncBuiltinESMExports()
  `)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const env = {
    HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root, PATH: path.dirname(process.execPath),
    SystemRoot: process.env.SystemRoot || '', COMFY_SESSION_ID: 'a', COMFY_WORKSPACE: workspace,
    FORGE_COMFY_DATA_DIR: data, FORGE_COMFY_GUARD: '0', FORGE_IMAGE_DIR: images,
    FORGE_COMFY_ROOT: comfy, FORGE_COMFY_PORT: String(server.address().port), FORGE_PLUGIN_WORK_DIR: workspace
  }
  function recordImage(id, session, file) {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { pathToFileURL } from 'node:url'
      const [modulePath, id, path] = process.argv.slice(1)
      const { record } = await import(pathToFileURL(modulePath))
      await record(id, 'success', [{ path, kind: 'image' }])
    `, path.join(plugin, 'records.mjs'), id, file], {
      cwd: root, windowsHide: true, env: { ...env, COMFY_SESSION_ID: session }
    })
  }
  child = fork(path.join(__dirname, 'panel-worker.mjs'), [panel], {
    cwd: root, windowsHide: true, serialization: 'advanced', execArgv: ['--require', preload],
    env: { ...env, FORGE_PANEL: 'local-comfyui/comfy_monitor' }
  })
  closed = once(child, 'close')
  const receive = async () => (await once(child, 'message', { signal: AbortSignal.timeout(6000) }))[0]
  const ready = await receive()
  assert.ok(ready.ready, ready.error)
  async function request(route, data, status = 200) {
    const result = receive()
    child.send({ id: 1, method: route === 'open' ? 'POST' : 'GET', path: '/api/' + route, data })
    const response = await result
    assert.equal(response.status, status, `${route} ${JSON.stringify(data)}: ${response.body}`)
    return response
  }
  async function sessionState(sessionId = 'a') {
    const state = JSON.parse((await request('state', { scope: 'session', sessionId })).body)
    assert.equal(state.comfy.online, true)
    assert.equal(state.scope_info.session_id, sessionId)
    assert.equal(state.gallery.total_count, state.gallery.items.length)
    return state
  }
  async function gallery(sessionId) {
    return (await sessionState(sessionId)).gallery.items
  }
  function job(id, session, files) {
    history[id] = { prompt: [1, id, {}, { forge_session: hash(session) }], status: { status_str: 'success' }, outputs: { 1: files } }
  }
  function local(file, bytes) {
    const target = path.join(output, file.subfolder, file.filename)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, bytes)
    return fs.realpathSync(target)
  }
  async function denied(file) {
    for (const route of ['media', 'prepare', 'open']) await request(route, { path: file, mode: 'file' }, 404)
  }
  async function media(file, mime, bytes) {
    const response = await request('media', { path: file })
    assert.equal(response.headers['content-type'], mime)
    assert.deepEqual(response.body, bytes)
  }
  const copies = () => fs.readdirSync(data, { recursive: true })
    .filter(name => /\.(png|mp4|wav|tmp)$/i.test(name)).map(name => path.join(data, name)).sort()
  return { root, output, data, workspace, images, recordImage, job, local, request, sessionState, gallery, denied, media, views, copies }
}

test('本机会话按画廊授权读原图和音视频，复制、打开与刷新不产生预览副本，收取后只展示正式文件', async t => {
  const { root, data, workspace, job, local, request, gallery, denied, media, views, copies } = await monitor(t)
  const image = outputFile('原图 #1.png', '测试/第一批')
  const video = outputFile('clip.mp4', '测试/第一批')
  const audio = outputFile('voice.wav')
  const other = outputFile('other.png', image.subfolder)
  const clip = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex')
  const voice = Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000', 'hex')
  const original = local(image, png)
  const movie = local(video, clip), sound = local(audio, voice)
  const second = local(other, Buffer.from('session b'))
  const unlisted = local(outputFile('unlisted.png', image.subfolder), png)
  job('picture', 'a', { images: [image] })
  job('av', 'a', { videos: [video], audio: [audio] })
  job('other', 'b', { images: [other] })
  await denied(original)
  const items = await gallery()
  assert.deepEqual(items.map(item => fs.realpathSync(item.path)).sort(), [original, movie, sound].sort())
  const picture = items.find(item => item.name === image.filename)
  const photo = picture.path
  assert.equal(picture.size_kb,Math.ceil(png.length / 1024))
  const videoPath = items.find(item => item.is_video).path
  const audioPath = items.find(item => item.is_audio).path
  await denied(unlisted)
  await denied(second)
  assert.equal(JSON.parse((await request('prepare', { path: photo })).body).ok, true)
  const copy = path.join(workspace, '复制.png')
  fs.copyFileSync(photo, copy)
  assert.deepEqual(fs.readFileSync(copy), png)
  await media(photo, 'image/png', png)
  await media(videoPath, 'video/mp4', clip)
  await media(audioPath, 'audio/wav', voice)
  for (const [mode, target] of [['file', original], ['dir', path.dirname(original)]]) {
    const opened = JSON.parse((await request('open', { path: photo, mode })).body)
    assert.equal(opened.ok, true)
    assert.equal(opened.path, target)
  }
  const b = await gallery('b')
  assert.deepEqual(b.map(item => fs.realpathSync(item.path)), [second])
  await denied(photo)
  await media(b[0].path, 'image/png', Buffer.from('session b'))
  assert.deepEqual((await gallery()).map(item => item.path).sort(), items.map(item => item.path).sort())
  await denied(b[0].path)
  await media(photo, 'image/png', png)

  // ComfyUI still reports the same prompt after Forge records a collected file.
  const saved = path.join(root, 'Images', '2026-12-31', '12-00-00_saved_01.png')
  fs.mkdirSync(path.dirname(saved), { recursive: true })
  fs.copyFileSync(original, saved)
  const row = { session_id: 'a', workspace, prompt_id: 'picture', status: 'success', output_paths: [saved] }
  fs.writeFileSync(path.join(data, 'history.jsonl'), JSON.stringify(row) + '\n')
  assert.deepEqual((await gallery()).map(item => item.path).sort(), [saved, videoPath, audioPath].sort())
  await denied(photo)
  await media(saved, 'image/png', png)
  assert.deepEqual(fs.readFileSync(original), png)
  const launches = fs.readFileSync(path.join(root, 'launch.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  const explorer = path.join(process.env.SystemRoot || '', 'explorer.exe')
  assert.deepEqual(launches, [[explorer, [original]], [explorer, [`/select,"${original}"`]]])
  assert.deepEqual(views, [])
  assert.deepEqual(copies(), [])
})

test('正式图片在首次查看前改名移入多级目录，画廊、历史和打开权限按会话跟随再次移动', async t => {
  const { root, images, recordImage, sessionState, request, media, denied } = await monitor(t)
  const original = path.join(images, '2026-12-31', '12-00-00_saved_01.png')
  const folder = path.join(images, '已整理', '冬日', '第一组')
  const moved = path.join(folder, '初雪 #1.png')
  const neighbor = path.join(folder, path.basename(original))
  const other = path.join(folder, '另一会话.png')
  fs.mkdirSync(path.dirname(original))
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(original, png)
  recordImage('picture', 'a', original)
  fs.renameSync(original, moved)
  fs.writeFileSync(neighbor, Buffer.alloc(png.length, 1))
  fs.writeFileSync(other, Buffer.alloc(png.length, 2))
  recordImage('other', 'b', other)

  async function checkPicture(file) {
    const { gallery, history } = await sessionState()
    assert.deepEqual(gallery.items.map(item => [item.name, item.path]), [[path.basename(file), file]])
    assert.deepEqual(history.map(row => [row.prompt_id, row.output_paths]), [['picture', [file]]])
    await media(file, 'image/png', png)
    const opened = JSON.parse((await request('open', { path: file, mode: 'file' })).body)
    assert.equal(opened.ok, true)
    assert.equal(opened.path, fs.realpathSync(file))
    await denied(original)
    await denied(neighbor)
    await denied(other)
  }
  await checkPicture(moved)
  const b = await sessionState('b')
  assert.deepEqual(b.gallery.items.map(item => item.path), [other])
  assert.deepEqual(b.history.map(row => row.output_paths), [[other]])
  await denied(moved)
  await denied(neighbor)

  const final = path.join(images, '精选', '雪景.png')
  fs.mkdirSync(path.dirname(final))
  fs.renameSync(moved, final)
  fs.writeFileSync(moved, 'replacement')
  await checkPicture(final)
  await denied(moved)
  const launches = fs.readFileSync(path.join(root, 'launch.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(launches.map(([, args]) => args), [[moved], [final]])
})

test('正式图片所在目录移出图片根后，原址 junction 不能保留或重新取得访问权限', async t => {
  const { images, recordImage, gallery, denied } = await monitor(t)
  const folder = path.join(images, '2026-12-31')
  const file = path.join(folder, '12-00-00_saved_01.png')
  fs.mkdirSync(folder)
  fs.writeFileSync(file, png)
  recordImage('picture', 'a', file)
  assert.deepEqual((await gallery()).map(item => item.path), [file])

  const outside = images + '-private'
  const escaped = path.join(outside, path.basename(file))
  fs.renameSync(folder, outside)
  fs.symlinkSync(outside, folder, 'junction')
  await denied(file)
  assert.deepEqual(await gallery(), [])
  await denied(file)
  await denied(escaped)
  assert.deepEqual(fs.readFileSync(escaped), png)
})

test('允许 output 根目录为 junction，缺失文件与子目录越界仅按需从 /view 各取一份', async t => {
  const { output, data, job, local, gallery, media, request, denied, views, copies } = await monitor(t, true)
  const image = outputFile('local.png', 'nested')
  const missing = outputFile('missing #1.png', '远端')
  const escaped = outputFile('escape.png', 'linked')
  const original = local(image, png)
  const outside = fs.realpathSync(output) + '-private'
  fs.mkdirSync(outside)
  const secret = path.join(outside, escaped.filename)
  fs.writeFileSync(secret, 'outside')
  fs.symlinkSync(outside, path.join(output, escaped.subfolder), 'junction')
  job('mixed', 'a', { images: [image, missing, escaped] })
  const items = await gallery()
  assert.equal(items.length, 3)
  const fileFor = file => items.find(item => item.name === file.filename).path
  assert.equal(fs.realpathSync(fileFor(image)), original)
  await media(fileFor(image), 'image/png', png)
  await denied(secret)
  await denied(path.join(output, escaped.subfolder, escaped.filename))
  assert.deepEqual(views, [])
  assert.deepEqual(copies(), [])
  for (const file of [missing, escaped]) {
    const target = fileFor(file)
    assert.ok(target.startsWith(data + path.sep), target)
    const expected = Buffer.from('via /view ' + file.filename)
    assert.equal(JSON.parse((await request('prepare', { path: target })).body).ok, true)
    assert.deepEqual(fs.readFileSync(target), expected)
    await media(target, 'image/png', expected)
  }
  const refreshed = await gallery()
  assert.deepEqual(refreshed.map(item => item.path).sort(), items.map(item => item.path).sort())
  for (const file of [missing, escaped]) await media(fileFor(file), 'image/png', Buffer.from('via /view ' + file.filename))
  assert.deepEqual(views, [missing, escaped])
  assert.deepEqual(copies(), [fileFor(missing), fileFor(escaped)].sort())
  assert.equal(fs.readFileSync(secret, 'utf8'), 'outside')
})

test('预览后输出目录被改指，旧路径失效，刷新后回退且不覆盖原件', async t => {
  const { root, output, job, local, gallery, media, denied, views } = await monitor(t)
  const file = outputFile('item.png', 'batch')
  const source = local(file, png)
  job('item', 'a', { images:[file] })
  const [stored] = await gallery()
  assert.equal(stored.path,source)
  const moved = path.join(root,'moved')
  fs.renameSync(path.dirname(source),moved)
  fs.symlinkSync(moved,path.join(output,'batch'),'junction')
  await denied(stored.path)
  const [fallback] = await gallery()
  await media(fallback.path,'image/png',Buffer.from('via /view item.png'))
  assert.deepEqual(views,[file])
  assert.deepEqual(fs.readFileSync(path.join(moved,file.filename)),png)
})

test('临时预览过期仅回收插件生成的缓存，保留旧版文件、原图和链接目标', async t => {
  const { data, local, gallery } = await monitor(t)
  const old = path.join(data,'preview',hash('a')), cache = path.join(data,'preview','temporary')
  const current = path.join(cache,hash('a'))
  const create = (dir,name,age) => {
    fs.mkdirSync(dir,{recursive:true})
    const file = path.join(dir,name)
    fs.writeFileSync(file,png)
    const time = new Date(Date.now()-age*3600000)
    fs.utimesSync(file,time,time)
    return file
  }
  const original = local(outputFile(hash('photo')+'.png'),png)
  const expired = create(current,hash('expired')+'.png',25)
  const kept = [original,create(old,hash('legacy')+'.png',25),create(current,hash('new')+'.png',1),create(current,'personal.png',25)]
  fs.symlinkSync(old,path.join(cache,hash('other')),'junction')
  const removed = new Promise((resolve,reject) => {
    const observer = fs.watch(current,()=>{ if (!fs.existsSync(expired)) resolve() })
    const timer = setTimeout(()=>reject(Error('过期预览未清理')),4000)
    t.after(()=>{ clearTimeout(timer); observer.close() })
  })
  await gallery()
  await removed
  for (const file of kept) assert.deepEqual(fs.readFileSync(file),png)
})
