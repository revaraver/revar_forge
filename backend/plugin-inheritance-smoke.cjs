'use strict'
// node backend/plugin-inheritance-smoke.cjs — isolated plugin panel/AI inheritance UI smoke.
// Only the hidden desktop fixture and disposable profile are used; no real service is contacted.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const { randomUUID } = require('node:crypto'), assert = require('node:assert/strict')
const launchDesktop = require('./smoke-launch.cjs')
const { profile } = require('./fuse-smoke.cjs')

const sid = randomUUID()
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-plugin-inherit-'))
const cwd = path.join(base, 'project'), dataDir = path.join(base, 'data')
const original = process.cwd()
const pluginId = 'inherit-smoke-plugin', panelId = 'local_panel', title = '继承检查插件'
const UNRELATED_GLOBAL = 'unrelated-global'

function fixture() {
  const pluginDir = path.join(base, '.gemini', 'config', 'plugins', pluginId)
  const panelDir = path.join(pluginDir, 'sidecars', panelId)
  fs.mkdirSync(path.join(pluginDir, 'rules'), { recursive: true })
  fs.mkdirSync(panelDir, { recursive: true })
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({
    name: pluginId, displayName: title, version: '1.0.0',
    description: '隔离插件继承烟测', author: { name: 'smoke' },
  }))
  fs.writeFileSync(path.join(panelDir, 'sidecar.json'), JSON.stringify({
    has_web_ui: true, display_name: '本地静态面板', description: '离线静态页面',
    ui_config: { display_name: '本地静态面板', views: [{ path: '/', title: '本地静态面板' }] },
  }))
  fs.writeFileSync(path.join(panelDir, 'index.html'),
    '<!doctype html><meta charset="utf-8"><title>本地静态面板</title><h1>继承检查静态面板</h1>')
  fs.writeFileSync(path.join(pluginDir, 'rules', 'example.md'),
    '---\nalwaysApply: true\n---\n# 继承检查规则\n只读核对继承行为。\n')
}

