'use strict'
// node backend/mermaid-ui-smoke.cjs [--standalone]
// FORGE_UPDATE_SMOKE_ROOT selects an assembled desktop unless --standalone is explicit.
// FORGE_MERMAID_CAPTURE=<prefix> saves <prefix>-flowchart.png, <prefix>-sequence.png and <prefix>-dark.png.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http')
const {once} = require('node:events'), {randomUUID} = require('node:crypto'), {fileURLToPath} = require('node:url')

const flow = 'flowchart LR\n  A[收到申请] --> B[审核资料]\n  B --> C[发送结果]'
const broken = 'flowchart LR\n  X[缺少右括号'
const sequence = 'sequenceDiagram\n  Client->>Server: Request\n  Server-->>Client: Response'
const ordinary = 'const example = "flowchart LR";'
const fence = (language,source)=>'```'+language+'\n'+source+'\n```'
// Hold a complete, valid fence while the *message* is still streaming.
const first = fence('mermaid',flow)+'\n\n'
const rest = [fence('mermaid',broken),fence('js',ordinary),fence('mermaid',sequence),'`./diagrams.md`'].join('\n\n')

async function checkImage(block) {
  const image = block.locator('img.mermaid-diagram')
  await image.waitFor()
  await image.evaluate(async img=>{
    await img.decode()
    if (!img.complete || !img.naturalWidth || !img.naturalHeight) throw Error('Empty Mermaid image')
  })
  assert.equal(await block.locator('.mermaid-error, pre code:visible').count(),0)
  return image
}

async function checkResult(body) {
  const blocks = body.locator('.forge-mermaid')
  await blocks.nth(2).waitFor()
  assert.equal(await blocks.count(),3)
  const failed = blocks.nth(1)
  await failed.locator('.mermaid-error').waitFor()
  await failed.locator('pre code').waitFor()
  assert.equal(await failed.locator('pre code').textContent(),broken)
  assert.equal(await failed.locator('img.mermaid-diagram').count(),0)
  const js = body.locator('pre code').filter({hasText:ordinary})
  await js.waitFor()
  assert.equal(await js.textContent(),ordinary)
  assert.equal(await js.evaluate(el=>!!el.closest('.forge-mermaid')),false)
  await checkImage(blocks.first())
  await checkImage(blocks.last())
  assert.equal(await body.locator('.mermaid-error').count(),1)
  assert.equal(await body.locator('img.mermaid-diagram').count(),2)
  return blocks
}

async function checkCopy(page,block,source) {
  await block.hover()
  await block.locator('button.icon[title*="复制"]').click()
  await block.locator('button.icon[title="已复制"]').waitFor()
  assert.deepEqual(await page.evaluate(()=>window.mermaidCopies.splice(0)),[source])
}

async function checkControls(page,block,source) {
  const toggle = name=>block.locator('button').filter({hasText:new RegExp('^'+name+'$')})
  const code = block.locator('pre code')
  await checkCopy(page,block,source)
  await toggle('源码').click()
  await code.waitFor()
  assert.equal(await code.textContent(),source)
  assert.equal(await block.locator('img.mermaid-diagram:visible').count(),0)
  await checkCopy(page,block,source)
  await toggle('图表').click()
  await checkImage(block)
  await toggle('源码').waitFor()
}

async function captureBlock(block,filename) {
  const image = await checkImage(block)
  await block.evaluate(async el=>{
    await document.fonts.ready
    el.scrollIntoView({block:'center',behavior:'instant'})
  })
  const box = await image.boundingBox()
  assert(box && box.width>=120 && box.height>=Math.min(40,box.width/12),`Unexpected diagram size ${JSON.stringify(box)}`)
  await block.screenshot({path:filename,animations:'disabled'})
  console.log('Mermaid screenshot',filename)
}

