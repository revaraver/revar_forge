'use strict'
const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const { once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const nodeTest = require('node:test')
const { promisify } = require('node:util')

const plugin = path.resolve(process.env.TEST_PLUGIN || path.join(__dirname, '../plugins/local-comfyui'))
const test = process.env.TEST_PLUGIN || fs.existsSync(plugin) ? nodeTest : nodeTest.skip
const start = promisify(execFile)
const outputFile = (filename, subfolder = '') => ({ filename, subfolder, type: 'output' })
const contents = file => fs.readFileSync(file, 'utf8')

async function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge 收取 #')))
  const images = path.join(root, 'images')
  const history = new Map(), views = [], submissions = []
  const server = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1')
    if (pathname === '/object_info/SaveImageKJ') return res.end(JSON.stringify({
      SaveImageKJ: { output_node: true, input: { required: { output_folder: ['STRING'] } } }
    }))
    if (pathname === '/prompt') {
      let body = ''
      req.setEncoding('utf8').on('data', chunk => { body += chunk }).on('end', () => {
        const submitted = JSON.parse(body)
        submissions.push(submitted)
        const id = 'direct-' + submissions.length
        history.set(id, { prompt: [0, id, submitted.prompt, submitted.extra_data], status: { status_str: 'success' }, outputs: {} })
        res.end(JSON.stringify({ prompt_id: id }))
      })
      return
    }
    if (pathname.startsWith('/history/')) {
      const id = pathname.slice('/history/'.length)
      return res.end(JSON.stringify({ [id]: history.get(id) }))
    }
    if (pathname === '/view') {
      const file = Object.fromEntries(searchParams)
      views.push(file)
      if (file.filename === 'fail.png') return res.writeHead(500).end()
      if (file.filename === 'empty-response.png') return res.end()
      res.write('via /view ')
      return res.end(file.subfolder + '/' + file.filename)
    }
    res.writeHead(404).end()
  })
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6 })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  fs.mkdirSync(images)
  function job(id, files, session = 'a', status_str = 'success') {
    const forge_session = createHash('sha256').update(session).digest('hex')
    history.set(id, { prompt: [1, id, {}, { forge_session, forge_workflow: 'test' }],
      status: { status_str }, outputs: { 1: { images: files } } })
  }
  async function collect(prompt_id, { name = 'comfy_collect', save = true, session = 'a', error, workflow } = {}) {
    const child = start(process.execPath, [path.join(plugin, 'main.mjs')], {
      cwd: root, windowsHide: true, timeout: 10000, encoding: 'utf8',
      env: {
        HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root, PATH: path.dirname(process.execPath),
        SystemRoot: process.env.SystemRoot || '', COMFY_SESSION_ID: session, COMFY_WORKSPACE: root,
        FORGE_COMFY_DATA_DIR: path.join(root, 'data'), FORGE_COMFY_GUARD: '0', FORGE_PLUGIN_WORK_DIR: root,
        FORGE_IMAGE_DIR: images, FORGE_COMFY_ROOT: root, FORGE_COMFY_PORT: String(server.address().port)
      }
    })
    child.child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: workflow ? 'comfy_run_raw_workflow' : name, arguments: workflow ? { workflow } : { prompt_id, save }
    } }) + '\n')
    const { stdout, stderr } = await child
    const reply = JSON.parse(stdout)
    assert.ok(reply.result, stdout + stderr)
    const text = reply.result.content[0].text
    if (error) {
      assert.equal(reply.result.isError, true, text)
      assert.match(text, error)
      return
    }
    assert.ok(!reply.result.isError, text)
    return workflow ? JSON.parse(text).prompt_id : JSON.parse(text).files
  }
  const savedImages = () => fs.readdirSync(images, { recursive: true })
    .filter(name => name.endsWith('.png')).map(name => path.join(images, name)).sort()
  return { root, images, job, collect, views, savedImages, submissions }
}