async function run() {
  let app, page, safe = false
  const errors = [], externalRequests = []
  try {
    for (const key of Object.keys(process.env)) if (key.startsWith('FORGE_')) delete process.env[key]
    profile(base, cwd, dataDir, 1)
    // Never execute or read the real OMP binary/config. Plugin discovery still works locally.
    process.env.FORGE_OMP = path.join(base, 'no-omp.exe')
    fixture()
    fs.writeFileSync(path.join(dataDir, 'desktop-options.json'),
      JSON.stringify({ acceleration: false, tray: false, bell: 'off' }))
    const bucket = path.join(base, '.omp', 'agent', 'sessions', '-project')
    fs.mkdirSync(bucket, { recursive: true })
    const timestamp = new Date().toISOString()
    const header = { type: 'session', version: 3, id: sid, cwd, timestamp, title: '插件继承检查' }
    fs.writeFileSync(path.join(bucket, timestamp.replace(/[.:]/g, '-') + '_' + sid + '.jsonl'),
      [header, { id: '11111111', parentId: null, timestamp, type: 'message',
        message: { role: 'user', attribution: 'user', content: '插件继承检查', timestamp: Date.now() } }]
        .map(value => JSON.stringify(value)).join('\n') + '\n')
    app = await launchDesktop({
      env: { ...process.env, APPDATA: base, LOCALAPPDATA: base, XDG_CONFIG_HOME: base },
    })
    page = await app.firstWindow()
    page.setDefaultTimeout(16000)
    page.on('pageerror', error => errors.push(error.message))
    page.on('request', request => {
      if (/^https?:/i.test(request.url())) externalRequests.push(request.url())
    })
    assert.equal(await page.evaluate(async () => (await window.forge.call('info')).dataDir), dataDir)
    safe = true
    await page.evaluate(async ({ id, cwd }) => {
      await window.forge.call('scopeUpdate', { id, cwd, scope: 'global',
        patch: { theme: 'dark', instructions: '保留全局指令', plugins: { 'unrelated-global': { panel: true } } } })
      await window.forge.call('scopeUpdate', { id, cwd, scope: 'project',
        patch: { instructions: '保留项目指令' } })
      await window.forge.call('scopeUpdate', { id, cwd, scope: 'session',
        patch: { instructions: '保留会话指令' } })
    }, { id: sid, cwd })
    await page.evaluate(id => localStorage.setItem('forge.last', JSON.stringify(id)), sid)
    await page.reload()
    const manage = page.locator('.forge-plugin-manage')
    await manage.waitFor()
    await manage.click()
    await page.locator('.os-settings').waitFor()
    const levels = page.locator('.os-levels')
    const level = name => levels.getByRole('button', { name, exact: true })
    const globalTab = level('全局配置'), projectTab = level('项目'), sessionTab = level('会话')
    await globalTab.waitFor()
    assert.equal(await globalTab.getAttribute('aria-pressed'), 'true', 'plugin page must open on global scope')

    const plugin = page.locator('.op-plugin').filter({
      has: page.locator('.op-summary strong').filter({ hasText: title }),
    })
    await plugin.waitFor()
    const panelChoice = plugin.getByRole('group', { name: `${title} 面板`, exact: true })
    const aiChoice = plugin.getByRole('group', { name: `${title} AI`, exact: true })
    await panelChoice.waitFor()
    await aiChoice.waitFor()

    const snapshot = () => page.evaluate(({ id, cwd }) => window.forge.call('scopeGet', { id, cwd }), { id: sid, cwd })
    const click = (choice, name) => choice.getByRole('button', { name, exact: true }).click()
    async function check(choice, on, origin, reset, own) {
      await choice.locator('..').getByText(origin, {exact:true}).waitFor()
      await choice.locator('button[aria-pressed=true]:enabled').filter({hasText:on ? '开启' : '关闭'}).waitFor()
      assert.equal(await choice.getByRole('button', { name:reset, exact:true }).isEnabled(),own)
    }
    async function panel(on, origin, own=false, global=false) {
      await check(panelChoice,on,origin,global ? '恢复默认' : '恢复继承',own)
      const data = await snapshot()
      const list = await page.evaluate(target => window.forge.call('sidecars',target),{id:sid,cwd})
      const entry = list.find(item => item.pluginId === pluginId && item.sidecarId === panelId)
      assert.equal(entry.supported,true)
      assert.equal(entry.enabled,on)
      assert.equal(!!data.config.plugins?.[pluginId]?.panel,on)
      assert.equal(data.global.theme,'dark')
      assert.equal(data.global.instructions,'保留全局指令')
      assert.deepEqual(data.global.plugins[UNRELATED_GLOBAL],{panel:true})
      assert.equal(data.project.instructions,'保留项目指令')
      assert.equal(data.session.instructions,'保留会话指令')
    }
    const comfy = page.getByRole('group',{name:'Local ComfyUI AI、面板',exact:true})
    await comfy.waitFor()
    const article = page.locator('.op-plugin').filter({has:comfy})
    assert.equal(await article.locator('.op-heading .op-choice').count(),1)
    for(const width of [680,360]) {
      const manager = page.locator('.forge-plugins')
      await manager.evaluate((el,width)=>el.style.width=width+'px',width)
      for(const row of [article,plugin]) {
        const positions=await row.locator('.op-control').evaluateAll(controls=>controls.map(control=>{
          const label=control.querySelector('span').getBoundingClientRect()
          const choice=control.querySelector('.op-choice').getBoundingClientRect()
          const frame=control.closest('.op-heading').getBoundingClientRect()
          return [label.right,choice.left,choice.right,frame.right-choice.right,label.top+label.height/2-choice.top-choice.height/2,label.left-frame.left]
        }))
        for(const p of positions){
          assert.deepEqual(p.slice(0,3),positions[0].slice(0,3))
          assert(p[3]>0 && p[3]<18 && Math.abs(p[4])<1 && p[5]>0,JSON.stringify(p))
        }
      }
      await manager.evaluate(el=>el.style.removeProperty('width'))
    }
    const checkComfy=async (on,origin,own,global=false)=>{
      await check(comfy,on,origin,global?'恢复默认':'恢复继承',own)
      const grant=(await snapshot()).config.plugins['local-comfyui']
      assert.equal(grant.ai,on);assert.equal(grant.panel,on)
      assert.equal(path.basename(grant.path),'local-comfyui')
      const panels=await page.evaluate(id=>window.forge.call('sidecars',{id}),sid)
      assert.equal(panels.find(item=>item.pluginId==='local-comfyui').enabled,on)
    }
    await click(comfy,'开启');await checkComfy(true,'全局设置',true,true)
    await sessionTab.click();await checkComfy(true,'继承自全局',false)
    await click(comfy,'关闭');await checkComfy(false,'会话设置',true)
    await click(comfy,'恢复继承');await checkComfy(true,'继承自全局',false)
    await globalTab.click();await checkComfy(true,'全局设置',true,true)
    await click(comfy,'恢复默认');await check(comfy,false,'默认设置','恢复默认',false)
    console.log('Local ComfyUI combined toggle, session inheritance, panel visibility and multi-control alignment OK')
    await panel(false,'默认设置',false,true)
    await click(panelChoice,'开启')
    await panel(true,'全局设置',true,true)
    await click(aiChoice,'开启')
    await check(aiChoice,true,'全局设置','恢复默认',true)
    await projectTab.click()
    await panel(true,'继承自全局')
    await click(panelChoice,'关闭')
    await panel(false,'项目设置',true)
    await check(aiChoice,true,'继承自全局','恢复继承',false)
    assert.deepEqual((await snapshot()).project.plugins[pluginId],{panel:false})
    await sessionTab.click()
    await panel(false,'继承自项目')
    await click(panelChoice,'开启')
    await panel(true,'会话设置',true)
    await click(panelChoice,'恢复继承')
    await panel(false,'继承自项目')
    assert.equal((await snapshot()).session.plugins,undefined)
    await projectTab.click()
    await panel(false,'项目设置',true)
    await click(panelChoice,'恢复继承')
    await panel(true,'继承自全局')
    await sessionTab.click()
    await panel(true,'继承自全局')
    await plugin.locator('.op-summary').click()
    const rule=plugin.getByRole('group',{name:'规则 example',exact:true})
    await click(rule,'关闭')
    await check(rule,false,'会话设置','恢复继承',true)
    assert.equal((await snapshot()).session.rules[pluginId+':example'],false)
    await page.getByRole('button',{name:'恢复插件继承',exact:true}).click()
    await page.getByRole('button',{name:'确认应用',exact:true}).click()
    await panel(true,'继承自全局')
    assert.deepEqual((await snapshot()).session,{instructions:'保留会话指令'})
    await globalTab.click()
    await click(panelChoice,'恢复默认')
    await panel(false,'默认设置',false,true)
    await check(aiChoice,true,'全局设置','恢复默认',true)
    assert.deepEqual((await snapshot()).global.plugins[pluginId],{ai:true})
    // No Gemini plugin root, no original source after installation. Verify the
    // actual same-ID webview and Node process, not just the manager's switch.
    fs.renameSync(path.join(base, '.gemini'), path.join(base, 'unused-gemini'))
    const source = path.join(base, 'external', 'conversation-memo')
    const panelDir = path.join(source, 'sidecars', 'memo_panel')
    fs.mkdirSync(panelDir, { recursive: true })
    fs.writeFileSync(path.join(source, 'plugin.json'), JSON.stringify({ name: 'conversation-memo', displayName: '独立测试备忘' }))
    fs.writeFileSync(path.join(panelDir, 'sidecar.json'), JSON.stringify({ has_web_ui: true, command: 'node', args: ['main.mjs'] }))
    fs.writeFileSync(path.join(panelDir, 'main.mjs'), `
      import { SidecarApp } from 'sidecar_sdk'
      const app = new SidecarApp()
      app.page('/', () => '<h1>FORGE_FIXTURE_' + process.env.FORGE_SESSION_ID + '</h1>')
      app.run()
    `)
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ filePaths: [dir] })
      dialog.showMessageBox = async (_, opts) => {
        if (!opts.detail?.includes('conversation-memo') || !opts.detail.includes('main.mjs')) throw Error('Unexpected trust dialog')
        return { response: 1 }
      }
    }, source)
    const button = name => page.getByRole('button', {name, exact:true})
    await button('导入目录').click()
    await button('安装独立副本').click()
    const memo = page.locator('.op-plugin').filter({hasText:'独立测试备忘'})
    await memo.getByText(/Forge 已安装/).waitFor()
    const selected = (await snapshot()).global.plugins['conversation-memo']
    assert.deepEqual(selected, { path: path.join(dataDir,'plugins','conversation-memo'), panel:false, ai:false })
    assert.ok(fs.existsSync(path.join(panelDir,'main.mjs')))
    fs.renameSync(source, source + '-moved')
    await click(memo.getByRole('group', { name:'独立测试备忘 面板' }), '开启')
    await memo.getByRole('button', {name:'打开',exact:true}).click()
    const view = page.locator('webview[partition="forge-sidecars"][data-ready=true]')
    await view.waitFor({state:'attached'})
    const content = await app.evaluate(({ webContents }) => webContents.getAllWebContents()
      .find(w => w.getURL().startsWith('forge-panel://'))?.executeJavaScript('document.body.innerText'))
    assert.equal(content, 'FORGE_FIXTURE_' + sid)
    assert.deepEqual(externalRequests, [], 'test must not contact any external service')
    assert.deepEqual(errors, [])
    console.log('Electron OK: plugin panel/AI global-project-session inheritance, resets, independent same-ID install and running webview confirmed')
  } catch (error) {
    if (safe && page && !page.isClosed()) {
      console.error(errors, (await page.locator('body').innerText().catch(() => '')).slice(-1000))
    }
    throw error
  } finally {
    if (safe && page && !page.isClosed()) await page.evaluate(() => window.forge.call('shutdown')).catch(() => {})
    if (app) await app.close().catch(() => {})
    process.chdir(original)
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 })
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