async function test() {
  const launchDesktop = require('./smoke-launch.cjs')
  const {standaloneEnv} = require('./standalone-ui-smoke.cjs')
  const {profile,respond,text} = require('./fuse-smoke.cjs')
  const original = process.cwd(), id = randomUUID(), errors = [], gate = Promise.withResolvers()
  // profile() changes cwd and removes FORGE_* variables. Resolve both paths first.
  const capture = process.env.FORGE_MERMAID_CAPTURE && path.resolve(process.env.FORGE_MERMAID_CAPTURE)
  const customRoot = !process.argv.includes('--standalone') && process.env.FORGE_UPDATE_SMOKE_ROOT
  const releaseRoot = customRoot && path.resolve(customRoot)
  const root = releaseRoot || path.resolve(__dirname,'../.forge-runtime-standalone')
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-mermaid-')), cwd = path.join(base,'project')
  let app, page, isolated = false, turns = 0
  const server = http.createServer(async(req,res)=>{
    if (req.method!=='POST' || req.url!=='/v1/chat/completions') return res.writeHead(404).end()
    try {
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      if (!body.tools?.length) return respond(res,body,text('图表示例'))
      assert.equal(++turns,1)
      assert.equal(body.stream,true)
      const meta = {id:'chatcmpl-'+randomUUID(),object:'chat.completion.chunk',model:body.model,created:Math.floor(Date.now()/1000)}
      const send = (delta,finish_reason=null)=>res.write('data: '+JSON.stringify({...meta,choices:[{index:0,delta,finish_reason}]})+'\n\n')
      res.writeHead(200,{'Content-Type':'text/event-stream'})
      send(text(first))
      await gate.promise
      send({content:rest})
      send({},'stop')
      res.end('data: [DONE]\n\n')
    } catch (error) { errors.push(error.message); res.end() }
  })
  try {
    server.listen(0,'127.0.0.1'); await once(server,'listening')
    // Use the selected desktop's own broker and bundled FOMP, with only fixture paths in its environment.
    const env = standaloneEnv(base), dataDir = env.FORGE_DATA
    profile(base,cwd,dataDir,server.address().port,true)
    fs.writeFileSync(path.join(cwd,'diagrams.md'),fence('Mermaid',flow)+'\n\n'+fence('js',ordinary))
    fs.mkdirSync(path.join(base,'home'))
    fs.renameSync(path.join(base,'.omp'),path.join(base,'home','.omp'))
    const file = path.join(base,'home','.omp','agent','config.yml')
    const config = JSON.parse(fs.readFileSync(file,'utf8'))
    fs.writeFileSync(file,JSON.stringify({...config,models:{offline:true},advisor:{enabled:false}}))
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off',motion:'reduce'}))
    Object.assign(env,{HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost',
      FLOW_MCP_PORT:'0',FORGE_COMFY_PORT:'0',FORGE_DIRECTOR_PORT:'0'})
    if (releaseRoot) env.FORGE_UPDATE_SMOKE_ROOT = releaseRoot
    app = await launchDesktop({entry:__filename,env})
    page = await app.firstWindow()
    page.setDefaultTimeout(20000)
    page.on('pageerror',error=>errors.push(error.message))
    const info = await page.evaluate(()=>window.forge.call('info'))
    assert.equal(info.dataDir,dataDir)
    assert.equal(info.home,base)
    isolated = true
    assert.equal(info.privateAgent,path.join(base,'home','.omp','agent'))
    assert.equal(path.relative(root,fileURLToPath(page.url())),path.join('dist-v2','index.html'))
    await page.addInitScript(()=>{
      const copies = []
      Object.defineProperty(navigator,'clipboard',{value:{async writeText(text){copies.push(text)}}})
      window.mermaidCopies = copies
    })
    await page.evaluate(async({id,cwd})=>{
      await window.forge.call('titleSettings',{enabled:false,model:'demo-local/demo-root'})
      await window.forge.call('connect',{id,cwd})
      localStorage.setItem('forge.last',JSON.stringify(id))
    },{id,cwd})
    await page.reload()
    const chat = page.locator('.primary-view'), input = chat.locator('.oc-compose textarea:not([readonly])')
    const body = chat.locator('.oc-assistant .oc-markdown').last()
    await input.fill('展示流程图、代码和时序图'); await input.press('Enter')
    await chat.locator('.oc-stop').waitFor()
    const pending = body.locator('pre code')
    await pending.waitFor()
    assert.equal(await pending.textContent(),flow)
    assert.equal(await body.locator('img.mermaid-diagram, .mermaid-error').count(),0)
    gate.resolve()
    await chat.locator('.oc-stop').waitFor({state:'hidden'})
    const blocks = await checkResult(body)
    assert.deepEqual(await page.evaluate(()=>window.mermaidCopies),[],'Clipboard stub was not installed or already used')
    await checkControls(page,blocks.first(),flow)
    await checkCopy(page,blocks.nth(1),broken)
    await checkControls(page,blocks.last(),sequence)
    // Reopen from history without the live worker or the previous renderer's blob URLs.
    await page.evaluate(id=>window.forge.call('release',{id}),id)
    await page.reload()
    const reopened = await checkResult(body)
    if (capture) {
      await captureBlock(reopened.first(),capture+'-flowchart.png')
      await captureBlock(reopened.last(),capture+'-sequence.png')
    }
    await page.evaluate(()=>{ document.documentElement.dataset.theme = 'dark' })
    await page.keyboard.press('Control+Shift+A')
    await page.locator('.ch-card').filter({hasText:'diagrams.md'}).click()
    const article = page.locator('.ch-markdown'), diagram = article.locator('.forge-mermaid')
    const image = await checkImage(diagram)
    assert.equal(await article.locator('pre code').textContent(),ordinary+'\n')
    if (capture) await captureBlock(diagram,capture+'-dark.png')
    const width = (await image.boundingBox()).width
    await diagram.getByRole('button',{name:'放大图表'}).click()
    assert((await image.boundingBox()).width>width)
    await diagram.getByRole('button',{name:'适应宽度'}).click()
    assert.equal((await image.boundingBox()).width,width)
    await checkControls(page,diagram,flow)
    assert.equal(turns,1)
    assert.deepEqual(errors,[])
    console.log('Mermaid UI OK: streaming, flowchart, sequence, isolated error, ordinary code, toggle, copy, reload, Markdown artifact and zoom',page.url())
  } catch (error) {
    console.error({turns,errors},await page?.locator('.primary-view').innerText({timeout:1000}).catch(()=>''))
    throw error
  } finally {
    gate.resolve()
    if (isolated && !page.isClosed()) await page.evaluate(async()=>{
      const workers = await window.forge.call('workers')
      await Promise.allSettled(workers.filter(w=>w.busy).map(w=>window.forge.call('release',{id:w.id,expected:w,interrupt:true})))
      await window.forge.call('shutdown')
    }).catch(()=>{})
    await app?.close().catch(()=>{})
    process.chdir(original); server.close(); server.closeAllConnections()
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:150})
  }
}

if (process.versions.electron) {
  const releaseRoot = process.env.FORGE_UPDATE_SMOKE_ROOT
  require('./smoke-host.cjs').start(releaseRoot ? {release:true,releaseRoot} : {standalone:true})
} else test().catch(error=>{ console.error(error.stack); process.exitCode=1 })
