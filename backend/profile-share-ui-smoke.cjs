'use strict'
// node backend/profile-share-ui-smoke.cjs after build:test-ui. No desktop, broker or OMP.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { fileURLToPath, pathToFileURL } = require('node:url')
const dist = path.resolve(__dirname, '../dist-v2')
const prefix = 'forge-profile-ui-'
const shareName = 'revar_forge-profile.json', legacyName = 'revar_forge-global.json'
const prompt = '分享正文 <em>保持纯文本</em>', localPrompt = '设备上已有的提示词'
const extension = "export default function shareSmoke() { return '本地扩展' }\n"

function locations(base) {
  const agent = path.join(base, 'home/.omp/agent'), dataDir = path.join(base, 'data')
  return { agent, dataDir, instructions: path.join(agent, 'APPEND_SYSTEM.md'),
    script: path.join(agent, 'extensions/share-smoke.ts'), scopes: path.join(dataDir, 'scopes.json') }
}

async function hiddenHost() {
  require('./smoke-host.cjs')
  const { app, BrowserWindow, ipcMain, session } = require('electron')
  const base = process.env.HOME
  assert(path.basename(base).startsWith(prefix) && process.env.FORGE_PRIVATE_ROOT === base)
  const { agent, dataDir } = locations(base)
  app.setPath('userData', base)
  app.setPath('sessionData', base)
  app.setPath('downloads', base)
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('disable-background-networking')
  app.commandLine.appendSwitch('disable-component-update')
  const profileShare = require('./profile-share.cjs')
  await app.whenReady()
  const isolated = session.fromPartition('forge-profile-share-ui')
  isolated.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
  isolated.webRequest.onBeforeRequest(({ url }, reply) => {
    const target = new URL(url)
    const file = target.protocol === 'file:' && !target.host && path.relative(dist, fileURLToPath(target))
    const local = file && !path.isAbsolute(file) && !file.startsWith('..')
    reply({ cancel: !local && !['about:', 'data:', 'blob:'].includes(target.protocol) })
  })
  isolated.on('will-download', (_event, item) => {
    const name = item.getFilename()
    assert([shareName, legacyName].includes(name), `Unexpected download ${name}`)
    const file = path.join(base, name)
    item.setSavePath(file + '.partial')
    item.once('done', (_e, state) => {
      assert.equal(state, 'completed')
      fs.renameSync(file + '.partial', file)
    })
  })
  const win = new BrowserWindow({ width: 1300, height: 900, show: false, focusable: false, skipTaskbar: true,
    webPreferences: { session: isolated, offscreen: true, backgroundThrottling: false, disableDialogs: true,
      preload: path.resolve(__dirname, '../preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const fail = () => { console.error('Profile share test window became visible or focused'); app.exit(1) }
  win.on('show', fail)
  win.on('focus', fail)
  if (win.isVisible() || win.isFocused() || win.isFocusable()) fail()
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.setAudioMuted(true)
  const broadcast = event => win.webContents.send('forge-event', event)
  const api = require('./scopes.cjs')({ dataDir, broadcast })
  const call = (method, params) => api[method](params)
  ipcMain.handle('forge-call', (_event, method, request) => {
    switch (method) {
      case 'profileShare': return profileShare({ agent, dataDir, request, call })
      case 'scopeGet': case 'scopeUpdate': case 'projectTree': return call(method, request)
      case 'gestures': return false
      case 'info': return { home: base, defaultWork: base, dataDir }
      case 'desktopOptions': return { motion: 'reduce', bell: 'off' }
      case 'windowTheme': return
      case 'brokerStatus': return { legacy: false }
      case 'history': case 'workers': case 'nativeModes': case 'plugins': case 'legacyList':
      case 'agyList': case 'hermesList': case 'jobs': case 'sidecars': case 'fuseLinks': return []
      default: throw Error(`Unexpected profile share UI call: ${method}`)
    }
  })
  await win.loadURL('about:blank')
}

function seed(base) {
  const { agent, dataDir, scopes, instructions, script } = locations(base)
  for (const dir of [dataDir, path.dirname(script), path.join(agent, 'agents'), path.join(agent, 'skills/分享示例')]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  fs.writeFileSync(instructions, prompt)
  fs.writeFileSync(script, extension)
  fs.writeFileSync(path.join(agent, 'agents/reviewer.md'), '---\nname: reviewer\ndescription: 复核\n---\n只做复核。')
  fs.writeFileSync(path.join(agent, 'skills/分享示例/SKILL.md'), '---\nname: example\ndescription: 示例\n---\n说明。')
  fs.writeFileSync(path.join(agent, 'auth.json'), JSON.stringify({ private: 'never-share-account-data' }))
  fs.writeFileSync(path.join(agent, 'config.yml'), "task: {agentModelOverrides: {scout: '@default'}}\ncompaction: {idleMethodOrder: [], modelThresholds: {vendor-x/x-x-0-0: 256000}}\n")
  fs.writeFileSync(path.join(agent, 'agents/omitted.md'), 'password = never-share-account-data')
  const global = { instructions: '不勾选的附加指令', task: { maxConcurrency: 3 }, compaction: { thresholdPercent: 79 } }
  fs.writeFileSync(scopes, JSON.stringify({ global, projects: {}, sessions: {}, templates: [] }))
}

async function exercise(page, base) {
  const { until } = require('./empty-chat-smoke.cjs')
  const { dataDir, scopes, instructions, script } = locations(base)
  const button = (scope, name) => scope.getByRole('button', { name, exact: true })
  const settings = page.getByRole('dialog', { name: '工作台设置' })
  const share = settings.getByRole('region', { name: '配置分享与同步' })
  const items = share.locator('.os-share-item')
  const row = text => items.filter({ hasText: text })
  const promptRow = row('APPEND_SYSTEM.md')
  const scriptRow = row('share-smoke.ts')
  const threshold = row('触发百分比'), concurrency = row('最大并发数')
  const select = item => item.getByRole('checkbox')
  const save = button(share, '下载分享包'), apply = button(share, '确认导入')
  const input = share.locator('input[type=file]')
  const code = share.getByRole('checkbox', { name: /允许安装/ })
  const overwrite = share.getByRole('checkbox', { name: /允许覆盖/ })
  async function download(trigger, name) {
    await trigger.click()
    const file = path.join(base, name)
    await until(name, () => fs.existsSync(file), 5000)
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  }
  await page.goto(pathToFileURL(path.join(dist, 'index.html')).href)
  await page.locator('.on-footer [title="设置"]').click()
  await button(settings, '配置与插件').click()
  await button(settings, '模板与迁移').click()
  await share.waitFor()
  await settings.getByLabel('模板名称').waitFor()
  assert.match(await share.innerText(), /凭据.*对话记录.*项目数据/)
  await button(share, '导出分享包').click()
  await promptRow.waitFor()
  const kinds = await items.locator('.os-share-kind').allTextContents()
  for (const kind of ['提示词', '压缩策略', '子代理偏好', '子代理定义', '扩展', '技能']) {
    assert(kinds.includes(kind), `Missing category ${kind}`)
  }
  assert.match(await share.locator('.os-share-warnings').innerText(), /omitted\.md/)
  assert.equal(await row('omitted.md').count(), 0)
  assert.doesNotMatch(await share.innerText(), /never-share-account-data/)
  assert.match(await threshold.innerText(), /触发百分比.*79/s)
  assert.match(await row('子代理模型覆盖').innerText(), /子代理模型覆盖.*scout.*@default/s)
  assert.match(await row('模型压缩阈值').innerText(), /模型压缩阈值.*vendor-x\/x-x-0-0.*256000/s)
  assert.match(await row('空闲压缩方法顺序').innerText(), /空闲压缩方法顺序.*\[\]/s)
  assert(await save.isDisabled())
  await promptRow.locator('summary').click()
  assert.equal(await promptRow.locator('pre').textContent(), prompt)
  assert.equal(await promptRow.locator('pre em').count(), 0)
  for (const item of [promptRow, scriptRow, threshold, concurrency]) await select(item).check()
  const bundle = await download(save, shareName)
  assert.equal(bundle.format, 'revar-forge-profile')
  assert.deepEqual(bundle.sections.map(item => item.id).sort(), [
    'APPEND_SYSTEM.md', 'extensions/share-smoke.ts', 'forge.compaction.thresholdPercent', 'forge.task.maxConcurrency',
  ])
  assert(!/never-share-account-data|不勾选的附加指令/.test(JSON.stringify(bundle)))

  // The receiving machine has a different prompt, concurrency and a sibling compression setting.
  fs.writeFileSync(instructions, localPrompt)
  fs.unlinkSync(script)
  await page.evaluate(() => window.forge.call('scopeUpdate', { scope: 'global', patch: {
    compaction: { thresholdPercent: null, idleEnabled: false }, task: { maxConcurrency: 7 }, instructions: '本机独立指令',
  } }))
  const summary = settings.locator('.os-summary')
  await summary.locator('summary').click()
  await summary.getByText('本机独立指令', { exact: true }).waitFor()
  assert.equal(await summary.getByText('79', { exact: true }).count(), 0)
  const before = fs.readFileSync(scopes, 'utf8')
  const changes = await page.evaluateHandle(() => {
    const events = []
    const off = window.forge.on(event => { if (event.type === 'scopeChanged') events.push(event.scope) })
    return { events, off }
  })
  const upload = buffer => input.setInputFiles({ name: '另一台设备 分享包.json', mimeType: 'application/json', buffer })
  const valid = Buffer.from('\ufeff' + JSON.stringify(bundle))
  await upload(valid)
  await apply.waitFor()
  assert(await apply.isDisabled())
  assert(await select(scriptRow).isDisabled())
  assert(await select(promptRow).isDisabled())
  await button(share, '全选可选项').click()
  assert(await select(threshold).isChecked())
  assert(await select(concurrency).isDisabled())
  assert.equal(await items.locator('input:checked').count(), 1)
  await code.check()
  await select(scriptRow).check()
  await code.uncheck()
  assert(!await select(scriptRow).isChecked())
  await overwrite.check()
  await select(promptRow).check()
  await upload(Buffer.from('{'))
  await share.getByRole('alert').waitFor()
  assert.equal(await apply.count(), 0)
  assert.equal(fs.readFileSync(instructions, 'utf8'), localPrompt)
  assert(!fs.existsSync(script))
  assert.equal(fs.readFileSync(scopes, 'utf8'), before)
  await upload(valid)
  await apply.waitFor()
  assert(!await code.isChecked() && !await overwrite.isChecked())
  assert(await apply.isDisabled())
  await overwrite.check()
  await code.check()
  await select(promptRow).check()
  await select(scriptRow).check()
  await select(threshold).check()
  assert(!await select(concurrency).isChecked())
  assert.match(await promptRow.innerText(), /将覆盖本地项/)
  await apply.click()
  const receipt = share.locator('.os-share-result')
  await receipt.waitFor()
  const backup = await receipt.locator('code').textContent()
  assert.equal(path.dirname(backup), path.join(dataDir, 'profile-backups'))
  assert(fs.existsSync(path.join(backup, 'manifest.json')))
  assert.equal(fs.readFileSync(path.join(backup, 'agent/APPEND_SYSTEM.md'), 'utf8'), localPrompt)
  assert.equal(fs.readFileSync(instructions, 'utf8'), prompt)
  assert.equal(fs.readFileSync(script, 'utf8'), extension)
  assert.equal(fs.readFileSync(path.join(backup, 'data/scopes.json'), 'utf8'), before)
  await summary.getByText('79', { exact: true }).waitFor()
  assert.deepEqual(await changes.evaluate(({ events, off }) => { off(); return events }), ['global'])
  await changes.dispose()
  const expected = { instructions: '本机独立指令', task: { maxConcurrency: 7 }, compaction: { idleEnabled: false, thresholdPercent: 79 } }
  const current = await page.evaluate(() => window.forge.call('scopeGet'))
  assert.deepEqual(current.global, expected)
  assert.deepEqual(current.config, expected)
  const legacy = await download(button(settings, '导出本层'), legacyName)
  assert.deepEqual(legacy, { format: 'forge-scopes-v1', scope: 'global', config: expected })
}

async function test() {
  assert(fs.existsSync(path.join(dist, 'index.html')), '请先运行 npm run build:test-ui')
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix + '隔离 ')))
  let app
  try {
    const env = require('./standalone-ui-smoke.cjs').standaloneEnv(base)
    seed(base)
    app = await require('./smoke-launch.cjs')({ entry: __filename, env })
    const page = await app.firstWindow({ timeout: 10000 }), errors = []
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => errors.push(error))
    await exercise(page, base)
    if (errors.length) throw new AggregateError(errors, 'Profile share renderer errors')
  } finally {
    try { await app?.close() } finally {
      await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
    }
  }
}

if (process.versions.electron) hiddenHost().catch(error => { console.error(error); require('electron').app.exit(1) })
else if (require.main === module) test().then(() => console.log('Profile share UI passed: selective JSON, code permission, conflicts, backups and legacy export'))
  .catch(error => { console.error(error); process.exitCode = 1 })
