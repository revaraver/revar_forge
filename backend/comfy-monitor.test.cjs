'use strict'
const nodeTest = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { fork } = require('node:child_process')
const { once } = require('node:events')
const { pathToFileURL } = require('node:url')
const plugin = path.resolve(process.env.TEST_PLUGIN || path.join(__dirname, '../plugins/local-comfyui'))
const test = process.env.TEST_PLUGIN || fs.existsSync(plugin) ? nodeTest : nodeTest.skip

test('本地配置只识别守卫端口的指定后台进程，启动脚本限定在安装目录', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-comfy-settings-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  t.mock.property(process, 'env', { ...process.env, FORGE_COMFY_GUARD: '1' })
  const module = path.join(root, 'local.mjs')
  fs.copyFileSync(path.join(plugin, 'local.mjs'), module)
  fs.mkdirSync(path.join(root, 'sidecars'))
  const settings = path.join(root, 'sidecars/comfy.local')
  fs.writeFileSync(settings, JSON.stringify({ backgroundProcess: 'worker.exe', launchScript: 'custom.cmd' }))
  const { backgroundRunning, comfyScript } = await import(pathToFileURL(module))
  const apps = () => ({ stdout: 'C:\\Applications\\Worker.EXE\r\n' })
  assert.equal(await backgroundRunning(8188, apps), true)
  assert.equal(await backgroundRunning(8188, () => ({ stdout: 'other-worker.exe' })), false)
  assert.equal(await backgroundRunning(8189, apps), null)
  fs.writeFileSync(path.join(root, 'run_nvidia_gpu.bat'), '')
  assert.equal(comfyScript(root), 'run_nvidia_gpu.bat')
  fs.writeFileSync(path.join(root, 'custom.cmd'), '')
  assert.equal(comfyScript(root), 'custom.cmd')
  fs.writeFileSync(settings, JSON.stringify({ launchScript: '../outside.cmd' }))
  const invalid = await import(pathToFileURL(module).href + '?invalid')
  assert.throws(() => invalid.comfyScript(root), /launchScript/)
})

