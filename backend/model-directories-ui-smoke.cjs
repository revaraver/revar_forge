'use strict'
// node backend/model-directories-ui-smoke.cjs [--installed] — FORGE_MODEL_CAPTURE is an optional PNG path.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const {fileURLToPath} = require('node:url')

function hiddenHost() {
  const host = require('./smoke-host.cjs'), {app} = require('electron')
  const {HOME,FORGE_DATA,FORGE_UPDATE_SMOKE_ROOT:releaseRoot} = process.env
  assert(path.basename(HOME).startsWith('forge-model-dirs-'))
  const desktop = path.join(FORGE_DATA,'desktop')
  fs.mkdirSync(desktop,{recursive:true})
  app.setPath('home',HOME)
  app.setPath('userData',desktop)
  app.setPath('sessionData',desktop)
  app.commandLine.appendSwitch('disable-background-networking')
  app.commandLine.appendSwitch('disable-component-update')
  app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')
  host.start(releaseRoot ? {release:true,releaseRoot} : {standalone:true})
}

async function test() {
  const {standaloneEnv} = require('./standalone-ui-smoke.cjs')
  const {privateProfile,openDaemon} = require('./empty-chat-smoke.cjs')
  const launch = require('./smoke-launch.cjs')
  const capture = process.env.FORGE_MODEL_CAPTURE && path.resolve(process.env.FORGE_MODEL_CAPTURE)
  const pkg = path.resolve(__dirname,process.argv.includes('--installed')?'../revar_forge':'../.forge-runtime-standalone')
  const original = process.cwd(), root = fs.mkdtempSync(path.join(os.tmpdir(),'forge-model-dirs-'))
  const base = path.join(root,'forge-model-dirs-profile')
  fs.mkdirSync(base)
  const data = path.join(base,'data'), cwd = path.join(base,'project')
  const first = {name:'SDXL 模型',path:path.join(base,'SDXL Models')}
  const second = {name:'语音模型',path:path.join(base,'Voice')}
  const edited = {name:'语音权重',path:path.join(base,'语音 Weights')}
  const samples = [first,second,edited], errors = []
  const file = item=>path.join(item.path,'weights.bin')
  function checkFiles() {
    for (const item of samples) assert.equal(fs.readFileSync(file(item),'utf8'),item.name)
  }
  let app, page, daemon, panel, projectId
  const rows = ()=>panel.locator('.model-directory-row')
  const action = (name,scope=panel)=>scope.locator(`[data-action="${name}"]`)
  const input = name=>panel.locator(`input[name="${name}"]`)
  const snapshot = ()=>daemon.call('scopeGet',{projectId,cwd})
  async function expand(level) {
    await page.locator('.os-levels [aria-pressed=true]').filter({hasText:level}).waitFor()
    const summary = panel.locator(':scope > summary').filter({hasText:'模型与权重目录'})
    await summary.waitFor()
    if (await panel.getAttribute('open')===null) await summary.click()
    await action('add').waitFor()
  }
  async function open(direct = false) {
    daemon = await openDaemon(data,()=>{})
    if (!projectId) ({projectId} = await daemon.call('projectEdit',{action:'create',name:'离线项目',cwd}))
    app = await launch({entry:__filename})
    page = await app.firstWindow()
    page.setDefaultTimeout(10000)
    page.on('pageerror',error=>errors.push(error.message))
    await page.locator('.forge-plugin-manage').waitFor()
    assert.equal(fileURLToPath(page.url()),path.join(pkg,'dist-v2','index.html'))
    const info = await page.evaluate(()=>window.forge.call('info'))
    assert.equal(info.standalone,true)
    assert.equal(info.home,base)
    assert.equal(info.dataDir,data)
    assert.equal(info.privateAgent,path.join(base,'home','.omp','agent'))
    if (direct) {
      await page.locator('.on-footer [title="设置"]').click()
      await page.locator('.pf aside').getByText('插件目录',{exact:true}).click()
      panel = page.locator('.pf details.model-directories')
      await expand('全局')
      return
    }
    await page.locator('.forge-plugin-manage').click()
    panel = page.getByRole('region',{name:'插件管理',exact:true}).locator('details.model-directories')
    await expand('全局配置')
  }
  async function close() {
    try { await app?.close() } finally { await daemon?.close() }
    app = page = daemon = panel = undefined
  }
  async function check(global,project) {
    const expected = project ?? global ?? []
    await input('name').waitFor({state:'detached'})
    await panel.locator('[data-action=add]:enabled').waitFor()
    for (const [i,item] of expected.entries()) {
      const row = rows().nth(i).filter({hasText:item.name}).filter({hasText:item.path})
      // The catalog refresh briefly disables every action after a scope update.
      await row.locator('[data-action=edit]:enabled').waitFor()
      assert.equal(await row.getAttribute('data-default')==='true',i===0)
      assert.equal(await action('default',row).isDisabled(),i===0)
    }
    await rows().nth(expected.length).waitFor({state:'detached'})
    const state = await snapshot()
    assert.deepEqual(state.global.modelDirs,global)
    assert.deepEqual(state.project.modelDirs,project)
    assert.deepEqual(state.config.modelDirs,project ?? global)
  }
  async function fill(name,folder) {
    await input('name').fill(name)
    await input('path').fill(folder)
    await action('save').click()
  }
  try {
    // Both children get the same allow-listed environment and private broker, including after restart.
    const env = standaloneEnv(base)
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env,env)
    privateProfile(base,cwd,data,1)
    fs.writeFileSync(path.join(data,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off',motion:'reduce'}))
    for (const item of samples) {
      fs.mkdirSync(item.path)
      fs.writeFileSync(file(item),item.name)
    }
    await open()
    await check(undefined)
    await action('add').click()
    await fill(`  ${first.name}  `,`  ${first.path}  `)
    await check([first])
    for (const [name,folder] of [['相对目录','models/weights'],[first.name.toLowerCase(),second.path],['重复路径',first.path.toLowerCase()]]) {
      await action('add').click()
      await fill(name,folder)
      await panel.getByRole('alert').waitFor()
      await action('cancel').click()
      await check([first])
    }
    // Exercise the real folder picker IPC without opening a native dialog.
    await app.evaluate(({dialog},folder)=>{
      dialog.showOpenDialog = async (_,options)=>{
        if (options.properties.join()!=='openDirectory') throw Error('Expected a directory picker')
        return {canceled:false,filePaths:[folder]}
      }
    },second.path)
    await action('add').click()
    await action('browse').click()
    await page.waitForFunction(folder=>document.querySelector('.model-directories input[name=path]')?.value===folder,second.path)
    await input('name').fill(second.name)
    await action('save').click()
    await check([first,second])
    await action('edit',rows().nth(1)).click()
    assert.equal(await input('name').inputValue(),second.name)
    assert.equal(await input('path').inputValue(),second.path)
    await fill(edited.name,edited.path)
    await check([first,edited])
    checkFiles()
    await action('default',rows().nth(1)).click()
    const ordered = [edited,first]
    await check(ordered)
    await close()
    await open()
    await check(ordered)
    if (capture) await panel.screenshot({path:capture,type:'png',scale:'css',animations:'disabled'})

    // An empty project list must keep masking global directories until inheritance is restored.
    await page.locator('.os-project-choice').selectOption(projectId)
    await expand('项目')
    await check(ordered)
    await action('remove',rows().first()).click()
    await check(ordered,[first])
    await action('remove',rows().first()).click()
    await check(ordered,[])
    checkFiles()
    await action('reset').click()
    await check(ordered)
    await page.locator('.os-levels').getByText('全局配置',{exact:true}).click()
    await expand('全局配置')
    await action('remove',rows().first()).click()
    await check([first])
    await action('reset').click()
    await check(undefined)
    checkFiles()
    await close()
    fs.writeFileSync(path.join(root,'forge.local.json'),JSON.stringify({modelDirs:[first]}))
    await open(true)
    await check([first])
    assert.equal((await snapshot()).modelDirsDefault,true)
    await panel.locator('[data-action=add]:enabled').waitFor()
    assert.equal(await action('reset').isDisabled(),true)
    await action('remove',rows().first()).click()
    await check([])
    await action('reset').click()
    await check([first])
    checkFiles()
    assert.deepEqual(await daemon.call('workers'),[])
    assert.deepEqual(errors,[])
    console.log('Model directories UI passed: add, validate, browse, edit, default, cold restart, remove, inherit, reset and preserve files')
  } catch (error) {
    console.error(errors,await page?.locator('body').innerText({timeout:800}).catch(()=>''))
    throw error
  } finally {
    try { await close() } finally {
      process.chdir(original)
      await fs.promises.rm(root,{recursive:true,force:true,maxRetries:12,retryDelay:150})
    }
  }
}
if (process.versions.electron) hiddenHost()
else test().catch(error=>{console.error(error.stack);process.exitCode=1})
