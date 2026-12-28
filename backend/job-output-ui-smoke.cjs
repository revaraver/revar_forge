// node backend/job-output-ui-smoke.cjs — set FORGE_OMP to the FOMP executable under test.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), { once } = require('node:events'), { randomUUID } = require('node:crypto')
const launchDesktop = require('./smoke-launch.cjs')
const { profile, respond, text, tools, call } = require('./fuse-smoke.cjs')

// Run inside the real bash background job. The next request acknowledges the
// preceding write, even when the panel is hidden. No output appears in argv.
async function emit(port) {
  const { writeSync } = require('node:fs')
  const mode = process.argv[2]
  for (let n = 0; ; n++) {
    const response = await fetch(`http://127.0.0.1:${port}/${mode}/${n}`)
    const { fd, line, done } = await response.json()
    if (fd) writeSync(fd, line + '\n')
    if (done) { process.exitCode = mode === 'redirect' ? 7 : 0; return }
  }
}

function fixture(base, cwd, dataDir, port, id) {
  profile(base, cwd, dataDir, port)
  Object.assign(process.env, {
    APPDATA: base, LOCALAPPDATA: base, TEMP: base, TMP: base, TMPDIR: base,
    XDG_CONFIG_HOME: base, XDG_CACHE_HOME: base, HERMES_HOME: path.join(base, 'hermes-home'),
    OMP_DAEMON_DIR: path.join(base, 'daemon'), HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
    PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
  })
  const agent = process.env.PI_CODING_AGENT_DIR, file = path.join(agent, 'config.yml')
  const config = JSON.parse(fs.readFileSync(file, 'utf8'))
  config.models = { offline: true }
  config.advisor = { enabled: false }
  config.startup.checkUpdate = false
  fs.writeFileSync(file, JSON.stringify(config))
  fs.writeFileSync(path.join(dataDir, 'desktop-options.json'), JSON.stringify({ acceleration: false, tray: false, bell: 'off', motion: 'reduce' }))
  fs.writeFileSync(path.join(cwd, 'emit.cjs'), `(${emit.toString()})(${port})`)
  const bucket = path.join(agent, 'sessions', '-project'), timestamp = new Date().toISOString()
  fs.mkdirSync(bucket, { recursive: true })
  const rows = [
    { type: 'session', version: 3, id, cwd, timestamp, title: '后台任务输出检查' },
    { type: 'message', id: '00000001', parentId: null, timestamp,
      message: { role: 'user', attribution: 'user', content: '离线检查', timestamp: Date.now() } },
  ]
  fs.writeFileSync(path.join(bucket, timestamp.replace(/[.:]/g, '-') + '_' + id + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-job-output-'))
  const cwd = path.join(base, 'project'), dataDir = path.join(base, 'data'), id = randomUUID()
  const launched = new Set(), gates = new Map(), errors = []
  let app, page, isolated = false
  function gate(url) {
    if (!gates.has(url)) gates.set(url, Promise.withResolvers())
    return gates.get(url)
  }
  async function pending(url) {
    const stage = gate(url)
    const timer = setTimeout(() => stage.reject(Error(`Background process did not reach ${url}`)), 15000)
    try { return await stage.promise } finally { clearTimeout(timer) }
  }
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && /^\/(live|quiet|redirect)\/\d+$/.test(req.url)) return gate(req.url).resolve(res)
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    try {
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      if (!body.tools?.length) return respond(res, body, text('Offline title'))
      for (const mode of ['live', 'quiet', 'redirect']) {
        if (launched.has(mode) || !body.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(`JOB_UI_${mode}`))) continue
        assert(body.tools.some(tool => tool.function?.name === 'bash'), 'FOMP did not offer bash')
        launched.add(mode)
        return respond(res, body, tools(call(`call_${mode}`, 'bash', {
          i: {live:'观察持续输出',quiet:'观察静默任务',redirect:'观察重定向'}[mode],
          command: `node emit.cjs ${mode}${mode === 'redirect' ? ' > log.txt' : ''} &`,
        })))
      }
      respond(res, body, text('收到'))
    } catch (error) { errors.push(error); res.writeHead(400).end() }
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    fixture(base, cwd, dataDir, server.address().port, id)
    app = await launchDesktop()
    page = await app.firstWindow()
    page.setDefaultTimeout(16000)
    page.on('pageerror', error => errors.push(error))
    const info = await page.evaluate(() => window.forge.call('info'))
    assert.equal(info.dataDir, dataDir)
    assert.equal(info.home, base)
    isolated = true
    await page.evaluate(({ id, cwd }) => window.forge.call('connect', { id, sid: id, cwd }), { id, cwd })
    await page.evaluate(id => localStorage.setItem('forge.last', JSON.stringify(id)), id)
    await page.reload()

    const input = page.locator('.oc-compose textarea:not([readonly])')
    const dock = page.locator('aside.dock:visible'), panel = dock.locator('.dock-body:not([hidden])')
    const output = panel.locator('.op-scroll pre.op-code')
    const running = panel.locator('.op-bar [data-status="running"]')
    const noReceipt = async () => assert.doesNotMatch(await panel.innerText(), /Background jobs from this command/i)
    async function openJob(mode) {
      await input.fill(`JOB_UI_${mode}`)
      await input.press('Enter')
      const response = await pending(`/${mode}/0`)
      const summary = page.locator('.ps-summary')
      await summary.waitFor()
      if (await summary.getAttribute('aria-expanded') === 'false') await summary.click()
      await page.locator('.ps-job:has([data-status="running"])').first().click()
      await running.waitFor()
      await panel.locator('[title="停止后台任务"]').waitFor()
      if (mode !== 'redirect') await panel.getByText('运行中，暂无输出').waitFor()
      assert.equal(await output.count(), 0)
      await noReceipt()
      return response
    }
    async function completed() {
      await panel.locator('.op-bar .op-status').filter({ hasText: /已完成|成功/ }).waitFor()
      await panel.getByText('退出码 0', { exact: true }).waitFor()
      await noReceipt()
    }
    const lines = []
    let response = await openJob('live')
    async function writeLine(fd, label, done = false) {
      const line = `${label}-${randomUUID()}`
      lines.push(line)
      response.end(JSON.stringify({ fd, line, done }))
      if (!done) response = await pending(`/live/${lines.length}`)
    }
    async function checkOutput(done = false) {
      await output.filter({ hasText: lines.at(-1) }).waitFor()
      if (done) await completed()
      else await running.waitFor()
      assert.equal((await output.innerText()).trimEnd().replaceAll('\r\n', '\n'), lines.join('\n'))
      await noReceipt()
    }
    await writeLine(1, 'stdout')
    await checkOutput()
    await writeLine(2, 'stderr')
    await checkOutput()
    const detail = (jobId, revision) => page.evaluate(params => window.forge.call('jobOutput', params), {id,jobId,revision})
    const mapped = await detail('call_live')
    assert.equal(mapped?.native, true, JSON.stringify(mapped))
    assert.equal(mapped.text.trimEnd(), lines.join('\n'))
    assert.deepEqual(await detail(mapped.jobId,mapped.revision), {unchanged:true})

    await dock.getByRole('tab', { name: '概览' }).click()
    await panel.locator('.overview').waitFor()
    await writeLine(1, '切换标签期间')
    await dock.locator('[role="tab"][aria-selected="false"]').click()
    await checkOutput()
    await dock.locator('[title="收起工作面板"]').click()
    await dock.waitFor({ state: 'hidden' })
    await writeLine(2, '收起面板期间')
    await page.locator('.titlebar [title="切换工作面板 Ctrl+Shift+B"]').click()
    await checkOutput()
    await writeLine(1, 'final-tail', true)
    await checkOutput(true)

    const quiet = await openJob('quiet')
    quiet.end(JSON.stringify({ done: true }))
    await completed()
    await panel.getByText('任务已结束，无输出').waitFor()
    assert.equal(await output.count(), 0)
    const redirected = await openJob('redirect')
    const marker = randomUUID()
    redirected.end(JSON.stringify({fd:1,line:marker}))
    const finish = await pending('/redirect/1')
    await panel.locator('.op-scroll section pre').filter({hasText:marker}).waitFor()
    await running.waitFor()
    finish.end(JSON.stringify({fd:2,line:'failure details',done:true}))
    await panel.getByText('退出码 7', {exact:true}).waitFor()
    assert.equal((await panel.locator('.op-scroll > pre').innerText()).trimEnd(),'failure details')
    await noReceipt()
    assert.deepEqual(errors, [])
    console.log('Job panel passed: live stdout/stderr, tool mapping, revision, tab and dock catch-up, final tail, silent exit, redirected output and nonzero exit')
  } catch (error) {
    if (isolated && !page.isClosed()) console.error(errors, (await page.locator('body').innerText()).slice(-1200))
    throw error
  } finally {
    server.close()
    server.closeAllConnections()
    if (isolated && !page.isClosed()) await page.evaluate(() => window.forge.call('shutdown')).catch(() => {})
    if (app) await app.close().catch(() => {})
    process.chdir(original)
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 })
  }
}

test().catch(error => { console.error(error); process.exitCode = 1 })
