// Isolated Electron + real OMP. No prompt is sent, and all history and files
// are disposable. Run after building the renderer.
'use strict'
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const assert = require('node:assert/strict'), {randomUUID} = require('node:crypto')
const launchDesktop=require('./smoke-launch.cjs')
const { keyOf, snapshot } = require('./change-files.cjs')
const root = fs.mkdtempSync(path.join(os.tmpdir(),'forge-rewind-'))
const dataDir = path.join(root,'data'), cwd = path.join(root,'project')
const agent = path.join(root,'.omp','agent'), bucket = path.join(agent,'sessions','-project')
const large = process.argv.includes('--large')
const sid = randomUUID(), now = Date.now()-(large?300000:60000)
const env = {...process.env, HOME:root, USERPROFILE:root, PI_CONFIG_DIR:'.omp', PI_CODING_AGENT_DIR:agent,
  ANTIGRAVITY_GEMINI_DIR:path.join(root,'.gemini'),FORGE_DATA:dataDir,FORGE_NODE:process.execPath,
  FORGE_OMP:process.env.FORGE_OMP || path.join(process.env.LOCALAPPDATA,'omp','omp.exe'),NODE_OPTIONS:''}
for (const key of ['ELECTRON_RUN_AS_NODE','PI_TERMINAL_OWNER_PID','WT_SESSION','WT_PROFILE_ID','FORGE_JOB_PIPE','FORGE_CHANGES_PIPE']) delete env[key]
const file = name => path.join(cwd,name)
function fixture() {
  for(const dir of [dataDir,cwd,bucket])fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({acceleration:false,tray:false,bell:'off'}))
  fs.writeFileSync(path.join(agent,'config.yml'),JSON.stringify({modelRoles:{default:'demo-local/demo'},compaction:{enabled:false,idleEnabled:false},retry:{enabled:false}}))
  fs.writeFileSync(path.join(agent,'models.yml'),JSON.stringify({providers:{'demo-local':{api:'openai-completions',apiKey:'offline',baseUrl:'http://127.0.0.1:1/v1',models:[{id:'demo',name:'Demo',contextWindow:128000,maxTokens:32768,input:['text'],reasoning:false}]}}}))
  const stamp = new Date(now).toISOString()
  const entries=[{type:'session',version:3,id:sid,cwd,timestamp:stamp,title:'回退验证'}]
  let parentId=null
  function add(row) {
    const id=entries.length.toString(16).padStart(8,'0'), time=now+entries.length*500
    if(row.message)row.message.timestamp=time
    entries.push({id,parentId,timestamp:new Date(time).toISOString(),...row});parentId=id
    return time
  }
  const user=content=>add({type:'message',message:{role:'user',content,attribution:'user'}})
  const assistant=(value,tool=false)=>add({type:'message',message:{role:'assistant',content:[{type:'text',text:value},...(tool?[{type:'toolCall',id:'read1',name:'read',arguments:{path:'a.txt'}}]:[])],stopReason:tool?'toolUse':'stop',provider:'demo-local',model:'demo',api:'openai-completions',usage:{input:1,output:1,totalTokens:2,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}})
  const db=require('./change-store.cjs')(dataDir)
  const edit=(timestamp,name,body)=>{
    const before=snapshot(file(name)); fs.writeFileSync(file(name),body)
    db.record({sid,project:keyOf(cwd),time:timestamp+10,timestamp,turn:String(timestamp),title:'测试',tool:'edit'},file(name),before,snapshot(file(name)))
  }
  fs.writeFileSync(file('a.txt'),'base\nkeep\n')
  user('第一轮保留');assistant('初始回复')
  if(large){
    // Archived sibling entries inflate get_entries but never the active prompt.
    const saved=parentId, chunk='x'.repeat(512*1024)
    for(let i=0;i<132;i++)assistant(chunk)
    parentId=saved
  }
  const a=user('第二轮修改');edit(a,'a.txt','second\nkeep\n');edit(a,'skip.txt','skip')
  assistant('中间进度',true)
  add({type:'message',message:{role:'toolResult',toolCallId:'read1',toolName:'read',content:[{type:'text',text:'fixture'}],isError:false}})
  for (const text of ['JOB_RESULT_UNIQUE','  ','任务完成\n\n第二段'])add({type:'custom_message',customType:'async-result',display:true,attribution:'agent',content:`<system-notice>\n${text}\n</system-notice>`})
  assistant('最终答复')
  const b=user('第三轮修改');edit(b,'a.txt','third\nkeep\n');edit(b,'created.txt','created');assistant('第三轮完成')
  const c=user('第四轮仅回对话');edit(c,'four.txt','unchanged');assistant('第四轮完成')
  db.close()
  fs.writeFileSync(path.join(bucket,stamp.replace(/[.:]/g,'-')+'_'+sid+'.jsonl'),entries.map(e=>JSON.stringify(e)).join('\n')+'\n')
}
async function test(){
  fixture()
  const app=await launchDesktop({env,timeout:18000})
  let page, safe=false
  try {
    page=await app.firstWindow();page.setDefaultTimeout(10000)
    const errors=[];page.on('pageerror',e=>errors.push(e.message))
    const info=await page.evaluate(()=>window.forge.call('info'))
    assert.equal(info.dataDir,dataDir);safe=true
    await page.evaluate(id=>localStorage.setItem('forge.last',JSON.stringify(id)),sid);await page.reload()
    const undo=page.locator('.ot-undo'), work=page.locator('.ot-total .ot-process'), dialog=page.locator('.ot-rewind')
    await undo.nth(3).waitFor()
    if(large){
      await assert.rejects(page.evaluate(id=>window.forge.call('rpc',{id,cmd:{type:'get_entries'}}).then(()=>true),sid),/response exceeded the transport limit/i)
      console.log('Confirmed transport overflow on full tree. Testing incremental rewind on the same OMP session.')
    }
    assert.equal(await work.getAttribute('aria-expanded'),'false')
    assert.equal(await page.locator('.ot-progress').count(),0)
    assert.equal(await page.locator('.oc-assistant').count(),4)
    await work.click()
    await page.getByText('中间进度',{exact:true}).waitFor()
    assert.equal(await page.locator('.ot-progress [title="从此处创建分支"]').count(),0)
    assert.equal(await page.locator('.oc-job-notice').count(),2)
    await page.locator('.oc-job-notice').first().click()
    await page.getByText('JOB_RESULT_UNIQUE',{exact:true}).waitFor()
    await work.click()
    console.log('fold, async notices, empty rows and branch controls OK')
    const checkbox=dialog.locator('.ot-restore input')
    await undo.nth(3).click();assert.equal(await checkbox.isChecked(),false)
    await dialog.getByText('回退并重新编辑',{exact:true}).click()
    await page.waitForFunction(()=>document.querySelectorAll('.ot-undo').length===3&&document.querySelector('.oc-compose textarea')?.value.includes('第四轮仅回对话'))
    assert.equal(fs.readFileSync(file('four.txt'),'utf8'),'unchanged')
    console.log('default rewind keeps files and restores draft OK')
    await undo.nth(1).click();await checkbox.check()
    const choices=dialog.locator('.ot-file-list label');await choices.first().waitFor()
    assert.equal(await choices.count(),3)
    await choices.filter({hasText:'skip.txt'}).locator('input').uncheck()
    await dialog.getByText(/预览文件/).click()
    await dialog.getByText('移除新文件',{exact:true}).waitFor()
    assert.equal(fs.readFileSync(file('a.txt'),'utf8'),'third\nkeep\n')
    await dialog.getByText('确认回退并恢复文件',{exact:true}).click()
    await page.waitForFunction(()=>document.querySelectorAll('.ot-undo').length===1&&document.querySelector('.oc-compose textarea')?.value.includes('第二轮修改'))
    assert.equal(fs.readFileSync(file('a.txt'),'utf8'),'base\nkeep\n')
    assert.equal(fs.existsSync(file('created.txt')),false)
    assert.equal(fs.readFileSync(file('skip.txt'),'utf8'),'skip')
    assert.equal(fs.readFileSync(file('four.txt'),'utf8'),'unchanged')
    assert.deepEqual(errors,[])
    console.log('selected file, multiple revisions, unselected file and sibling exclusion OK')
  } catch(e) {
    if(safe)console.error((await page.locator('body').innerText()).slice(-1000))
    throw e
  } finally {
    if(safe) await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    await app.close().catch(()=>{})
  }
}
test().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>fs.promises.rm(root,{recursive:true,force:true,maxRetries:12,retryDelay:150}))
