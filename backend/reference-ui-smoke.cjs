'use strict'
// node backend/reference-ui-smoke.cjs — real OMP history, no model calls or external file launches.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http')
const {once}=require('node:events'),{randomUUID}=require('node:crypto'),assert=require('node:assert/strict')
const launchDesktop=require('./smoke-launch.cjs'),{profile}=require('./fuse-smoke.cjs')

function history(base,cwd,text,paths){
  const id=randomUUID(),dir=path.join(base,'.omp','agent','sessions','-project')
  const start=Date.now()-2000,timestamp=new Date(start).toISOString()
  const rows=[{type:'session',version:3,id,cwd,timestamp,title:'离线交付文件'}]
  function add(message){
    const at=start+rows.length*1000
    rows.push({type:'message',id:String(rows.length).padStart(8,'0'),parentId:rows.length===1?null:rows.at(-1).id,
      timestamp:new Date(at).toISOString(),message:{...message,timestamp:at}})
  }
  add({role:'user',attribution:'user',content:'有哪些交付文件？'})
  add({role:'assistant',stopReason:'toolUse',content:paths.map((path,i)=>({type:'toolCall',name:'read',id:'read-'+i,arguments:{path}}))})
  for(const [i] of paths.entries())add({role:'toolResult',toolName:'read',toolCallId:'read-'+i,content:[{type:'text',text:'OK'}]})
  add({role:'assistant',content:[{type:'text',text}],provider:'demo-local',model:'demo-root',api:'openai-completions',stopReason:'stop',
    usage:{input:1,output:1,totalTokens:2,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}})
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,timestamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
  return id
}

