'use strict'
// node backend/client-update-ui-smoke.cjs — both built desktops, their own brokers, no downloads.
// FORGE_UPDATE_SMOKE_ROOT selects one assembled release or Nightly. FORGE_UPDATE_SCREENSHOT saves its About dialog.
const assert = require('node:assert/strict')
const {EventEmitter,once} = require('node:events')
const {Readable} = require('node:stream')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const {fileURLToPath} = require('node:url')
const {version} = require('../package.json')
const {nightlyBase} = require('./update-fetch.cjs')
const {historyName,historyBytes} = require('./update-history.cjs')
const author = 'https://github.com/revaraver', project = `${author}/revar_forge`
const releases = `${project}/releases`
const latest = `${releases}/latest/download/update.json`
const increment = value=>value.replace(/\d+$/,patch=>String(Number(patch)+1))
const nextVersion = increment(version), patchVersion = increment(nextVersion), partialVersion = increment(patchVersion)
const nightlyCommit = 'd'.repeat(40)
function nightlyEntries(current) {
  const first = nightlyBase(current)?Number(current.split('-nightly.')[1])+1:5
  const entries = [
    {version:`${nextVersion}-nightly.${first+1}`,body:'Nightly 更新说明正文'},
    {version:`${nextVersion}-nightly.${first}`,body:'改进 Nightly 下载进度显示'}
  ]
  if(nightlyBase(current)) entries.push({version:current,body:'已安装的 Nightly 说明'})
  return entries
}
const historyURL = target=>`${releases}/download/${nightlyBase(target)?'nightly':`v${target}`}/${historyName(target)}`
const baseURL = `${releases}/download/v${version}/nightly-base.json`
const nightlyURL = `${releases}/download/nightly/nightly-v2.json`
const catalogURL = target=>`${releases}/download/v${target}/versions.json`
const builtIn = require('./update-catalog.cjs').bundled[0].version
const notesBody = '修复下载问题\n<img src=x onerror=alert(1)> [链接](https://example.com)'
const patchBody = '改进版本管理\n支持多步增量更新'
const prefix = 'forge-client-update-ui-'
const customRoot = process.env.FORGE_UPDATE_SMOKE_ROOT && path.resolve(process.env.FORGE_UPDATE_SMOKE_ROOT)
const builds = {
  standalone: {root:path.resolve(__dirname,'../.forge-runtime-standalone'), label:'开发版'},
  release: {root:customRoot||path.resolve(__dirname,'../.forge-runtime-release/revar_forge'), label:'正式版'}
}

// Only the desktop needs an outgoing socket, to the private broker's named pipe.
function isolate(pipe) {
  const {HOME,USERPROFILE,FORGE_PRIVATE_ROOT,FORGE_DATA,HERMES_HOME,FORGE_UPDATE_SMOKE} = process.env
  assert(path.isAbsolute(HOME) && path.basename(HOME).startsWith(prefix))
  assert.equal(USERPROFILE,HOME)
  assert.equal(FORGE_PRIVATE_ROOT,HOME)
  assert.equal(FORGE_DATA,path.join(HOME,'data'))
  assert.equal(HERMES_HOME,path.join(HOME,'hermes-home'))
  process.chdir(HOME)
  const {Socket} = require('node:net'), connect = Socket.prototype.connect
  Socket.prototype.connect = function(...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0]
    assert(pipe && (typeof options==='string' ? options : options.path)===pipe,'Unexpected socket connection')
    return connect.apply(this,args)
  }
  return builds[FORGE_UPDATE_SMOKE].root
}