test('原始工作流多个保存节点直接写成品，批次不漏图，查询、重收和改名不创建副本', async t => {
  const { root, images, collect, views, savedImages, submissions } = await fixture(t)
  const workflow = {
    1: { class_type:'EmptyImage', inputs:{ width:64, height:64, batch_size:2, color:0 } },
    2: { class_type:'SaveImage', inputs:{ images:['1',0], filename_prefix:'local_comfy/anima' } },
    3: { class_type:'SaveImage', inputs:{ images:['2',0], filename_prefix:'local_comfy/krea2' } }
  }
  const id = await collect(null, { workflow })
  const { prompt } = submissions[0]
  const expected = []
  for (const node of [prompt[2],prompt[3]]) {
    assert.equal(node.class_type, 'SaveImageKJ')
    assert.deepEqual(node.inputs.images, ['1',0])
    const { output_folder:dir, filename_prefix:prefix } = node.inputs
    assert.equal(path.dirname(dir),images)
    assert.match(path.basename(dir), /^\d{4}-\d{2}-\d{2}$/)
    assert.doesNotMatch(prefix, /[\\/]/)
    for (const n of ['00001','00002']) {
      const file = path.join(dir, `${prefix}_${n}_.png`)
      fs.writeFileSync(file, n, { flag:'wx' })
      expected.push(file)
    }
  }
  const first = await collect(id, { name:'comfy_wait', save:false })
  assert.deepEqual(first.map(f => f.path), expected)
  assert.deepEqual(await collect(id), first)
  const moved = path.join(images, '改名了.png')
  fs.renameSync(expected[0],moved)
  expected[0] = moved
  assert.deepEqual((await collect(id)).map(f => f.path), expected)
  assert.deepEqual(savedImages(), expected.sort())
  assert.deepEqual(views, [])
  assert.equal(fs.existsSync(path.join(root,'ComfyUI','output')), false)
  await collect(id, { session:'b', error:/其他会话/ })
})

test('wait 保存后跨进程收取复用成品，重复引用只下载一次，重命名后返回新路径', async t => {
  const { images, job, collect, views, savedImages } = await fixture(t)
  const file = outputFile('原图 #1.png', '素材/一组')
  job('picture', [file, file])
  const first = await collect('picture', { name: 'comfy_wait' })
  const saved = first[0].path
  assert.deepEqual(first.map(f => f.path), [saved, saved])
  assert.deepEqual(savedImages(), [saved])
  assert.equal(contents(saved), 'via /view 素材/一组/原图 #1.png')
  assert.deepEqual(await collect('picture'), first)
  const moved = path.join(images, '精选', '雪景', '改名.png')
  fs.mkdirSync(path.dirname(moved), { recursive: true })
  fs.renameSync(saved, moved)
  fs.writeFileSync(saved, 'replacement')
  assert.deepEqual((await collect('picture')).map(f => f.path), [moved, moved])
  assert.deepEqual(savedImages(), [saved, moved].sort())
  assert.equal(contents(saved), 'replacement')
  assert.deepEqual(views, [file])
})

test('同名文件按来源目录和任务复用，其他会话不能借用路径', async t => {
  const { job, collect, views, savedImages } = await fixture(t)
  const a = outputFile('same.png', 'a'), b = outputFile('same.png', 'b')
  job('one', [a])
  job('two', [b])
  const [first] = await collect('one')
  const [second] = await collect('two')
  assert.notEqual(first.path, second.path)
  assert.equal(contents(first.path), 'via /view a/same.png')
  assert.equal(contents(second.path), 'via /view b/same.png')
  job('one', [b, a])
  const [extra, prior] = await collect('one')
  assert.equal(prior.path, first.path)
  assert.notEqual(extra.path, second.path)
  assert.equal(contents(extra.path), 'via /view b/same.png')
  await collect('one', { session: 'b', error: /其他会话/ })
  job('one', [a], 'b')
  const [other] = await collect('one', { session: 'b' })
  assert.notEqual(other.path, first.path)
  assert.equal(savedImages().length, 4)
  assert.deepEqual(views, [a, b, b, a])
})

test('查询和失败状态不下载，部分重收遇 HTTP 失败和空响应时只回滚本批新增文件', async t => {
  const { job, collect, views, savedImages } = await fixture(t)
  const old = outputFile('saved.png'), fresh = outputFile('fresh.png')
  job('error', [old], 'a', 'error')
  job('partial', [old])
  assert.equal((await collect('error'))[0].path, undefined)
  assert.equal((await collect('partial', { save: false }))[0].path, undefined)
  assert.deepEqual(savedImages(), [])
  assert.deepEqual(views, [])
  const [saved] = await collect('partial')
  for (const [name, error] of [['fail.png', /HTTP 500/], ['empty-response.png', /空文件/]]) {
    job('partial', [old, fresh, outputFile(name)])
    await collect('partial', { error })
    assert.deepEqual(savedImages(), [saved.path])
    assert.equal(contents(saved.path), 'via /view /saved.png')
    assert.deepEqual(views.splice(1), [fresh, outputFile(name)])
  }
})