async function test(){
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-refs-'))
  const dataDir=path.join(base,'data'),cwd=path.join(base,'project'),folder=path.join(cwd,'girl3')
  const directory=folder.replaceAll('\\','/')+'/',files=['girl3_final.png','girl3_drawn.png','girl3_draw_bgm.mp4']
  const markdown=[`交付文件（\`${directory}\`）：`,'- 成图：`girl3_final.png`（= `girl3_drawn.png`）','- 过程视频：`girl3_draw_bgm.mp4`','',
    '可修改 `girl3/draw3.py` 里改对应坐标/笔触；阴影/高光/腮红细化。文件 `missing.png`、`girl3/missing.py`，读写 read/write，详见 [资料](https://example.org)',
    '正文 girl3/draw3.py:8 与 girl3/lost.txt 和 girl3_drawn.png',
    '[新版五张参考图](out/CabinTegaki/Compare.jpg)'].join('\n')
  let app,page,safe=false,requests=0
  const errors=[],seen=new Set(),server=http.createServer((req,res)=>{
    seen.add(req.method+' '+req.url.split('?')[0].slice(0,90))
    if(req.method==='POST')requests++
    res.writeHead(404);res.end()
  })
  const call=method=>page.evaluate(m=>window.forge.call(m),method)
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');profile(base,cwd,dataDir,server.address().port)
    fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
    fs.mkdirSync(folder)
    const comparison=path.join(cwd,'out','CabinTegaki','Compare.jpg')
    fs.mkdirSync(path.dirname(comparison),{recursive:true});fs.writeFileSync(comparison,'')
    for(const name of [...files,'draw3.py'])fs.writeFileSync(path.join(folder,name),'')
    fs.writeFileSync(path.join(cwd,files[0]),'') // Even a bare name present in both directories stays plain text.
    const web='https://example.org/assets/light/codex-color.png?size=24#light',local=path.join(folder,files[0])
    const id=history(base,cwd,markdown,[web,local])
    app=await launchDesktop()
    page=await app.firstWindow();page.setDefaultTimeout(17000);page.on('pageerror',e=>errors.push(e.message))
    assert.equal((await call('info')).dataDir,dataDir);safe=true
    await app.evaluate(({app,shell})=>{
      app.referenceOpens=[]
      const file=async target=>{app.referenceOpens.push(['file',target]);return ''}
      const web=async target=>{app.referenceOpens.push(['web',target])}
      shell.openPath=file;shell.openExternal=web
      if(shell.openPath!==file||shell.openExternal!==web)throw Error('Could not intercept shell launches')
    })
    await page.evaluate(id=>{
      localStorage.setItem('forge.last',JSON.stringify(id))
    },id)
    await page.reload();await page.locator('.primary-view .oc-compose textarea:not([readonly])').waitFor()
    assert.deepEqual(await call('workers'),[])
    const message=page.locator('.primary-view .oc-assistant').last()
    async function checkClick(label,kind,expected,container=message){
      const link=container.getByRole('link',{name:label,exact:true})
      const title=await link.getAttribute('title')
      if(kind==='file'){
        assert(path.isAbsolute(title),title)
        assert.equal(path.relative(expected,title),'')
      }else assert.equal(title,expected)
      await link.click()
      const opened=await app.evaluate(async({app})=>{
        const deadline=Date.now()+5000
        while(!app.referenceOpens.length&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,40))
        return app.referenceOpens.splice(0)
      })
      assert.equal(opened.length,1,`Expected one shell action for ${label}: ${JSON.stringify(opened)}`)
      const [[action,target]]=opened
      assert.equal(action,kind,label)
      if(kind==='file')assert.equal(path.relative(expected,target),'',`${label} opened ${target} instead of ${expected}`)
      else assert.equal(new URL(target).href,new URL(expected).href)
    }
    await checkClick('新版五张参考图','file',comparison)
    await checkClick('girl3/draw3.py:8','file',path.join(folder,'draw3.py'))
    await checkClick('girl3/draw3.py','file',path.join(folder,'draw3.py'))
    await checkClick(directory,'file',folder)
    await checkClick('资料','web','https://example.org')
    const body=await message.textContent()
    for(const text of [...files,'对应坐标/笔触','阴影/高光/腮红细化','missing.png','girl3/missing.py','read/write']){
      assert(body.includes(text),`Missing text: ${text}`)
      assert.equal(await message.locator('a,[data-forge-ref]').filter({hasText:text}).count(),0,`Unexpected link: ${text}`)
    }
    assert.deepEqual(await message.locator('[data-forge-ref]').allTextContents(),[directory,'girl3/draw3.py','资料','girl3/draw3.py:8','新版五张参考图'])
    await page.locator('.primary-view .ot-total .ot-process[aria-expanded=false]').click()
    const nested=page.locator('.primary-view .ot-work:not(.ot-total) .ot-process[aria-expanded=false]')
    if(await nested.count())await nested.click()
    const tools=page.locator('.primary-view .oc-tool-line .or-paths')
    const remote=tools.getByRole('link',{name:'codex-color.png',exact:true})
    await remote.locator('svg.or-web').waitFor()
    assert.equal(await remote.getAttribute('title'),web)
    assert.equal(await tools.locator('svg').count(),1)
    const localLink=tools.getByRole('link',{name:files[0],exact:true})
    assert.equal(await localLink.getAttribute('title'),local)
    await checkClick('codex-color.png','web',web,tools)
    await checkClick(files[0],'file',local,tools)
    console.log('Tool filenames, web-only globe, native titles and full click targets OK')
    assert.deepEqual(await call('workers'),[])
    assert.deepEqual(errors,[])
  }finally{
    if(safe&&!page.isClosed())await call('shutdown').catch(()=>{})
    if(app)await app.close().catch(()=>{})
    process.chdir(original);server.close();server.closeAllConnections()
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:150})
  }
  assert.equal(requests,0,'Unexpected local POST. Endpoints observed '+[...seen].join(', '))
  console.log('Existing paths and web link opened. Bare filenames, missing paths and slash text stayed plain.')
}
test().catch(error=>{console.error(error);process.exitCode=1})