function signedManifests(root) {
  const {generateKeyPairSync,sign} = require('node:crypto')
  const {publicKey,privateKey} = generateKeyPairSync('ed25519')
  // Substitute the built desktop's key only in this disposable Electron process.
  const key = require.resolve(path.join(root,'backend/update-key.cjs'))
  require.cache[key] = {loaded:true,exports:publicKey}
  const {signedBytes,nightlyBytes,baseBytes,BASE_FILE,packageName,deltaName,deltaIndex} = require('./update-fetch.cjs')
  const {catalogBytes} = require('./update-catalog.cjs')
  const signed = manifest=>{
    const signature = sign(null,signedBytes(manifest),privateKey).toString('base64')
    return Buffer.from(JSON.stringify({...manifest,signature}))
  }
  const responses = new Map()
  const nightlyKey = generateKeyPairSync('ed25519')
  require.cache[require.resolve(path.join(root,'backend/nightly-key.cjs'))] = {loaded:true,exports:nightlyKey.publicKey}
  function history({version,sha256},entries,key) {
    const fields = {version,sha256,entries}
    const signature = sign(null,historyBytes(fields),key).toString('base64')
    responses.set(historyURL(version),Buffer.from(JSON.stringify({...fields,signature})))
  }
  const entries = nightlyEntries(require(path.join(root,'package.json')).version)
  const nightlyVersion = entries[0].version
  const nightly = {version:nightlyVersion,from:version,file:`revar_forge-v${nightlyVersion}-windows-x64.delta`,
    size:256*1024,sha256:'e'.repeat(64),commit:nightlyCommit,baseSha256:'f'.repeat(64),baseSize:512*1024,notes:entries[0].body}
  history(nightly,entries,nightlyKey.privateKey)
  responses.set(nightlyURL,Buffer.from(JSON.stringify({...nightly,
    signature:sign(null,nightlyBytes(nightly),nightlyKey.privateKey).toString('base64')})))
  const base = {version,file:BASE_FILE,sha256:nightly.baseSha256,size:nightly.baseSize}
  responses.set(baseURL,Buffer.from(JSON.stringify({...base,signature:sign(null,baseBytes(base),privateKey).toString('base64')})))
  function release(target,from,fullPackage=true) {
    const url = `${releases}/download/v${target}`
    const full = {version:target,file:packageName(target),size:128.5*1024**2,sha256:'a'.repeat(64)}
    responses.set(`${url}/update.json`,signed(full))
    const notes = target===patchVersion?patchBody:target===nextVersion?notesBody:`v${target} 发布说明`
    responses.set(`${url}/update-v2.json`,signed({...full,notes}))
    if(target===patchVersion){
      const stable = [{version:target,body:notes},{version:nextVersion,body:notesBody}]
      if(version!==builtIn) stable.push({version,body:`v${version} 发布说明`})
      history(full,stable,privateKey)
    }
    if(target===partialVersion) responses.set(historyURL(target),null)
    if(from){
      const delta = {version:target,from,file:deltaName(target,from),
        size:384*1024,sha256:'b'.repeat(64),fullSha256:full.sha256,tree:'c'.repeat(64)}
      responses.set(`${url}/${deltaIndex(from)}`,signed(delta))
    }
    return {version:target,full:fullPackage,deltas:from?[from]:[]}
  }
  const rows = [release(nextVersion,version),release(version)]
  if(version!==builtIn) rows.push(release(builtIn))
  function catalog(rows) {
    const data = {version:rows[0].version,rows}
    const signature = sign(null,catalogBytes(data),privateKey).toString('base64')
    responses.set(catalogURL(data.version),Buffer.from(JSON.stringify({...data,signature})))
  }
  catalog(rows)
  const patchRows = [release(patchVersion,nextVersion,false),...rows]
  catalog(patchRows)
  catalog([release(partialVersion),...patchRows])
  if(version!==builtIn) catalog(rows.slice(1))
  return responses
}

