'use strict'
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict')

const id='20260101_120000_abcdef',title='Hermes sample',project='Existing Forge project'
const hermesProject='Hermes workspace',pinnedTitle='Pinned plan',homeTitle='Home note'
const projectTitles=[title,'Review changes','Design notes','First draft','Milestones','Planning','Kickoff']
const turns=[['user','First question'],['assistant','First answer'],['user','Second question'],['assistant','Second answer']]

function seedHermes(home){
  fs.mkdirSync(home)
  const {DatabaseSync}=require('node:sqlite'),start=Date.UTC(2026,0,1,12)/1000
  const client=path.join(home,'..','client'),server=path.join(home,'..','server')
  fs.mkdirSync(client);fs.mkdirSync(server)
  const projects=new DatabaseSync(path.join(home,'projects.db'))
  try{
    projects.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY,slug TEXT,name TEXT,description TEXT,icon TEXT,color TEXT,
      board_slug TEXT,primary_path TEXT,created_at REAL,archived INTEGER DEFAULT 0);
      CREATE TABLE project_folders(project_id TEXT,path TEXT,label TEXT,is_primary INTEGER,added_at REAL,PRIMARY KEY(project_id,path));
      CREATE TABLE project_meta(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE discovered_repos(root TEXT PRIMARY KEY,label TEXT,last_seen REAL)`)
    projects.prepare('INSERT INTO projects(id,slug,name,primary_path,created_at) VALUES (?,?,?,?,?)')
      .run('workspace','workspace',hermesProject,client,start-360)
    const folder=projects.prepare('INSERT INTO project_folders(project_id,path,label,is_primary,added_at) VALUES (?,?,?,?,?)')
    folder.run('workspace',client,'Client',1,start-360)
    folder.run('workspace',server,'Server',0,start-350)
  }finally{projects.close()}
  const db=new DatabaseSync(path.join(home,'state.db'))
  try{
    db.exec(`CREATE TABLE sessions(
      id TEXT PRIMARY KEY,source TEXT,started_at REAL,last_activity_at REAL,cwd TEXT,title TEXT,
      parent_session_id TEXT,end_reason TEXT,hidden INTEGER DEFAULT 0,archived INTEGER DEFAULT 0,pinned INTEGER DEFAULT 0);
      CREATE TABLE messages(
      id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,timestamp REAL,tool_calls TEXT,
      reasoning TEXT,reasoning_content TEXT,display_kind TEXT,active INTEGER DEFAULT 1,
      compacted INTEGER DEFAULT 0,_compressed_summary INTEGER DEFAULT 0);
      CREATE INDEX idx_messages_session ON messages(session_id,timestamp)`)
    const session=db.prepare('INSERT INTO sessions(id,source,started_at,last_activity_at,cwd,title,pinned) VALUES (?,?,?,?,?,?,?)')
    session.run(id,'cli',start,start+8,server,title,0)
    const insert=db.prepare(`INSERT INTO messages(session_id,role,content,timestamp,tool_calls,reasoning,reasoning_content,display_kind)
      VALUES (?,?,?,?,?,?,?,?)`)
    let time=start
    function add(role,content,{tools=null,reasoning=null,thought=null,kind=null}={}){
      insert.run(id,role,content,++time,tools,reasoning,thought,kind)
    }
    add('system','PRIVATE_SYSTEM')
    add(...turns[0])
    add('assistant','',{tools:JSON.stringify([{id:'call_1',type:'function',function:{name:'PRIVATE_TOOL',arguments:'{}'}}])})
    add('tool','PRIVATE_RESULT')
    add(...turns[1],{reasoning:'PRIVATE_REASONING',thought:'PRIVATE_THOUGHT'})
    add('assistant','PRIVATE_HIDDEN',{kind:'hidden'})
    add(...turns[2])
    add(...turns[3])
    for(const [key,name,cwd,offset,pinned] of [
      ['20260101_115700_aabbcc',projectTitles[3],client,-180,0],
      ['20260101_115400_aabbcc',projectTitles[4],client,-360,0],
      ['20260101_115300_aabbcc',projectTitles[5],server,-420,0],
      ['20260101_115200_aabbcc',projectTitles[6],client,-480,0],
      ['20260101_120100_aabbcc',pinnedTitle,server,60,1],
      ['20260101_115900_aabbcc',projectTitles[1],server,-60,0],
      ['20260101_115500_aabbcc',homeTitle,null,-300,0],
      ['20260101_115800_aabbcc',projectTitles[2],client,-120,0]
    ]){
      session.run(key,'cli',start+offset,start+offset+1,cwd,name,pinned)
      insert.run(key,'user',name,start+offset+1,null,null,null,null)
    }
  }finally{db.close()}
  return snapshotHermes(home)
}

function snapshotHermes(home){
  const files=['projects.db','state.db']
  const originals=files.map(name=>{
    const file=path.join(home,name)
    return {file,mtime:fs.statSync(file).mtimeMs,bytes:fs.readFileSync(file)}
  })
  return function unchanged(){
    assert.deepEqual(fs.readdirSync(home).sort(),files)
    for(const {file,mtime,bytes} of originals){
      assert.equal(fs.statSync(file).mtimeMs,mtime,file)
      assert.ok(bytes.equals(fs.readFileSync(file)),`Hermes database changed: ${file}`)
    }
  }
}

async function checkHermesOverview(page){
  const nav=page.locator('.forge-nav'),more=nav.locator('.on-more'),back=nav.locator('.on-hermes-back')
  const group=nav.locator('.on-group').filter({has:page.getByText(hermesProject,{exact:true})})
  const arrow=group.locator('.on-toggle'),name=group.locator('.on-name')
  const preview=projectTitles.slice(0,6)
  async function overview(expected){
    const sections=await nav.locator('.on-group .on-name, .on-open > span').evaluateAll(nodes=>{
      const groups=[]
      for(const node of nodes){
        if(node.matches('.on-name'))groups.push([node.textContent,[]])
        else groups.at(-1)[1].push(node.textContent)
      }
      return groups
    })
    assert.deepEqual(sections,[['已置顶',[pinnedTitle]],['主页',[homeTitle]],[hermesProject,expected]])
    assert.equal(await group.locator('.on-count').textContent(),String(projectTitles.length))
    for(const toggle of [arrow,name])assert.equal(await toggle.getAttribute('aria-expanded'),String(expected.length>0))
    assert.equal(await nav.locator('.on-open').getByText(pinnedTitle,{exact:true}).count(),1)
  }
  await more.waitFor()
  await overview(preview)
  if(process.env.FORGE_HERMES_SHOT)await nav.screenshot({path:process.env.FORGE_HERMES_SHOT})
  const oldest=nav.locator('.on-open').getByText(projectTitles.at(-1),{exact:true})
  await name.click()
  await more.waitFor({state:'hidden'})
  await overview([])
  await arrow.click()
  await more.waitFor()
  await overview(preview)
  await group.hover()
  await group.getByTitle('项目操作').click()
  await page.getByRole('menuitem',{name:'查看项目对话'}).click()
  await back.waitFor()
  await oldest.waitFor()
  // Hermes keeps Pinned above the entered project. It must never repeat in a lane.
  assert.deepEqual(await nav.locator('.on-group .on-name').allTextContents(),['已置顶','server','client'])
  const detail=await nav.locator('.on-open > span').allTextContents()
  assert.equal(detail[0],pinnedTitle)
  assert.deepEqual(detail.slice(1).sort(),[...projectTitles].sort())
  await back.click()
  await back.waitFor({state:'hidden'})
  await more.waitFor()
  await overview(preview)
  await more.click()
  await oldest.waitFor()
  await overview(projectTitles)
}

async function checkNarrowSources(page,sources){
  await page.locator('.rail > .resize').hover()
  await page.mouse.down()
  await page.mouse.move(200,100)
  await page.mouse.up()
  await page.waitForFunction(()=>document.querySelector('.rail')?.offsetWidth===215)
  const clipped=await sources.evaluate(async strip=>{
    await document.fonts.ready
    const nav=strip.closest('.forge-nav').getBoundingClientRect(),row=strip.getBoundingClientRect()
    const inside=(box,bounds)=>box.width>0&&box.height>0&&box.left>=bounds.left&&box.right<=bounds.right&&box.top>=bounds.top&&box.bottom<=bounds.bottom
    const text=document.createRange()
    return [...strip.querySelectorAll('button')].filter(button=>{
      const box=button.getBoundingClientRect()
      text.selectNodeContents(button)
      return !inside(box,nav)||!inside(box,row)||!inside(text.getBoundingClientRect(),box)||
        button.scrollWidth>button.clientWidth||button.scrollHeight>button.clientHeight
    }).map(button=>button.textContent)
  })
  assert.deepEqual(clipped,[],'Source labels clipped at 215px: '+clipped.join(', '))
}

function seedComparisonSources(env){
  const {randomUUID}=require('node:crypto'),cwd=path.join(env.HOME,'client')
  const timestamp=new Date().toISOString(),id=randomUUID()
  const dir=path.join(env.HOME,'.omp','agent','sessions','--old--')
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,id+'.jsonl'),[
    {type:'session',version:3,id,cwd,timestamp,title:'Original sample'},
    {type:'message',id:'a',parentId:null,timestamp,message:{role:'user',content:'Original sample'}},
  ].map(row=>JSON.stringify(row)).join('\n')+'\n')
  const root=env.FORGE_AGY_ARCHIVE,projects=path.resolve(root,'../config/projects')
  fs.mkdirSync(projects,{recursive:true});fs.mkdirSync(root,{recursive:true})
  const folderUri=require('node:url').pathToFileURL(cwd).href
  fs.writeFileSync(path.join(projects,'workspace.json'),JSON.stringify({id:'workspace',name:'Workspace',projectResources:{resources:[{folderUri}]}}))
  const db=new (require('node:sqlite').DatabaseSync)(path.join(root,'conversation_summaries.db'))
  try{
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title,preview,workspace_uris,last_modified_time,raw_summary BLOB,project_id)')
    db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?)')
      .run(randomUUID(),'Archive sample','',JSON.stringify([folderUri]),timestamp,null,'workspace')
  }finally{db.close()}
}

async function checkReadOnlySidebars(page,sources){
  const nav=page.locator('.forge-nav'),menu=page.getByRole('menu')
  const group=nav.locator('.on-group').filter({has:page.locator('button[title^="打开 "]')})
  const select=async name=>{
    await sources.getByRole('button',{name,exact:true}).click()
    await sources.getByRole('button',{name,exact:true,pressed:true}).waitFor()
  }
  let reference
  for(const [source,sample] of [['OMP','Original sample'],['Antigravity','Archive sample'],['Hermes',title]]){
    await select(source)
    const item=nav.locator('.on-session').filter({has:page.getByText(sample,{exact:true})})
    await item.waitFor()
    await group.locator('.on-count').waitFor()
    assert.equal(await nav.getByTitle('新建项目').count(),0)
    assert.equal(await nav.getByTitle('添加项目文件夹').count(),0)
    if(source==='Hermes'){
      assert.deepEqual(await nav.locator('.on-group .on-name').allTextContents(),['主页',hermesProject])
      assert.equal(await nav.locator('.on-row').first().locator('.on-name').textContent(),'主页')
      assert.equal(await group.locator('.on-count').textContent(),String(projectTitles.length+1))
      await nav.getByText(pinnedTitle,{exact:true}).waitFor()
      if(process.env.FORGE_HERMES_SCREENSHOT)await nav.screenshot({path:process.env.FORGE_HERMES_SCREENSHOT})
    }
    const layout=await item.evaluate(async row=>{
      await document.fonts.ready
      const nav=row.closest('.forge-nav'),folder=nav.querySelector('.on-group button[title^="打开 "]').parentElement
      const box=node=>{const {x,y,width,height}=node.getBoundingClientRect();return [x,y,width,height]}
      const name=folder.querySelector('.on-name'),text=row.querySelector('.on-open span')
      const line=getComputedStyle(row,'::before')
      return {
        sources:[...nav.querySelectorAll('.on-source button')].map(box),section:box(nav.querySelector('.on-section')),
        folder:[folder.offsetHeight,box(name)[0],getComputedStyle(name).fontWeight,box(folder.querySelector('.on-count'))[0]],
        icon:box(folder.querySelector('button[title^="打开 "] svg')).slice(2),
        session:[row.offsetHeight,row.parentElement.offsetHeight,box(text)[0],line.width,line.height,line.left],
      }
    })
    async function openActions(container,label){
      await container.hover()
      const button=container.getByTitle(label)
      await button.waitFor()
      const position=await button.evaluate(node=>{
        const box=node.getBoundingClientRect(),row=node.parentElement.parentElement.getBoundingClientRect()
        return [row.right-box.right,box.width,box.height]
      })
      await button.click()
      await menu.waitFor()
      return position
    }
    layout.projectActions=await openActions(group,'项目操作')
    assert.doesNotMatch(await menu.textContent(),/新建|编辑|重命名|移除|删除|设置/)
    await page.keyboard.press('Escape')
    layout.sessionActions=await openActions(item,'对话操作')
    if(source==='Hermes'){
      assert.doesNotMatch(await menu.textContent(),/置顶|归档|重命名|移动|删除|设置/)
      await menu.getByRole('menuitem',{name:'分屏打开'}).waitFor()
      await menu.getByRole('menuitem',{name:'复制会话 ID'}).waitFor()
    }
    await page.keyboard.press('Escape')
    if(reference)assert.deepEqual(layout,reference,source+' sidebar geometry differs from OMP')
    else reference=layout
  }
  await select('Forge')
}

async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-hermes-')),repo=path.join(base,'repo')
  const env=require('./standalone-ui-smoke.cjs').standaloneEnv(base),home=env.HERMES_HOME,data=env.FORGE_DATA
  let app,page,safe=false
  try{
    fs.mkdirSync(repo)
    app=await require('./smoke-launch.cjs')({entry:__filename,env})
    page=await app.firstWindow();page.setDefaultTimeout(12000)
    const call=(method,params)=>page.evaluate(([m,p])=>window.forge.call(m,p),[method,params])
    const info=await call('info')
    assert.equal(info.dataDir,data);assert.equal(info.standalone,true);assert.equal(path.basename(info.ompPath),'fomp.exe')
    safe=true
    const view=page.locator('.primary-view'),sources=page.locator('.on-source'),bar=view.locator('.oc-archive')
    const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
    const row=name=>page.locator('.on-open').getByText(name,{exact:true})
    const hermes=button(sources,'Hermes'),forge=button(sources,'Forge')
    const footer=page.locator('.on-footer'),settings=button(footer,'设置'),refresh=button(footer,'刷新会话')
    const toggle=name=>page.getByRole('switch',{name:'显示 '+name,exact:true})
    const labels=()=>sources.locator('button').allTextContents()
    assert.deepEqual(info.archiveSources,{'omp-legacy':false,agy:false,hermes:false})
    await forge.waitFor()
    assert.deepEqual(await labels(),['Forge'])

    let unchanged=seedHermes(home)
    async function checkBody(){
      for(const [role,text] of turns)await view.locator('.oc-'+role).getByText(text,{exact:true}).waitFor()
      assert.equal(await view.locator('.oc-tool,.oc-thinking').count(),0)
      assert.doesNotMatch(await page.locator('body').textContent(),/PRIVATE_/)
      assert.deepEqual(await call('workers'),[])
    }
    await refresh.click()
    await hermes.waitFor()
    assert.deepEqual((await call('info')).archiveSources,{hermes:true,agy:false,'omp-legacy':false})
    assert.deepEqual(await labels(),['Forge','Hermes'])
    assert.equal(await forge.getAttribute('aria-pressed'),'true')
    const {projectId}=await call('projectEdit',{action:'create',name:project,cwd:repo})
    const tree=await call('projectTree')
    const projectButton=button(page.locator(`.on-group[data-project-id="${projectId}"]`),project).and(page.locator('.on-name'))
    await projectButton.waitFor()
    const forgeGroups=page.locator('.forge-nav .on-group .on-name')
    const groups=await forgeGroups.allTextContents(),expanded=await projectButton.getAttribute('aria-expanded')
    await hermes.click()
    await row(title).waitFor()
    assert.equal(await hermes.getAttribute('aria-pressed'),'true')
    assert.doesNotMatch(await page.locator('.on-open').filter({has:page.getByText(title,{exact:true})}).getAttribute('title'),/PRIVATE_/)
    await checkHermesOverview(page)
    unchanged()
    await forge.click()
    await row(title).waitFor({state:'hidden'})
    await projectButton.waitFor()
    assert.deepEqual(await forgeGroups.allTextContents(),groups)
    assert.equal(await projectButton.getAttribute('aria-expanded'),expanded)
    assert.deepEqual(await call('projectTree'),tree)
    await hermes.click()
    await row(title).click()
    await bar.getByText(/Hermes.*只读/).waitFor()
    await checkBody()
    assert.equal(await view.locator('.oc-compose,[title="从此处创建分支"]').count(),0)
    assert.deepEqual(await call('history'),[])
    unchanged()

    await button(bar,'在新对话中继续').click()
    const dialog=page.getByRole('dialog',{name:'选择继续对话的项目'})
    await dialog.locator('.on-origin').getByText('来源 · Hermes',{exact:true}).waitFor()
    assert.equal(await dialog.getByText(title,{exact:true}).getAttribute('title'),'hermes:'+id)
    await button(dialog,project).click()
    await dialog.getByRole('button',{name:project,exact:true,pressed:true}).waitFor()
    await button(dialog,'创建并继续').click()
    await dialog.waitFor({state:'hidden'})
    const copyTitle=title+' · Hermes'
    async function checkCopy(){
      await button(view.locator('.titlebar'),project).waitFor()
      await row(copyTitle).waitFor()
      assert.equal(await forge.getAttribute('aria-pressed'),'true')
      await view.locator('.oc-compose textarea[aria-label="消息"]').waitFor()
      assert.equal(await bar.count(),0)
      await checkBody()
      const history=await call('history')
      assert.equal(history.length,1)
      const [copy]=history
      assert.equal(copy.title,copyTitle);assert.equal(copy.cwd,repo)
      assert.ok(copy.id && copy.id!==id && copy.id!=='hermes:'+id)
      assert.deepEqual(await call('projectTree'),{...tree,members:{['sid:'+copy.id]:projectId}})
      const messages=await call('transcript',{file:copy.file})
      assert.deepEqual(messages.map(m=>[m.role,m.content]),turns.map(([role,text])=>[role,role==='user'?text:[{type:'text',text}]]))
      assert.doesNotMatch(JSON.stringify(messages),/PRIVATE_/)
      unchanged()
      return copy.id
    }
    const copyId=await checkCopy()

    // Installed launchers without any OMP or Antigravity history must also be discovered.
    for(const marker of [path.join(env.APPDATA,'npm','omp.cmd'),path.join(env.LOCALAPPDATA,'Programs','Antigravity','Antigravity.exe')]){
      fs.mkdirSync(path.dirname(marker),{recursive:true})
      fs.writeFileSync(marker,'fixture')
    }
    const detected={'omp-legacy':true,agy:true,hermes:true},external=['OMP','Antigravity','Hermes']
    await refresh.click()
    await sources.locator('button').nth(3).waitFor()
    assert.deepEqual((await call('info')).archiveSources,detected)
    assert.deepEqual(await labels(),['Forge',...external])
    await checkNarrowSources(page,sources)
    assert.deepEqual(await sources.locator('button:visible').allTextContents(),['Forge',...external])
    // Simulate a pin removed in the disposable source, never through Forge.
    unchanged()
    const db=new (require('node:sqlite').DatabaseSync)(path.join(home,'state.db'))
    try{assert.equal(db.prepare('UPDATE sessions SET pinned=0 WHERE pinned=1').run().changes,1)}finally{db.close()}
    unchanged=snapshotHermes(home)
    seedComparisonSources(env)
    await checkReadOnlySidebars(page,sources)
    unchanged()
    await page.reload()
    assert.equal(await checkCopy(),copyId)
    await hermes.waitFor()
    assert.deepEqual(await labels(),['Forge',...external])
    await settings.click()
    for(const name of external){
      assert.equal(await toggle(name).getAttribute('aria-checked'),'true')
      await toggle(name).click()
      await button(sources,name).waitFor({state:'hidden'})
    }
    assert.deepEqual(await labels(),['Forge'])
    await page.locator('[title="关闭设置"]').click()
    await page.reload()
    assert.equal(await checkCopy(),copyId)
    assert.equal(await hermes.count(),0)
    assert.deepEqual(await labels(),['Forge'])
    assert.deepEqual((await call('info')).archiveSources,detected)
    await settings.click()
    for(const name of external)assert.equal(await toggle(name).getAttribute('aria-checked'),'false')
    await page.locator('[title="关闭设置"]').click()
    assert.deepEqual(await call('workers'),[])
    unchanged()
    console.log('Offscreen Forge-only startup, refreshed archives and four unclipped labels at 215px OK')
    console.log('OMP, Antigravity and Hermes sidebar geometry and read-only menus matched at 215px, including unpinned Hermes')
    console.log('Offscreen Hermes history stayed read-only, Forge continuation and all hidden source preferences survived reload without workers')
  }finally{
    if(safe&&!page.isClosed())await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    if(app)await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:150})
  }
}
if(process.versions.electron)require('./smoke-host.cjs').start({standalone:true})
else test().then(()=>process.exit(0),error=>{console.error(String(error.stack).slice(0,700));process.exit(1)})