// Use a disposable profile and the real SDK bridge. The preload blocks all network calls.
test('合并包离线显示会话历史，切换项目后不能再访问上一会话的媒体', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-comfy-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6 }))
  const panel = path.join(plugin, 'sidecars/comfy_monitor/main.mjs')
  assert.equal(require(path.join(plugin, 'plugin.json')).name, 'local-comfyui')
  assert.deepEqual(Object.keys(require(path.join(plugin, 'mcp.json')).mcpServers), ['comfy'])
  assert.ok(fs.existsSync(path.join(plugin, 'skills/local-comfyui/SKILL.md')))
  const data = path.join(root, 'plugin-data/local-comfyui')
  const fixture = path.join(root, 'offline.cjs')
  const programs = path.join(root, 'Program Files')
  const opus = path.join(programs, 'GPSoftware', 'Directory Opus', 'dopusrt.exe')
  fs.mkdirSync(path.dirname(opus), { recursive: true })
  fs.writeFileSync(opus, '')
  // Record launch arguments without opening real windows or reading the system registry.
  fs.writeFileSync(fixture, `
    global.fetch = async () => { throw Error('offline', { cause: { code: 'ECONNREFUSED' } }) }
    const fs = require('node:fs'), cp = require('node:child_process')
    const record = (...args) => fs.appendFileSync('launch.jsonl', JSON.stringify(args) + '\\n')
    cp.execFile = (file, args, options, done) => {
      if (!file.endsWith('dopusrt.exe')) return done(Error('unavailable'))
      record(file, args)
      done(fs.existsSync('fail-opus') ? Error('unavailable') : null)
    }
    cp.spawn = (file, args, options) => {
      record(file, args, options.windowsHide, options.windowsVerbatimArguments)
      const child = new (require('node:events').EventEmitter)()
      child.unref = () => {}
      process.nextTick(() => child.emit('spawn'))
      return child
    }
    require('node:module').syncBuiltinESMExports()
  `)
  fs.mkdirSync(path.join(data, 'sessions'), { recursive: true })
  for (const id of ['a','b']) {
    const workspace = path.join(root, id)
    fs.mkdirSync(workspace)
    fs.writeFileSync(path.join(workspace, id === 'a' ? '测试 1, #2.png' : 'b.png'), id)
    const row = { session_id: id, workspace, gallery_dirs: [workspace], policy_overrides: { model: id } }
    fs.writeFileSync(path.join(data, 'sessions', id + '.json'), JSON.stringify(row))
    fs.appendFileSync(path.join(data, 'history.jsonl'), JSON.stringify({ ...row, prompt_id: id, status: 'success' }) + '\n')
  }
  const child = fork(path.join(__dirname, 'panel-worker.mjs'), [panel], {
    cwd: root, windowsHide: true, serialization: 'advanced', execArgv: ['--require', fixture],
    env: { HOME: root, USERPROFILE: root, TEMP: root, TMP: root, PATH: path.dirname(process.execPath),
      SystemRoot: process.env.SystemRoot || '', ProgramFiles: programs, COMFY_SESSION_ID: 'a', COMFY_WORKSPACE: path.join(root, 'a'),
      FORGE_COMFY_DATA_DIR: data, FORGE_COMFY_PORT: '18398', FORGE_PANEL: 'local-comfyui/comfy_monitor' }
  })
  const closed = once(child, 'close')
  const receive = async () => (await once(child, 'message', { signal: AbortSignal.timeout(6000) }))[0]
  async function request(method, path, data = {}) {
    const result = receive()
    child.send({ id: 1, method, path, data })
    return result
  }
  const get = (path, data) => request('GET', path, data)
  const open = (path, mode) => request('POST', '/api/open', { path, mode })
  try {
    assert.ok((await receive()).ready)
    const html = (await get('/')).body
    assert.match(html, /127\.0\.0\.1:18398/)
    for (const id of ['scopeSeg', 'gpuName', 'execCardBody', 'comfyLogBox', 'galleryDirBar', 'historyStreamList']) {
      assert.ok(html.includes(`id="${id}"`), id)
    }
    assert.doesNotMatch(html, /从服务最近 30 条记录中筛选本会话/)
    const state = async data => JSON.parse((await get('/api/state', data)).body)
    const first = await state({ scope: 'session' })
    assert.equal(first.comfy.online, false)
    assert.equal(first.background_running, null)
    assert.equal(first.plugin_runtime.guard, null)
    assert.equal(first.comfy_logs.available, false)
    const start = await request('POST', '/api/action', { action: 'start-comfy' })
    assert.equal(start.status, 400)
    assert.match(start.body, /FORGE_COMFY_ROOT/)
    assert.equal(first.policy_info.effective_policy.model, 'a')
    assert.deepEqual(first.history.map(r => r.prompt_id), ['a'])
    const image = first.gallery.items[0].path
    assert.equal((await get('/api/media', { path: image })).body.toString(), 'a')
    const file = fs.realpathSync(image), dir = path.dirname(file)
    assert.deepEqual(JSON.parse((await open(image, 'dir')).body), { ok: true, handler: 'dopus', path: dir })
    fs.writeFileSync(path.join(root, 'fail-opus'), '')
    assert.deepEqual(JSON.parse((await open(image, 'dir')).body), { ok: true, handler: 'explorer', path: dir })
    assert.equal(JSON.parse((await open(image, 'file')).body).path, file)
    assert.equal((await open(dir, 'dir')).status, 404)
    const second = await state({ scope: 'workspace', selectedWorkspace: path.join(root, 'b') })
    assert.deepEqual(second.gallery.items.map(item => item.name), ['b.png'])
    assert.equal((await get('/api/media', { path: image })).status, 404)
    assert.equal((await open(image, 'dir')).status, 404)
    const go = [opus, ['/acmd', 'Go', file, 'OPENCONTAINER', 'NEWTAB=findexisting', 'TOFRONT']]
    const explorer = path.join(process.env.SystemRoot || '', 'explorer.exe')
    assert.deepEqual(fs.readFileSync(path.join(root, 'launch.jsonl'), 'utf8').trim().split('\n').map(JSON.parse),
      [go, go, [explorer, [`/select,"${file}"`], false, true], [explorer, [file], true, false]])
    assert.equal((await state({ scope: 'all' })).gallery.total_count, 2)
    assert.equal((await state({ scope: 'session', sessionId: 'missing' })).gallery.total_count, 0)

    // Both sessions share a work directory, but belong to separate same-name leaf projects.
    const db = new (require('node:sqlite').DatabaseSync)(path.join(root, 'conversations.sqlite'))
    try {
      db.exec(`CREATE TABLE chats(id TEXT PRIMARY KEY,title TEXT,cwd TEXT);
        INSERT INTO chats VALUES ('a','已存标题',''),('b','第二个分镜',''),('other','无关会话','')`)
    } finally { db.close() }
    const shared = path.join(root, 'a')
    const other = path.join(data, 'sessions/b.json')
    fs.writeFileSync(other, JSON.stringify({ ...JSON.parse(fs.readFileSync(other)), workspace: shared }))
    const tree = { top: { name: '顶层' }, mid: { name: '中层', parentId: 'top' },
      left: { name: '分镜', parentId: 'mid' }, right: { name: '分镜', parentId: 'top' } }
    const members = { 'sid:a': 'left', 'sid:b': 'right' }
    const update = () => fs.writeFileSync(path.join(root, 'scopes.json'), JSON.stringify({ tree, members }))
    update()
    const named = await state({ scope: 'session', forgeTitle: '正在编辑的标题' })
    assert.equal(named.scope_info.session_title, '正在编辑的标题')
    assert.equal(named.scope_info.workspace_label, '分镜')
    assert.equal(named.history[0].session_title, '正在编辑的标题')
    assert.equal(named.sessions.find(s => s.session_id === 'b').title, '第二个分镜')
    assert.equal((await state({ scope: 'session' })).scope_info.session_title, '已存标题')
    assert.doesNotMatch(JSON.stringify(named), /顶层|中层|无关会话/)
    const project = await state({ scope: 'workspace' })
    assert.equal(project.scope_info.project_key, 'project:left')
    assert.deepEqual(project.workspaces.map(w => w.label), ['分镜','分镜'])
    assert.deepEqual(project.history.map(row => row.prompt_id), ['a'])
    assert.deepEqual(project.gallery.items.map(item => item.path), [image])
    const switched = await state({ scope: 'workspace', selectedWorkspace: 'project:right' })
    assert.deepEqual(switched.gallery.items.map(item => item.name), ['b.png'])
    assert.equal((await get('/api/media', { path: image })).status, 404)
    tree.right.name = '新项目名'
    members['sid:a'] = 'right'
    update()
    const moved = await state({ scope: 'workspace' })
    assert.equal(moved.scope_info.workspace_label, '新项目名')
    assert.equal(moved.gallery.total_count, 2)
    assert.equal(moved.workspaces[0].session_count, 2)
  } finally {
    child.kill()
    await closed
  }
})
