'use strict'
// Hidden Electron + isolated OMP with a loopback stream held mid-formula.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http')
const { once } = require('node:events'), { randomUUID } = require('node:crypto'), assert = require('node:assert/strict')

async function checkCopy(page,body,source) {
  // Keep both navigator.clipboard and copy events local to the disposable renderer.
  await page.evaluate(()=>{
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{async writeText(text){window.lastCopy=text}}})
  })
  const formulas = body.locator('[data-math-source]')
  const expected = source.split('\n\n')
  for (const [index,value] of [[0,expected[1]],[3,'$x_i$'],[4,'\\(y^2\\)'],[5,expected[5]]]) {
    const formula = formulas.nth(index)
    await formula.hover()
    const button = formula.getByRole('button',{name:'复制公式（LaTeX）'})
    await button.click()
    assert.equal(await page.evaluate(()=>window.lastCopy),value)
    assert.equal(await button.getAttribute('title'),'已复制')
  }
  const glyphs = formulas.first().locator('.katex-html')
  await glyphs.scrollIntoViewIfNeeded()
  const from = await glyphs.locator('.mfrac').first().boundingBox()
  const to = await glyphs.locator('.boxpad').first().boundingBox()
  await page.mouse.move(from.x+from.width/2,from.y+from.height*.25)
  await page.mouse.down()
  await page.mouse.move(to.x+to.width*.8,to.y+to.height*.5,{steps:12})
  await page.mouse.up()
  const dragged = await body.evaluate(el=>{
    const data = new DataTransfer()
    el.dispatchEvent(new ClipboardEvent('copy',{bubbles:true,cancelable:true,clipboardData:data}))
    return data.getData('text/plain')
  })
  assert.equal(dragged,expected[1])
  const copies = await body.evaluate(el=>{
    const formulas = el.querySelectorAll('[data-math-source]')
    const selection = window.getSelection()
    function copy(start,offset,end,limit) {
      selection.setBaseAndExtent(start,offset,end,limit)
      const original = selection.toString()
      const data = new DataTransfer()
      const event = new ClipboardEvent('copy',{bubbles:true,cancelable:true,clipboardData:data})
      el.dispatchEvent(event)
      if (original !== selection.toString()) throw Error('Copy changed selection')
      return event.defaultPrevented ? data.getData('text/plain') : null
    }
    const firstText = node=>document.createTreeWalker(node,NodeFilter.SHOW_TEXT).nextNode()
    const first = firstText(formulas[0].querySelector('.mfrac .mord'))
    const end = firstText(formulas[2].querySelector('.boxpad .mord'))
    const title = firstText(el.querySelector('p'))
    const mixed = formulas[3].closest('p')
    const inputs = [copy(first,0,first,1), copy(end,1,first,0),
      copy(title,1,end,1), copy(mixed,0,mixed,mixed.childNodes.length),copy(title,0,title,1)]
    selection.removeAllRanges()
    return inputs
  })
  assert.deepEqual(copies,[expected[1],expected.slice(1,4).join('\n\n'),
    source.slice(1,source.indexOf('\n\n行内')),expected[4].replaceAll('`',''),null])
  console.log('Formula copy OK: original delimiters, partial, backward, mixed paragraphs and ordinary selection')
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-math-'))
  const dataDir = path.join(base,'data'), cwd = path.join(base,'project'), id = randomUUID()
  const launchDesktop = require('./smoke-launch.cjs'), {respond,text} = require('./fuse-smoke.cjs')
  const {privateProfile,openDaemon} = require('./empty-chat-smoke.cjs')
  const capture = process.env.FORGE_MATH_CAPTURE
  const gate = Promise.withResolvers(), errors = []
  const first = '计算结果\n\n\\[\n\\frac{330}{2918.64}=\\boxed{0.1131}'
  const rest = '\n\\]\n\n\\[\n2918.64+114\\times7.18=3737.16\n\\]\n\n\\[\n\\frac{330}{3737.16}=\\boxed{0.0883}\n\\]\n\n行内 $x_i$ 和 \\(y^2\\)，报价 $33 和 $100。`$code$`\n\n$$'+'a_i+'.repeat(100)+'b$$\n\n```latex\n\\[x\\]\n```'
  let app, page, daemon, turns = 0
  const server = http.createServer(async(req,res)=>{
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    try {
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      if (!body.tools?.length) return respond(res,body,text('公式演示'))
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
    Object.assign(process.env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,TEMP:base,TMP:base})
    server.listen(0,'127.0.0.1'); await once(server,'listening')
    privateProfile(base,cwd,dataDir,server.address().port)
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    daemon = await openDaemon(dataDir,()=>{})
    await daemon.call('titleSettings',{enabled:false,model:'demo-local/demo-root'})
    app = await launchDesktop({entry:__filename})
    page = await app.firstWindow()
    page.setDefaultTimeout(18000)
    page.on('pageerror',e=>errors.push(e.message))
    page.on('console',m=>{ if (/Failed to decode downloaded font|Refused to load the font|OTS parsing error/i.test(m.text())) errors.push(m.text().slice(0,180)) })
    assert.equal((await page.evaluate(()=>window.forge.call('info'))).dataDir,dataDir)
    await page.evaluate(async({id,cwd})=>{
      await window.forge.call('connect',{id,cwd})
      localStorage.setItem('forge.last',JSON.stringify(id))
    },{id,cwd})
    await page.reload()
    const chat = page.locator('.primary-view'), input = chat.locator('.oc-compose textarea:not([readonly])')
    const body = chat.locator('.oc-assistant .oc-markdown').last()
    await input.fill('展示计算结果'); await input.press('Enter')
    await body.locator('.math-pending').waitFor()
    assert.equal(await body.locator('.math-pending').textContent(),first.split('\n\n')[1])
    assert.equal(await body.locator('.katex').count(),0)
    gate.resolve()
    await body.locator('.math-display').nth(3).waitFor()
    await chat.locator('.oc-stop').waitFor({state:'hidden'})
    for (const theme of ['light','dark']) {
      if (theme === 'dark') await page.reload()
      await body.locator('.math-display').nth(3).waitFor()
      const result = await body.evaluate(async(el,theme)=>{
        document.documentElement.dataset.theme = theme
        const formula = el.querySelector('.katex'), long = el.querySelectorAll('.math-display')[3]
        const color = getComputedStyle(formula).color
        const fonts = await Promise.all(['Main','Math','Size3'].map(async name => (await document.fonts.load(`${name==='Math'?'italic ':''}16px KaTeX_${name}`)).length))
        await document.fonts.ready
        for (const box of el.querySelectorAll('.math-display,.math-inline')) {
          if (getComputedStyle(box).overflowY !== 'hidden' || (box !== long && box.scrollWidth > box.clientWidth)) {
            throw Error(`Unexpected scrollbar ${box.className} ${box.clientWidth}/${box.scrollWidth}`)
          }
        }
        return {color,fonts,match:color===getComputedStyle(el).color, contained:el.scrollWidth<=el.clientWidth+1,
          scroll:long.scrollWidth>long.clientWidth && getComputedStyle(long).overflowX==='auto',
          boxes:el.querySelectorAll('.fbox').length, fractions:el.querySelectorAll('.frac-line').length,
          inline:el.querySelectorAll('.math-inline').length, prices:el.textContent.includes('$33 和 $100'),
          code:Array.from(el.querySelectorAll('code'),node=>node.textContent)}
      },theme)
      console.log(theme,result)
      assert.deepEqual(result,{color:theme==='light'?'rgb(36, 39, 46)':'rgb(229, 230, 233)',fonts:[1,1,1],match:true,contained:true,scroll:true,boxes:2,fractions:2,inline:2,prices:true,code:['$code$','\\[x\\]']})
      if (capture) await body.screenshot({path:capture+'-'+theme+'.png',animations:'disabled'})
      await checkCopy(page,body,first+rest)
    }
    assert.deepEqual(errors,[])
    assert.equal(turns,1)
    console.log('Math UI OK',page.url())
  } catch (error) { console.error(errors,await page?.locator('.primary-view').innerText({timeout:1000}).catch(()=>'')); throw error }
  finally {
    gate.resolve()
    try { try { await app?.close() } finally { await daemon?.close() } }
    finally {
      process.chdir(original); server.close(); server.closeAllConnections()
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:160})
    }
  }
}
if (process.versions.electron) require('./smoke-host.cjs').start(process.env.FORGE_UPDATE_SMOKE_ROOT?{release:true,releaseRoot:process.env.FORGE_UPDATE_SMOKE_ROOT}:{standalone:true})
else test().catch(error=>{console.error(error.stack);process.exitCode=1})