function hiddenHost() {
  const host = require('./smoke-host.cjs')
  const {app,net,session,shell} = require('electron')
  const urls = []
  shell.openExternal = Object.assign(async url=>{urls.push(url)},{urls})
  const {FORGE_DATA,FORGE_UPDATE_SMOKE,FORGE_UPDATE_PIPE} = process.env
  const root = isolate(FORGE_UPDATE_PIPE)
  const desktop = path.join(FORGE_DATA,'desktop'), dist = path.join(root,'dist-v2')
  fs.mkdirSync(desktop,{recursive:true})
  app.setPath('userData',desktop)
  app.setPath('sessionData',desktop)
  app.setPath('downloads',process.env.HOME)
  app.commandLine.appendSwitch('disable-background-networking')
  app.commandLine.appendSwitch('disable-component-update')
  app.commandLine.appendSwitch('no-proxy-server')
  app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')
  app.once('ready',()=>{
    const local = session.defaultSession
    local.setPermissionRequestHandler((_contents,_permission,reply)=>reply(false))
    local.webRequest.onBeforeRequest(({url},reply)=>{
      const target = new URL(url)
      const file = target.protocol==='file:' && !target.host && path.relative(dist,fileURLToPath(target))
      const allowed = file && !path.isAbsolute(file) && !file.startsWith('..')
      reply({cancel:!allowed && !['about:','data:','blob:'].includes(target.protocol)})
    })
  })
  const manifests = signedManifests(root)
  const requests = []
  net.fetch = async url=>{
    requests.push(`fetch ${url}`)
    assert.fail(`Unexpected net.fetch: ${url}`)
  }
  net.request = Object.assign(({url,method='GET',redirect,credentials})=>{
    requests.push(url)
    assert(url===latest || manifests.has(url),`Unexpected net.request: ${url}`)
    assert.equal(method,'GET')
    assert.equal(redirect,'manual')
    assert.equal(credentials,'omit')
    const request = new EventEmitter()
    request.abort = ()=>request.emit('close')
    request.end = ()=>queueMicrotask(()=>{
      if(url===latest && net.request.latest!==403){
        if(net.request.latest==='offline') request.emit('error',Error('net::ERR_INTERNET_DISCONNECTED'))
        else request.emit('redirect',302,'GET',`${releases}/download/v${net.request.latest}/update.json`)
        request.emit('close')
      }else{
        const statusCode = url===latest?403:manifests.get(url)===null?404:200
        const body = manifests.get(url)??Buffer.alloc(0)
        const response = Readable.from([body])
        response.once('end',()=>request.emit('close'))
        request.emit('response',Object.assign(response,{statusCode,headers:{'content-length':String(body.length)}}))
      }
    })
    return request
  },{requests,latest:version})
  host.start({[FORGE_UPDATE_SMOKE]:true,releaseRoot:root})
}

