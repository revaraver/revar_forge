'use strict'
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')

async function test(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-daily-')),data=path.join(base,'data')
  const daily=path.join(base,'daily'),repo=path.join(base,'repo'),archive=path.join(base,'archive')
  const env={...process.env}
  for(const key of Object.keys(env))if(/API_KEY|TOKEN|^(FORGE_|ORBIT_|PI_|OMP_|ELECTRON_|NODE_)|_PROXY$/i.test(key))delete env[key]
  Object.assign(env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,FORGE_DATA:data,FORGE_PRIVATE_ROOT:base,FORGE_AGY_ARCHIVE:archive})
  const ssh='SSH Installation Script Fix',markdown='Markdown Image Load Failure Troubleshooting',omp='OMP sample'
  const sources=[['OMP',omp],['Antigravity',markdown]]
  let app,page,safe=false
  try{
    for(const dir of [daily,repo,archive])fs.mkdirSync(dir)
    const timestamp=new Date().toISOString(),id=randomUUID(),original=path.join(base,'.omp/agent/sessions/--old--',id+'.jsonl')
    fs.mkdirSync(path.dirname(original),{recursive:true})
    const journal=[{type:'session',version:3,id,cwd:base,timestamp,title:omp},
      {type:'message',id:'a',parentId:null,timestamp,message:{role:'user',content:'OMP question'}}].map(o=>JSON.stringify(o)).join('\n')+'\n'
    fs.writeFileSync(original,journal)
    const file=path.join(archive,'conversation_summaries.db'),db=new (require('node:sqlite').DatabaseSync)(file)
    try{
      db.exec('CREATE TABLE conversation_summaries(conversation_id,title,last_modified_time); CREATE TABLE conversations_fts(conversation_id,chunk_index,user_step_byte_offsets,agent_step_byte_offsets,user_body,agent_body)')
      for(const [title,topic] of [['Stale SSH title','SSH'],[markdown,'Markdown']]){
        const key=randomUUID()
        db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run(key,title,timestamp)
        db.prepare('INSERT INTO conversations_fts VALUES (?,?,?,?,?,?)').run(key,0,'[[0,0]]','[[1,0]]',topic+' question',topic+' answer')
      }
    }finally{db.close()}
    function renameArchive(from,to){
      const database=new (require('node:sqlite').DatabaseSync)(file)
      try{assert.equal(database.prepare('UPDATE conversation_summaries SET title=? WHERE title=?').run(to,from).changes,1)}
      finally{database.close()}
    }
    app=await require('./smoke-launch.cjs')({entry:__filename,env})
    page=await app.firstWindow();page.setDefaultTimeout(12000)
    const call=(method,params)=>page.evaluate(([m,p])=>window.forge.call(m,p),[method,params])
    const info=await call('info')
    assert.equal(info.dataDir,data);assert.equal(info.standalone,true);safe=true
    const {projectId:git}=await call('projectEdit',{action:'create',name:'git',cwd:repo})
    const local=await call('createEmptyConversation',{cwd:daily,title:'Local history'})
    const other=await call('createEmptyConversation',{cwd:base,title:'Grouped history'})
    const initial=await call('projectTree')
    assert.deepEqual(initial.nodes.map(n=>n.path),[['git']]);assert.deepEqual(initial.members,{})
    await page.evaluate(layout=>localStorage.setItem('forge.sidebar.v1',JSON.stringify(layout)),{
      projects:[{cwd:daily,name:'日常'}],meta:{['session:'+other.id]:{cwd:daily}}
    })
    await page.reload()
    const row=title=>page.locator('.on-open').getByText(title,{exact:true})
    const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
    const source=name=>button(page.locator('.on-source'),name).click()
    const dialog=page.getByRole('dialog',{name:'选择继续对话的项目'})
    const current=name=>button(page.locator('.titlebar'),name).waitFor()
    async function pick(title,target){
      await row(title).click()
      await page.locator('.oc-archive .primary').click()
      await dialog.getByText(title,{exact:true}).waitFor()
      for(const name of ['git','日常'])await button(dialog,name).waitFor()
      await button(dialog,target).click()
      await dialog.getByRole('button',{name:target,exact:true,pressed:true}).waitFor()
    }
    async function submit(title,target){
      await button(dialog,'创建并继续').click()
      await dialog.waitFor({state:'hidden'})
      await current(target)
      await row(title).waitFor()
      const copy=(await call('history')).find(r=>r.title===title)
      assert.ok(copy);assert.deepEqual(await call('workers'),[])
      return copy
    }
    await row(local.title).waitFor();await row(other.title).waitFor()
    assert.equal(await page.locator('.on-group').filter({has:button(page,'日常')}).locator('.on-count').textContent(),'2')
    await button(page.locator('.on-group'),'日常').click({button:'right'})
    await page.locator('.on-menu').getByText('设置',{exact:true}).click()
    const options=page.locator('.os-project-choice option')
    await options.filter({hasText:'日常'}).waitFor({state:'attached'})
    assert.deepEqual((await options.allTextContents()).slice(1).sort(),['git','日常'].sort())
    await page.locator('[title="关闭设置"]').click()
    for(const [name,title] of sources){
      await source(name)
      await pick(title,'日常')
      assert.deepEqual(await call('projectTree'),initial)
      await button(dialog,'取消').click()
      await dialog.waitFor({state:'hidden'})
      assert.deepEqual(await call('projectTree'),initial)
      assert.equal((await call('history')).length,2)
    }
    // The archive changed while Forge was showing a different source. Reopen
    // without clicking Refresh, then invalidate a pending source before submit.
    await source('Forge')
    await row(local.title).waitFor()
    renameArchive('Stale SSH title',ssh)
    await source('Antigravity')
    await pick(ssh,'日常')
    await dialog.locator('.on-origin').getByText(/SSH question/).waitFor()
    renameArchive(ssh,'Changed after selection')
    for(const target of ['日常','git']){
      await button(dialog,target).click()
      await button(dialog,'创建并继续').click()
      await dialog.getByRole('alert').filter({hasText:/标题不符/}).waitFor({timeout:5000})
      assert.equal((await call('history')).length,2)
      assert.deepEqual(await call('projectTree'),initial)
    }
    renameArchive('Changed after selection',ssh)
    const archiveBytes=fs.readFileSync(file)
    assert.deepEqual(await call('projectTree'),initial)
    if(process.argv.includes('--direct')){
      await button(dialog,'日常').click()
      const row=await submit(ssh+' · Antigravity','日常')
      const tree=await call('projectTree'), index=tree.nodes.find(n=>n.name==='日常')
      assert.equal(tree.nodes.length,2)
      assert.equal(index.parentId,null)
      assert.equal(index.cwd,daily)
      for(const item of [local,other,row])assert.equal(tree.members['sid:'+item.id],index.id)
      await page.reload()
      await current('日常')
      await page.locator('.primary-view .oc-assistant').getByText('SSH answer',{exact:true}).waitFor()
      assert.deepEqual(await call('projectTree'),tree)
      assert.deepEqual(fs.readFileSync(file),archiveBytes)
      console.log('First continuation directly into the existing Daily folder preserved its path, members and archived text')
      return
    }
    const copy=await submit(ssh+' · Antigravity','git')
    assert.equal(copy.cwd,repo)
    const inGit={...initial,members:{['sid:'+copy.id]:git}}
    assert.deepEqual(await call('projectTree'),inGit)
    await row(copy.title).click({button:'right'})
    await page.locator('.on-menu').getByText('移动到项目…',{exact:true}).click()
    const move=page.getByRole('dialog',{name:'移动到项目'})
    await move.getByRole('button',{name:/^日常/}).click()
    assert.deepEqual(await call('projectTree'),inGit)
    await button(move,'移动').click()
    await move.waitFor({state:'hidden'})
    await current('日常')
    assert.equal(await page.locator('.titlebar .cwd').getAttribute('title'),repo)
    const tree=await call('projectTree'),nodes=tree.nodes.filter(n=>n.name==='日常')
    assert.equal(nodes.length,1)
    assert.deepEqual(tree.nodes.filter(n=>n.name!=='日常'),initial.nodes)
    assert.deepEqual(nodes[0].path,['日常']);assert.equal(nodes[0].cwd,daily)
    const dailyId=nodes[0].id
    assert.ok(dailyId && dailyId!==git)
    const members=Object.fromEntries([local,other,copy].map(r=>['sid:'+r.id,dailyId]))
    assert.deepEqual(tree.members,members)
    await page.reload()
    await current('日常')
    await page.locator('.primary-view .oc-assistant').getByText('SSH answer',{exact:true}).waitFor()
    assert.deepEqual(await call('workers'),[])
    assert.deepEqual(await call('projectTree'),tree)
    const history=await call('history'),moved=history.find(r=>r.id===copy.id)
    assert.equal(moved.cwd,repo);assert.equal(history.find(r=>r.id===other.id).cwd,base)
    const messages=await call('transcript',{file:moved.file})
    assert.deepEqual(messages.map(m=>[m.role,m.content]),[['user','SSH question'],['assistant',[{type:'text',text:'SSH answer'}]]])
    for(const [name,title] of sources){
      await source(name)
      await pick(title,'日常')
      const next=await submit(title+' · '+name,'日常')
      assert.equal(next.cwd,daily)
      members['sid:'+next.id]=dailyId
      assert.deepEqual(await call('projectTree'),{...tree,members})
    }
    assert.equal((await call('history')).length,5)
    const stored=await call('refreshConversationStorage')
    assert.equal(stored.pending,0,stored.error)
    const check=new (require('node:sqlite').DatabaseSync)(path.join(data,'conversations.sqlite'),{readOnly:true})
    try{assert.equal(check.prepare('SELECT project FROM chats WHERE id=?').get(copy.id).project,dailyId)}finally{check.close()}
    assert.equal(fs.readFileSync(original,'utf8'),journal)
    assert.deepEqual(fs.readFileSync(file),archiveBytes)
    assert.deepEqual(await call('workers'),[])
    console.log('Daily project indexed on move, SSH copy preserved across reload, OMP and Antigravity continued without workers')
  }finally{
    if(safe&&!page.isClosed())await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    if(app)await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:150})
  }
}
if(process.versions.electron)require('./smoke-host.cjs').start({standalone:true})
else test().then(()=>process.exit(0),error=>{console.error(error);process.exit(1)})
