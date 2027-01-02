'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const { join, dirname, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const { spawnSync, fork } = require('node:child_process')
const { once } = require('node:events')

const packages = {
  'local-comfyui': 'comfy', 'fish-speech-agent': 'fish',
  'director-hub-agent': 'director', 'google-flow-agent': 'flow', 'obsidian-agent': 'obsidian',
  'colab-mcp-agent': 'colab', 'chrome-devtools-plugin': 'chrome-devtools', 'wt-bridge': 'wt'
}
const names = Object.fromEntries(Object.entries(packages).filter(([id]) => fs.existsSync(resolve(__dirname,'../plugins',id))))
const optional = (...servers) => ({ skip: servers.some(name => !Object.values(names).includes(name)) && `Requires ${servers.join(', ')}` })
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const call = (name, args = {}) => ({ method: 'tools/call', params: { name, arguments: args } })
const init = { method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }
function value(reply) {
  assert.ok(reply.result && !reply.result.isError, JSON.stringify(reply))
  return JSON.parse(reply.result.content[0].text)
}

// Exercise Forge's loader, copy installer, grants, worker configuration and panel SDK
// without consulting the user's plugin pool, installed profile or network services.
test('Forge independent packages', {skip: !Object.keys(names).length && 'No optional packages installed'}, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'forge 独立包 #')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6 }))
  const backend = join(root, 'app', 'backend'), forge = join(root, 'app', 'plugins')
  const dataDir = join(root, 'data'), cwd = join(root, 'project'), session = 'test-session'
  const dirs = { work: join(root, '分镜 01'), image: join(root, 'images'), audio: join(root, 'audio'), video: join(root, 'video') }
  const profile = { HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: join(root, 'agent'), PI_CONFIG_DIR: join(root, 'profile'),
    PI_PROFILE: '', OMP_PROFILE: '', FORGE_PRIVATE_ROOT: root, ANTIGRAVITY_GEMINI_DIR: join(root, 'unused') }
  for (const [key, value] of Object.entries(profile)) {
    const before = process.env[key]
    process.env[key] = value
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before })
  }
  fs.mkdirSync(join(cwd, '.git'), { recursive: true })
  fs.mkdirSync(backend, { recursive: true })
  for (const file of ['plugins.cjs','plugin-catalog.cjs','plugin-install.cjs','plugin-paths.cjs','engine.cjs','scopes.cjs','scope-store.mjs','effort.mjs',
    'sidecars.cjs','monitor-library.cjs','panel-worker.mjs','forge-plugins.mjs']) {
    fs.copyFileSync(join(__dirname, file), join(backend, file))
  }
  for (const id of Object.keys(names)) {
    const source = resolve(__dirname, '../plugins', id), target = join(forge, id)
    fs.cpSync(source, target, { recursive: true, filter: file => !file.endsWith('.local') })
    for (const file of fs.readdirSync(target, { recursive: true })) {
      const path = join(target, file), stat = fs.lstatSync(path)
      if (stat.isDirectory()) continue
      assert.ok(stat.isFile() && /\.(?:md|json|py|mjs|html)$/.test(file), file)
      assert.doesNotMatch(fs.readFileSync(path, 'utf8'), /\.gemini|antigravity|\b[a-z]:[\\/]|[\\/]Users[\\/]|Bearer [\w.-]{8,}/i, file)
    }
  }
  const service = require(join(backend, 'plugins.cjs'))
  const api = service({ dataDir })
  const { sidecars } = require(join(backend, 'sidecars.cjs'))({ dataDir })
  const target = { dataDir, id: session, cwd }
  const config = { pluginDirs: dirs, plugins: {} }
  const load = async () => (await api.pluginCatalog({ ...target, config })).plugins.filter(p => !p.nativeMemo)
  const monitor = options => sidecars(options).find(p => p.pluginId === 'local-comfyui')
  const launch = () => service.workerOptions({ ...target, config }).args
  await t.test('no grants on discovery or stale same-name switches', async () => {
    const found = await load()
    assert.deepEqual(found.map(p => p.id).sort(), Object.keys(names).sort())
    for (const p of found) {
      assert.equal(p.source, 'forge')
      assert.equal(p.ai, false)
      assert.equal(p.panel, false)
      assert.deepEqual(p.diagnostics, [])
      assert.deepEqual(p.mcp.map(item => item.name), names[p.id] ? [names[p.id]] : [])
      if (names[p.id]) assert.ok(p.skills.length)
      config.plugins[p.id] = { ai: true, panel: true }
    }
    assert.deepEqual(launch(), [])
    if (names['local-comfyui']) assert.equal(monitor({ ...target, config }).enabled, false)
    assert.ok(!fs.existsSync(dirs.work))
  })
  await t.test('old bundled Studio pins do not grant AI, user copies remain selectable', optional('comfy'), async () => {
    const old = 'local-comfyui-agent', id = 'local-comfyui'
    const path = join(forge, old)
    fs.mkdirSync(path)
    fs.writeFileSync(join(path, 'plugin.json'), JSON.stringify({ name: old }))
    config.plugins[old] = { path, ai: true }
    config.plugins[id] = { path: join(forge, id), panel: true, ai: false }
    assert.equal((await load()).some(p => p.id === old), false)
    assert.deepEqual(launch(), [])
    assert.equal(monitor({ ...target, config }).enabled, true)
    fs.rmSync(path, { recursive: true })
    assert.equal((await load()).some(p => p.id === old), false)
    const copy = join(dataDir, 'plugins', old)
    fs.mkdirSync(copy, { recursive: true })
    fs.writeFileSync(join(copy, 'plugin.json'), JSON.stringify({ name: old }))
    config.plugins[old] = { path: copy, ai: false }
    assert.equal((await load()).find(p => p.id === old).path, copy)
    fs.rmSync(copy, { recursive: true })
    delete config.plugins[old]
    config.plugins[id] = { path: join(forge, id), panel: false, ai: true }
    assert.equal(monitor({ ...target, config }).enabled, false)
    assert.ok(launch().includes('--extension'))
    fs.rmSync(dirs.work, { recursive: true })
  })
  for (const id of Object.keys(names)) {
    const installed = await api.pluginInstall({ path: join(forge, id) })
    config.plugins[id] = { path: installed.path, ai: !!names[id], panel: id === 'local-comfyui' }
  }
  fs.rmSync(forge, { recursive: true })
  await t.test('selecting a source alone and revoking AI leave the worker empty', async () => {
    for (const ai of [undefined, false]) {
      const plugins = Object.fromEntries(Object.entries(config.plugins).map(([id, p]) => [id, { path: p.path, ai }]))
      const disabled = { ...target, config: { plugins, pluginDirs: dirs } }
      assert.deepEqual(service.workerOptions(disabled).args, [])
      if (names['local-comfyui']) assert.equal(monitor(disabled).enabled, false)
      const { plugins: found } = await api.pluginCatalog(disabled)
      for (const p of found) if (!p.nativeMemo) assert.ok(!p.ai && !p.panel && !p.mcp.some(s => s.active))
    }
    assert.ok(!fs.existsSync(dirs.work))
  })
  const args = launch()
  const servers = read(join(args[args.indexOf('--extension') + 1], 'mcp.json')).mcpServers
  const panel = monitor({ ...target, config })
  await t.test('installed packages run without sources, secrets or implicit grants', async () => {
    if (names['local-comfyui']) {
      assert.equal(panel.enabled && panel.dynamic && panel.supported, true)
      assert.equal(panel.sidecarId, 'comfy_monitor')
    }
    assert.deepEqual(Object.keys(servers).sort(), Object.values(names).filter(Boolean).sort())
    for (const p of await load()) {
      assert.equal(p.source, 'installed')
      assert.deepEqual(p.diagnostics, [])
      for (const skill of p.skills) assert.ok(args.includes(skill.path))
      if (!names[p.id]) continue
      const server = servers[names[p.id]]
      assert.ok(['node','python'].includes(server.command))
      assert.equal(server.args.length, 1)
      assert.equal(dirname(resolve(server.args[0])), p.path)
      assert.ok(fs.existsSync(server.args[0]))
      assert.equal(server.cwd, dirs.work)
      assert.equal(server.env.FORGE_PLUGIN_WORK_DIR, dirs.work)
      for (const key of ['image','video','audio']) assert.equal(server.env['FORGE_' + key.toUpperCase() + '_DIR'], dirs[key])
      assert.equal(server.headers, undefined)
      assert.doesNotMatch(JSON.stringify(server.env), /token|authorization|api_key/i)
    }
    if (servers.comfy) assert.equal(servers.comfy.env.COMFY_SESSION_ID, session)
  })

  const base = { ...profile, SystemRoot: process.env.SystemRoot || '', TEMP: root, TMP: root, PATH: dirname(process.execPath) }
  function mock(name, body) {
    const path = join(root, name + '.mjs')
    fs.writeFileSync(path, body)
    return pathToFileURL(path).href
  }
  const offline = mock('offline', 'globalThis.fetch = () => { throw Error("Unexpected network request") }')
  function run(name, messages, env = {}, preload = offline, failure) {
    const server = servers[name]
    const requests = messages.map((m, i) => ({ jsonrpc: '2.0', id: i + 1, ...m }))
    const input = requests.map(m => JSON.stringify(m) + '\n').join('')
    const child = spawnSync(process.execPath, ['--import', preload, ...server.args], {
      cwd: server.cwd, env: { ...base, ...server.env, ...env }, input, encoding: 'utf8', timeout: 10000, windowsHide: true
    })
    assert.ifError(child.error)
    if (failure) {
      assert.notEqual(child.status, 0)
      assert.match(child.stderr, failure)
      assert.equal(child.stdout, '')
      return
    }
    assert.equal(child.status, 0, child.stderr)
    const replies = child.stdout.trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(replies.map(r => r.id), requests.map(r => r.id).filter(id => id !== undefined))
    return replies
  }
  for (const name of ['fish','comfy','director']) {
    await t.test(`${name} MCP handshake, notifications and unknown tools`, optional(name), () => {
      const [hello, listed, invalid] = run(name, [init, { id: undefined, method: 'notifications/initialized' }, { method: 'tools/list' }, call('missing')])
      assert.equal(hello.result.protocolVersion, init.params.protocolVersion)
      assert.ok(listed.result.tools.every(tool => tool.inputSchema.type === 'object' && tool.description))
      assert.equal(invalid.error.code, -32602)
    })
  }
  await t.test('invalid directories and ports fail before media or database writes', optional('director','fish','comfy'), () => {
    const [director] = run('director', [call('kb_lookup')], { FORGE_PLUGIN_WORK_DIR: '' })
    assert.match(director.result.content[0].text, /FORGE_PLUGIN_WORK_DIR/)
    const [fish] = run('fish', [call('fish_tts', { text: '示例' })], { FORGE_AUDIO_DIR: '../relative' })
    assert.match(fish.result.content[0].text, /FORGE_AUDIO_DIR/)
    run('comfy', [init], { FORGE_COMFY_PORT: '8188/path' }, offline, /端口无效/)
    run('fish', [init], { FORGE_FISH_PORT: '65536' }, offline, /端口无效/)
    assert.deepEqual(fs.readdirSync(dirs.work), [])
  })
  await t.test('director sessions and searchable project knowledge survive worker restarts', optional('director'), () => {
    const [a, b, learned] = run('director', [call('kb_start', { goal: '短片一', mode: 'explore' }),
      call('kb_start', { goal: '短片二', mode: 'reuse' }), call('kb_learn', { category: 'pitfall', title: '跳切', content: '核对视线' })]).map(value)
    assert.notEqual(a.session_id, b.session_id)
    const readStage = session_id => call('kb_stage', { stage_id: 'S3', session_id })
    const query = call('kb_lookup', { query: '视线' })
    const [one, two, invalid, found] = run('director', [readStage(a.session_id), readStage(b.session_id), readStage('../outside'), query])
    assert.equal(value(one).goal, '短片一')
    assert.equal(value(two).goal, '短片二')
    assert.equal(invalid.result.isError, true)
    assert.equal(value(found).entries[0].id, learned.id)
    assert.equal(value(run('director', [query], { FORGE_PLUGIN_WORK_DIR: join(root, 'separate') })[0]).total, 0)
  })
  const serviceMock = mock('comfy-api', '(' + function () {
    globalThis.WebSocket = class {
      addEventListener(type, fn) {
        if (type === 'message') process.nextTick(() => {
          for (const prompt_id of ['job', 'other']) fn({ data: JSON.stringify({ type: 'progress',
            data: { prompt_id, node: '2', value: prompt_id === 'job' ? 3 : 6, max: 8 } }) })
        })
      }
    }
    const assert = requireForTest.strict
    const scope = hashForTest('sha256').update(process.env.COMFY_SESSION_ID).digest('hex')
    const other = [1, 'unrelated', {}, { forge_session: 'someone-else' }]
    const prompt = [2, 'job', { private: 'never-render-this' }, { forge_session: scope }]
    const media = filename => ({ filename, subfolder: '素材', type: 'output' })
    const history = { job: { prompt, status: { status_str: 'success' }, outputs: { 1: {
      images: [media('a.png'), media('../escape.png'), media('b.mp4')], audio: [media('c.flac')]
    } } }, unrelated: { prompt: other, outputs: { 1: { images: [media('private.png')] } } } }
    globalThis.fetch = async (url, options) => {
      assert.equal(options.redirect, 'error')
      const { origin, pathname, searchParams } = new URL(url)
      assert.equal(origin, pathname === '/comfy/submit' ? 'http://127.0.0.1:17890' : 'http://127.0.0.1:8188')
      if (pathname === '/prompt' || pathname === '/comfy/submit') {
        const body = JSON.parse(options.body)
        assert.equal(body.extra_data.forge_session, scope)
        assert.equal(body.prompt['1'].class_type, 'SaveImage')
        return Response.json({ prompt_id: 'job' })
      }
      if (pathname === '/internal/logs/raw') return Response.json({ entries: [{ m: 'ready\n' }] })
      if (pathname === '/queue') return Response.json({ queue_running: [prompt], queue_pending: [other] })
      if (pathname === '/history/failing') return Response.json({ failing: {
        ...history.job, prompt: [3, 'failing', {}, { forge_session: scope }]
      } })
      if (pathname.startsWith('/history')) return Response.json(history)
      if (pathname === '/view') {
        const name = searchParams.get('filename')
        assert.equal(searchParams.get('subfolder'), '素材')
        if (process.env.FAIL_DOWNLOAD && name === 'b.mp4') return new Response(null, { status: 500 })
        return new Response(name, { headers: { 'Content-Type': 'image/png', 'Content-Length': String(name.length) } })
      }
      throw Error('unexpected route')
    }
  }.toString() + ')()\nimport requireForTest from "node:assert"\nimport { createHash as hashForTest } from "node:crypto"')
  await t.test('ComfyUI records session ownership and imports media without accepting arbitrary paths', optional('comfy'), () => {
    const save = prompt_id => call('comfy_collect', { prompt_id, save: true })
    const submit = call('comfy_run_raw_workflow', { workflow: { 1: { class_type: 'SaveImage', inputs: {} } } })
    const [inspect, queued, other, invalid, own] = run('comfy', [call('comfy_inspect'), submit, save('unrelated'), save('../bad'), save('job')], {}, serviceMock)
    assert.equal(value(inspect).pending, 1)
    assert.equal(value(queued).prompt_id, 'job')
    assert.ok(other.result.isError && invalid.result.isError)
    const files = value(own).files
    assert.deepEqual(files.map(f => f.kind), ['image', 'video', 'audio'])
    for (const file of files) {
      assert.equal(dirname(dirname(file.path)), dirs[file.kind])
      assert.equal(fs.readFileSync(file.path, 'utf8'), file.filename)
    }
    const day = dirname(files[0].path)
    assert.match(require('node:path').basename(day), /^\d{4}-\d{2}-\d{2}$/)
    const [again, error] = run('comfy', [save('job'), save('failing')], { FAIL_DOWNLOAD: '1' }, serviceMock)
    assert.deepEqual(value(again).files, files)
    assert.equal(error.result.isError, true)
    assert.match(error.result.content[0].text, /HTTP 500/)
    for (const file of files) assert.equal(fs.readdirSync(dirs[file.kind]).length, 1)
    assert.deepEqual(fs.readdirSync(day), [require('node:path').basename(files[0].path)])
    assert.equal(fs.readFileSync(files[0].path, 'utf8'), 'a.png')
  })
  await t.test('real panel worker filters history, queue and preview requests by session', optional('comfy'), async () => {
    const child = fork(join(backend, 'panel-worker.mjs'), [panel.file], {
      cwd: dirs.work, execArgv: ['--import', serviceMock], serialization: 'advanced',
      windowsHide: true, env: { ...base, ...servers.comfy.env, FORGE_PANEL: 'local-comfyui/comfy_monitor' }
    })
    const closed = once(child, 'close')
    const receive = async () => {
      const [message] = await once(child, 'message', { signal: AbortSignal.timeout(5000) })
      assert.ok(!message.error, message.error)
      return message
    }
    const request = (path, data = {}) => {
      const result = receive()
      child.send({ id: 1, method: 'GET', path, data })
      return result
    }
    try {
      assert.equal((await receive()).ready, true)
      assert.match((await request('/')).body, /historyStreamList/)
      const state = await request('/api/state')
      assert.equal(state.status, 200, state.body)
      assert.doesNotMatch(state.body, /unrelated|private|never-render/)
      const result = JSON.parse(state.body)
      assert.deepEqual(result.comfy, { online: true, running: 1, pending: 1 })
      assert.equal(result.comfy_logs.text.trim(), 'ready')
      assert.equal(result.job_ownership.state, 'mine')
      assert.equal(result.history.length, 1)
      assert.equal(result.history[0].prompt_id, 'job')
      assert.equal(result.gallery.total_count, 3)
      assert.ok(result.gallery.items.some(item => item.is_audio))
      assert.ok(result.gallery.items.some(item => item.is_video))
      const image = result.gallery.items.find(item => item.name.endsWith('.png')).path
      assert.equal((await request('/api/media', { path: image })).body.toString(), 'a.png')
      assert.equal((await request('/api/media', { path: panel.file })).status, 404)
      assert.equal((await request('/api/free-vram')).status, 409)
      const store = servers.comfy.env.FORGE_COMFY_DATA_DIR
      const other = join(root, 'other')
      fs.mkdirSync(other)
      fs.writeFileSync(join(other, 'other.png'), 'other')
      fs.writeFileSync(join(store, 'sessions', 'other.json'), JSON.stringify({session_id:'second',workspace:other,gallery_dirs:[other]}))
      const stateFor = async params => JSON.parse((await request('/api/state', params)).body)
      const all = await stateFor({ scope: 'all' })
      assert.equal(all.gallery.total_count, 4)
      assert.equal(all.status.active_job.step, 3)
      assert.equal(all.status.active_job.max_steps, 8)
      assert.equal((await stateFor({ scope: 'workspace', selectedWorkspace: other })).gallery.total_count, 1)
      const second = await stateFor({ scope: 'session', sessionId: 'second' })
      assert.equal(second.job_ownership.state, 'other')
      assert.deepEqual(second.history, [])
      assert.equal(second.gallery.items[0].name, 'other.png')
      assert.equal((await request('/api/media', { path: image })).status, 404)
      assert.equal((await stateFor({ scope: 'session', sessionId: 'deleted' })).gallery.total_count, 0)
      const tag = require('node:crypto').createHash('sha256').update('second').digest('hex').slice(0, 16)
      const sibling = join(dirname(image), '01-02-03_' + tag + '_0123456789_01.png')
      fs.writeFileSync(sibling, 'second')
      fs.writeFileSync(join(store, 'sessions', 'other.json'), JSON.stringify({session_id:'second',workspace:other,image_days:[dirname(image)]}))
      assert.deepEqual((await stateFor({ scope: 'session', sessionId: 'second' })).gallery.items.map(i => i.path), [sibling])
      assert.equal((await stateFor({ scope: 'session' })).gallery.total_count, 3)
      assert.equal((await request('/api/media', { path: sibling })).status, 404)
      fs.renameSync(join(store, 'history.jsonl'), join(store, 'saved.jsonl'))
      fs.rmSync(join(store, 'sessions'), { recursive: true })
      const unsaved = await stateFor({ scope: 'session' })
      assert.equal(unsaved.gallery.total_count, 3)
      const preview = unsaved.gallery.items.find(item => item.name === 'a.png').path
      assert.equal((await request('/api/media', { path: preview })).body.toString(), 'a.png')
    } finally { child.kill(); await closed }
  })
  await t.test('Fish Speech builds a WAV timeline and rolls back an incomplete batch', optional('fish'), () => {
    const speech = mock('speech', '(' + function () {
      globalThis.fetch = async (url, options) => {
        if (url === 'http://127.0.0.1:8080/v1/references/list') return Response.json({ reference_ids: ['narrator'] })
        if (url !== 'http://127.0.0.1:8080/v1/tts') throw Error('unexpected endpoint')
        const body = JSON.parse(options.body)
        if (body.text === 'invalid' || body.format !== 'wav' || body.streaming !== false) return Response.json({})
        const wav = Buffer.alloc(16044)
        wav.write('RIFF'); wav.writeUInt32LE(16036, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16)
        wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28)
        wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(16000, 40)
        return new Response(wav)
      }
    }.toString() + ')()')
    const line = { text: '第一幕', reference_id: 'narrator' }
    const batch = text => call('fish_batch_dialogue', { lines: [line, { text }] })
    const [voices, good, bad] = run('fish', [call('fish_voices'), batch('第二幕'), batch('invalid')], {}, speech)
    assert.deepEqual(value(voices).reference_ids, ['narrator'])
    const { clips, timeline, duration_ms } = value(good)
    assert.equal(duration_ms, 2000)
    assert.equal(clips[1].start_ms, 1000)
    assert.deepEqual(read(timeline), clips)
    assert.equal(dirname(dirname(timeline)), dirs.audio)
    assert.equal(fs.statSync(clips[0].file).size, 16044)
    assert.equal(bad.result.isError, true)
    assert.equal(fs.readdirSync(dirs.audio).filter(n => n.startsWith('fish-')).length, 1)
    const [single] = run('fish', [call('fish_tts', line)], { FORGE_AUDIO_DIR: '' }, speech)
    assert.equal(dirname(dirname(value(single).timeline)), join(dirs.work, 'audio'))
  })

  for (const [name, variable, endpoint] of [
    ['obsidian', 'OBSIDIAN_API_KEY', 'http://127.0.0.1:27123/mcp/'],
    ['colab', 'COLAB_ACCESS_TOKEN', 'https://colaboratory.googleapis.com/mcp']
  ]) await t.test(name + ' requires runtime authorization and handles JSON, SSE and expiry without network', optional(name), () => {
    run(name, [init], {}, offline, new RegExp(variable))
    const http = mock(name, '(' + function () {
      let initialized = false
      globalThis.fetch = async (url, options) => {
        const { headers, body, redirect } = options
        const { id, method } = JSON.parse(body)
        if (url !== process.env.EXPECTED || redirect !== 'error' || headers.Authorization !== 'Bearer temporary-test-value') throw Error()
        if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18' } }, { headers: { 'Mcp-Session-Id': 'isolated' } })
        if (headers['Mcp-Session-Id'] !== 'isolated' || headers['MCP-Protocol-Version'] !== '2025-06-18') throw Error()
        if (method === 'notifications/initialized') {
          initialized = true
          return new Response(null, { status: 202 })
        }
        if (method === 'tools/list' && initialized) {
          const reply = JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [] } })
          return new Response(': heartbeat\r\n\r\nevent: message\r\ndata: ' + reply + '\r\n\r\n', { headers: { 'Content-Type': 'text/event-stream' } })
        }
        return new Response(headers.Authorization, { status: 401 })
      }
    }.toString() + ')()')
    const replies = run(name, [init, { id: undefined, method: 'notifications/initialized' }, { method: 'tools/list' }, call('expired')],
      { EXPECTED: endpoint, [variable]: 'temporary-test-value' }, http)
    assert.deepEqual(replies[1].result.tools, [])
    assert.match(replies[2].error.message, /401/)
    assert.doesNotMatch(JSON.stringify(replies), /temporary-test-value/)
    if (name === 'obsidian') run(name, [init], { FORGE_OBSIDIAN_PORT: '123@invalid' }, offline, /端口无效/)
  })

  await t.test('Flow and Chrome use selected JS entry points without installation', optional('flow','chrome-devtools'), () => {
    const probe = join(root, 'standalone entry.mjs')
    const privateEnv = { OBSIDIAN_API_KEY: 'isolated', COLAB_ACCESS_TOKEN: 'isolated' }
    fs.writeFileSync(probe, `
      const env = process.env
      if (env.OBSIDIAN_API_KEY || env.COLAB_ACCESS_TOKEN) throw Error('unexpected authorization')
      console.log(JSON.stringify({ id: 1, argv: process.argv.slice(1), home: env.FLOW_MCP_HOME,
        root: env.FLOW_MCP_OUTPUT, inherited: env.FLOW_MCP_OUTPUT_B64 }))`)
    run('flow', [init], {}, offline, /FORGE_FLOW_ENTRY/)
    run('chrome-devtools', [init], { FORGE_CHROME_DEVTOOLS_ENTRY: 'relative' }, offline, /FORGE_CHROME_DEVTOOLS_ENTRY/)
    for (const media of ['video','image','audio']) {
      const [flow] = run('flow', [init], { ...privateEnv, FORGE_FLOW_ENTRY: probe, FORGE_FLOW_MEDIA: media, FLOW_MCP_OUTPUT_B64: 'ignore' })
      assert.deepEqual(flow.argv, [probe])
      assert.equal(flow.home, join(dirs.work, 'flow-mcp'))
      assert.equal(flow.root, dirs[media])
      assert.equal(flow.inherited, undefined)
    }
    const [chrome] = run('chrome-devtools', [init], { ...privateEnv, FORGE_CHROME_DEVTOOLS_ENTRY: probe })
    assert.deepEqual(chrome.argv, [probe, '--isolated', '--headless', '--no-usage-statistics', '--no-performance-crux'])
    const npm = join(root, 'npm'), bin = process.platform === 'win32' ? npm : join(npm, 'bin')
    const pkg = join(npm, process.platform === 'win32' ? '' : 'lib', 'node_modules', 'chrome-devtools-mcp')
    fs.mkdirSync(pkg, { recursive: true })
    fs.writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: { 'chrome-devtools-mcp': './cli.mjs' } }))
    fs.copyFileSync(probe, join(pkg, 'cli.mjs'))
    const [auto] = run('chrome-devtools', [init], { PATH: bin })
    assert.deepEqual(auto.argv, [join(pkg, 'cli.mjs'), ...chrome.argv.slice(1)])
  })

  await t.test('WT Bridge runs only an explicit Python entry and preserves its imports', optional('wt'), t => {
    const server = servers.wt
    const entry = join(root, 'wt.py')
    fs.writeFileSync(join(root, 'local_module.py'), 'name = "bridge"\n')
    fs.writeFileSync(entry, 'import os, json, local_module\nprint(json.dumps([os.getcwd(), local_module.name]))\n')
    const start = env => spawnSync(server.command, ['-I', '-B', ...server.args], {
      cwd: server.cwd, env: { ...base, PATH: process.env.PATH, ...server.env, ...env }, encoding: 'utf8', timeout: 5000, windowsHide: true
    })
    const missing = start({})
    if (missing.error?.code === 'ENOENT') return t.skip('WT Bridge requires Python 3')
    assert.ifError(missing.error)
    assert.notEqual(missing.status, 0)
    assert.match(missing.stderr, /FORGE_WT_ENTRY/)
    const child = start({ FORGE_WT_ENTRY: entry })
    assert.equal(child.status, 0, child.stderr)
    assert.deepEqual(JSON.parse(child.stdout), [dirs.work, 'bridge'])
  })
})