async function check(channel) {
  const {root} = builds[channel]
  const {version:installed,forgeBase,forgeNotes} = require(path.join(root,'package.json'))
  const nightly = nightlyBase(installed)
  const viaBase = channel==='release' && (nightly || require(path.join(root,'runtime/lock.json')).localBuild)
  const label = nightly?'Nightly 实验版':builds[channel].label
  const nightlies = nightlyEntries(installed), nightlyVersion = nightlies[0].version
  const {until} = require('./empty-chat-smoke.cjs')
  const launchDesktop = require('./smoke-launch.cjs')
  const backend = path.join(root,'backend')
  assert.equal(nightly||installed,version,`${label}构建基线与源码不一致`)
  if(nightly){
    assert.equal(forgeBase,version)
    assert(forgeNotes?.trim(),'Nightly 缺少本版更新说明')
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(),prefix))
  let app,broker
  try {
    const env = require('./standalone-ui-smoke.cjs').standaloneEnv(base)
    if(customRoot) env.FORGE_UPDATE_SMOKE_ROOT = root
    Object.assign(env,{FORGE_UPDATE_SMOKE:channel,FORGE_LEGACY_OMP_AGENT:path.join(base,'.omp','agent'),
      FLOW_MCP_PORT:'0',FORGE_COMFY_PORT:'0',FORGE_DIRECTOR_PORT:'0'})
    // Own the broker even if the desktop fails before it opens its first window.
    const descriptor = path.join(env.FORGE_DATA,'broker.json')
    broker = require('node:child_process').spawn(path.join(root,'runtime/node/node.exe'),[__filename,'--broker'],
      {env,cwd:base,windowsHide:true,stdio:['ignore','inherit','inherit']})
    let failure
    broker.once('error',error=>{failure=error})
    await until(`${label}独立后台启动`,()=>{
      if(failure) throw failure
      assert.equal(broker.exitCode,null,`${label}独立后台提前退出`)
      return fs.existsSync(descriptor)
    },12000)
    const service = JSON.parse(fs.readFileSync(descriptor,'utf8'))
    assert.equal(service.pid,broker.pid)
    assert.equal(service.root,backend)
    assert(service.pipe.startsWith('\\\\.\\pipe\\forge-omp-'))
    env.FORGE_UPDATE_PIPE = service.pipe
    app = await launchDesktop({entry:__filename,env})
    const page = await app.firstWindow({timeout:15000}), errors = []
    page.setDefaultTimeout(10000)
    page.on('pageerror',e=>errors.push(e.message))
    const button = (scope,name)=>scope.getByRole('button',{name,exact:true})
    const settings = button(page.locator('.on-footer'),'设置')
    await settings.waitFor()
    assert.equal(fileURLToPath(page.url()),path.join(root,'dist-v2/index.html'))
    const info = await page.evaluate(()=>window.forge.call('info'))
    assert.equal(info.standalone,true)
    assert.equal(info.home,base)
    assert.equal(info.dataDir,env.FORGE_DATA)
    assert.equal(info.privateAgent,path.join(base,'home/.omp/agent'))
    assert.equal(info.ompPath,path.join(root,'runtime/omp/fomp.exe'))
    assert.deepEqual(info.archiveSources,{'omp-legacy':false,agy:false,hermes:false})
    const {global} = await page.evaluate(()=>window.forge.call('scopeGet'))
    assert.equal(global.approvalMode,channel==='release'?'always-ask':'yolo',`${label}首次启动审批模式`)

    await settings.click()
    const panel = page.getByRole('dialog',{name:'工作台设置'})
    await button(panel,'常规').click()
    await panel.getByRole('heading',{name:'常规',exact:true}).waitFor()
    await panel.getByRole('combobox',{name:'界面动效'}).waitFor()
    const selector = panel.getByRole('combobox',{name:'更新通道'})
    for(const control of [selector,button(panel,'检查更新'),button(panel,'版本管理'),panel.locator('.pf-update-notes,.pf-about')]){
      assert.equal(await control.count(),0,`常规页不应包含 ${control}`)
    }
    await button(panel,'关于').click()
    await panel.getByRole('heading',{name:'关于',exact:true}).waitFor()
    const about = panel.locator('.pf-about')
    await about.waitFor()
    const identity = await about.innerText()
    assert.match(identity,/revar Forge/)
    assert.match(identity,/revaraver/)
    const row = panel.locator('.pf-row').filter({has:button(page,'检查更新')})
    const title = row.locator('strong')
    await title.waitFor()
    assert.equal(await title.innerText(),`revar_forge v${installed} · ${label}`)
    const warning = panel.getByText('安装线上版本会覆盖这些改动',{exact:false})
    const modified = !!viaBase && !nightly
    assert.equal(await warning.isVisible(),modified)
    if(channel==='release' && process.env.FORGE_UPDATE_SCREENSHOT){
      await panel.screenshot({path:process.env.FORGE_UPDATE_SCREENSHOT,animations:'disabled'})
    }
    const external = ()=>app.evaluate(({shell})=>shell.openExternal.urls)
    assert.deepEqual(await external(),[])
    for(const url of [project,author]) await about.getByTitle(url,{exact:true}).click()
    await until('关于页打开项目和作者链接',async()=>(await external()).length>=2,5000)
    assert.deepEqual(await external(),[project,author])
    const current = row.getByRole('status').filter({hasText:'已是最新版本'})
    const localNotes = panel.locator('details').filter({hasText:`本版更新说明 · v${installed}`})
    assert.equal(await localNotes.locator('div').isVisible(),false)
    await localNotes.locator('summary').click()
    const notes = nightly?forgeNotes:fs.readFileSync(path.join(__dirname,'../src/release-notes.txt'),'utf8')
    assert.equal(await localNotes.locator('div').innerText(),notes.trim().replace(/\r\n/g,'\n'))
    await localNotes.locator('summary').click()
    const signedNotes = target=>panel.locator('.pf-update-notes').filter({has:page.getByText(`${target} 更新说明 · 签名已验证`,{exact:true})})
    async function checkHistory(target,expected) {
      const history = signedNotes(`v${installed} → v${target}`)
      await history.waitFor()
      const groups = history.locator('details')
      assert.deepEqual(await groups.locator('summary').allInnerTexts(),expected.map(entry=>`v${entry.version}`))
      assert.deepEqual(await groups.locator('div').allInnerTexts(),expected.map(entry=>entry.body))
      assert.equal(await history.locator('a,img,[role=status]').count(),0)
      if (target===nightlyVersion && process.env.FORGE_UPDATE_SCREENSHOT) {
        await history.screenshot({path:process.env.FORGE_UPDATE_SCREENSHOT.replace(/\.png$/,'-history.png'),animations:'disabled'})
      }
      const first = groups.first()
      await first.locator('summary').click()
      assert.equal(await first.locator('div').isVisible(),false)
      assert(await groups.last().locator('div').isVisible())
      await first.locator('summary').click()
      assert(await first.locator('div').isVisible())
    }
    const requests = ()=>app.evaluate(({net})=>net.request.requests)
    assert.equal(await selector.inputValue(),'stable')
    await panel.getByText('Stable 只接收正式版更新',{exact:false}).waitFor()
    assert.equal(await current.isVisible(),false)
    assert.deepEqual(await requests(),[])
    await button(row,'检查更新').click()
    const firstCheck = [latest]
    if(nightly){
      await button(row,'准备还原正式版').waitFor()
      await panel.getByText('降级不会回退数据',{exact:false}).waitFor()
      await signedNotes(`v${version}`).waitFor()
      assert.equal(await signedNotes(`v${version}`).locator('details').count(),0)
      firstCheck.push(`${releases}/download/v${version}/update-v2.json`,baseURL)
    }else await current.waitFor()
    assert.deepEqual(await requests(),firstCheck)
    const serveLatest = target=>app.evaluate(({net},target)=>{net.request.latest=target},target)
    const manager = panel.getByRole('region',{name:'版本管理'})
    const select = target=>button(manager,`选择 v${target}`)
    const refresh = button(manager,'刷新列表')
    const source = manager.getByRole('status')
    await serveLatest('offline')
    await button(row,'版本管理').click()
    await source.filter({hasText:'内置'}).waitFor()
    assert.match(await source.innerText(),/网络/)
    await select(builtIn).waitFor()
    assert(await refresh.isEnabled())
    await serveLatest(403)
    await refresh.click()
    await source.filter({hasText:'403'}).waitFor()
    assert.match(await source.innerText(),/内置/)
    await select(builtIn).waitFor()
    await serveLatest(builtIn)
    await refresh.click()
    await select(builtIn).waitFor()
    assert.deepEqual(await requests(),[...firstCheck,latest,latest,latest])
    await button(row,'版本管理').click()
    await serveLatest(nextVersion)
    if(channel==='release'){
      const checked = (await requests()).length
      await button(row,'检查更新').click()
      const delta = viaBase?'基线还原及增量 896 KiB':'增量 384 KiB'
      await row.getByRole('status').filter({hasText:`发现正式版 v${nextVersion}，${delta}，完整包 128.5 MiB。`}).waitFor()
      for(const name of ['下载增量更新','改用完整包']){
        const action = button(row,name)
        await action.waitFor()
        assert(await action.isEnabled(),`${name}按钮应可用`)
      }
      const onlineNotes = signedNotes(`v${nextVersion}`)
      await onlineNotes.getByText('修复下载问题',{exact:false}).waitFor()
      assert.equal(await onlineNotes.locator('div').innerText(),notesBody)
      assert.equal(await onlineNotes.locator('a,img,details,[role=status]').count(),0)
      // With a modified install the planner also prices a route starting at a clean ZIP.
      const deltaURL = `${releases}/download/v${nextVersion}/delta-v${version}.json`
      const expected = [latest,`${releases}/download/v${nextVersion}/update-v2.json`,catalogURL(nextVersion),deltaURL]
      if(viaBase) expected.push(baseURL,deltaURL,`${releases}/download/v${version}/update-v2.json`)
      assert.deepEqual((await requests()).slice(checked),expected)
    }else{
      await panel.getByText(root,{exact:true}).waitFor()
    }
    await serveLatest(patchVersion)
    const opened = (await requests()).length
    await button(row,'版本管理').click()
    await select(patchVersion).waitFor()
    assert.equal(await source.count(),0)
    assert.deepEqual((await requests()).slice(opened),[latest,catalogURL(patchVersion)])
    await serveLatest(403)
    await refresh.click()
    await source.filter({hasText:'403'}).waitFor()
    assert.match(await source.innerText(),/缓存/)
    await select(patchVersion).waitFor()
    await serveLatest(patchVersion)
    await refresh.click()
    await source.waitFor({state:'hidden'})
    await select(version).waitFor()
    assert.deepEqual((await requests()).slice(opened+2),[latest,latest,catalogURL(patchVersion)])
    assert.equal(await select(version).isDisabled(),!nightly)
    await select(patchVersion).click()
    const route = channel!=='release'?'重建路径：':viaBase?`先还原正式基线，再增量更新：v${version} → `:`更新路径：v${version} → `
    await panel.getByText(`${route}v${nextVersion} → v${patchVersion}`,{exact:true}).waitFor()
    await checkHistory(patchVersion,[{version:patchVersion,body:patchBody},{version:nextVersion,body:notesBody}])
    assert.equal((await requests()).filter(url=>url===historyURL(patchVersion)).length,1)
    assert(await select(patchVersion).isDisabled())
    assert.equal(await row.getByRole('button',{name:/完整包/}).count(),0)
    assert(await button(row,channel==='release'?'下载增量更新':'另存独立版').isEnabled())
    if(channel!=='release'){
      await select(nextVersion).click()
      await button(row,'下载完整包 128.5 MiB').waitFor()
      assert.equal(await row.getByRole('button',{name:/另存独立版|安装|重启/}).count(),0)
    }
    const before = await requests()
    await selector.selectOption('nightly')
    await panel.getByText('Nightly 同时接收正式版和实验版更新',{exact:false}).waitFor()
    await panel.getByText('Nightly 是实验版',{exact:false}).waitFor()
    assert.equal(await panel.locator('.pf-update-notes[open]').count(),0)
    assert.deepEqual(await requests(),before)
    // A final release outranks the previews with the same numeric version.
    await serveLatest(nextVersion)
    await button(row,'检查更新').click()
    await row.getByRole('status').filter({hasText:`发现正式版 v${nextVersion}，`}).waitFor()
    await signedNotes(`v${nextVersion}`).getByText('修复下载问题',{exact:false}).waitFor()
    assert.equal(await selector.inputValue(),'nightly')
    assert.equal(await panel.locator('.pf-nightly-meta').count(),0)
    assert.equal(await button(row,'下载 Nightly').count(),0)
    assert(await button(row,channel==='release'?'下载增量更新':'下载完整包 128.5 MiB').isEnabled())
    assert(await select(nextVersion).isEnabled(),'仍可在版本管理中明确选择正式版并切回 Stable')
    if(channel==='release') await panel.getByText(`${route}v${nextVersion}`,{exact:true}).waitFor()
    const checked = await requests()
    const stableRequests = checked.slice(before.length)
    for(const url of [latest,nightlyURL,`${releases}/download/v${nextVersion}/update-v2.json`]){
      assert.equal(stableRequests.filter(request=>request===url).length,1,url)
    }
    await serveLatest(version)
    await button(row,'检查更新').click()
    await row.getByRole('status').filter({hasText:`发现 Nightly v${nightlyVersion}，合计`}).waitFor()
    assert.equal(await selector.inputValue(),'nightly')
    await panel.getByText(`正式基线 v${version}`,{exact:true}).waitFor()
    await panel.getByText(`提交 ${nightlyCommit}`,{exact:true}).waitFor()
    await panel.getByText('首次下载需缓存正式基线 512 KiB',{exact:false}).waitFor()
    await checkHistory(nightlyVersion,nightlies.slice(0,2))
    assert.equal(await warning.isVisible(),modified)
    assert(await button(row,channel==='release'?'下载 Nightly':'另存独立版').isEnabled())
    assert.equal(await row.getByRole('button',{name:/完整包|安装|重启/}).count(),0)
    const baseRequests = version===builtIn ? [] : [catalogURL(version)]
    baseRequests.push(`${releases}/download/v${version}/update-v2.json`)
    const expected = [latest,nightlyURL,...channel==='release'?[]:baseRequests,historyURL(nightlyVersion)]
    assert.deepEqual((await requests()).slice(checked.length).sort(),expected.sort())
    await serveLatest('offline')
    await button(row,'检查更新').click()
    const partialWarning = panel.getByRole('status').filter({hasText:/正式版|Stable/}).filter({hasText:'网络'})
    await partialWarning.waitFor()
    assert.equal(await selector.inputValue(),'nightly')
    await row.getByRole('status').filter({hasText:`发现 Nightly v${nightlyVersion}，合计`}).waitFor()
    assert(await button(row,channel==='release'?'下载 Nightly':'另存独立版').isEnabled())
    await select(nextVersion).click()
    await signedNotes(`v${nextVersion}`).getByText('修复下载问题',{exact:false}).waitFor()
    assert.equal(await selector.inputValue(),'stable')
    assert.equal(await partialWarning.count(),0)
    assert.equal(await panel.getByText('Nightly 更新说明正文',{exact:true}).count(),0)
    assert.equal(await panel.getByText('Nightly 是实验版',{exact:false}).count(),0)
    assert.equal(await warning.isVisible(),modified)
    await serveLatest(partialVersion)
    await button(row,'检查更新').click()
    const partial = signedNotes(`v${partialVersion}`)
    await partial.getByRole('status').filter({hasText:'仅获取到部分更新说明'}).waitFor()
    assert.equal(await partial.locator('div').innerText(),`v${partialVersion} 发布说明`)
    assert.equal(await partial.locator('details').count(),0)
    assert((await requests()).includes(historyURL(partialVersion)))
    assert.deepEqual((await requests()).filter(url=>url.includes('api.github.com')),[])
    assert.deepEqual(await page.evaluate(()=>window.forge.call('workers')),[])
    assert.deepEqual(errors,[])
    await page.evaluate(()=>window.forge.call('shutdown'))
    await until(`${label}独立后台退出`,()=>broker.exitCode!==null,10000)
    assert.equal(broker.exitCode,0)
    console.log(`${label} v${installed} 关于页链接、检查更新、版本管理和 v${nextVersion} → v${patchVersion} 增量路径可用`)
    if(channel==='release') console.log(`${label} 再次检查 → v${nextVersion} 增量与完整包体积、下载选项均可见`)
  } finally {
    try { await app?.close() } finally {
      if(broker?.pid && broker.exitCode===null && broker.signalCode===null){
        broker.kill()
        await once(broker,'close')
      }
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:150})
    }
  }
}

async function test() {
  // smoke-launch resolves the executable from the local electron dependency.
  delete process.env.ELECTRON_OVERRIDE_DIST_PATH
  assert.equal(require('electron'),path.resolve(__dirname,'../node_modules/electron/dist/electron.exe'))
  if(customRoot) await check('release')
  else for(const channel of Object.keys(builds)) await check(channel)
}
if(process.versions.electron) hiddenHost()
else if(require.main===module){
  if(process.argv[2]==='--broker') require(path.join(isolate(),'backend/daemon.cjs'))
  else test().then(()=>process.exit(0),error=>{console.error(error);process.exit(1)})
}
