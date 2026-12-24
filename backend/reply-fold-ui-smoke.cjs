'use strict'
// Run with Node after building the standalone desktop. Only replay temporary journals.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const assert = require('node:assert/strict'), {randomUUID} = require('node:crypto')

const reply = Array.from({length:120}, (_,i) => `回信原文第${i+1}行：样本数据已逐项核对，保留完整的检查结果。`).join('\n')
const question = '能详细说明这次检查的结果吗？'
const cases = [
  {title:'联系消息折叠测试', start:'联系会话最终答复', contact:true},
  {title:'单句提问定位测试', start:'单句提问最终答复', contact:false}
]

function journal(base, {title, start, contact}) {
  const folder = path.join(base,'home/.omp/agent/sessions/--example--')
  fs.mkdirSync(folder,{recursive:true})
  const id = randomUUID(), now = Date.now()-60000
  const rows = [{type:'session',version:3,id,cwd:base,title,timestamp:new Date(now).toISOString()}]
  let parentId = null
  function add(entry) {
    const id = rows.length.toString(16).padStart(8,'0'), time = now + rows.length*1000
    if (entry.message) entry.message.timestamp = time
    rows.push({id,parentId,timestamp:new Date(time).toISOString(),...entry})
    parentId = id
  }
  const message = data => add({type:'message',message:data})
  const custom = (customType,details,content) => add({type:'custom_message',customType,display:true,attribution:'agent',details,content})
  if (contact) {
    const sourceId = randomUUID()
    custom('forge-contact',{ticket:randomUUID(),sourceId,listen:true},`来自普通对话 session://${sourceId} 的消息：请核对样本。`)
    for (let i=1;i<=4;i++) {
      const id = `read-${i}`
      message({role:'assistant',stopReason:'toolUse',content:[
        {type:'thinking',summary:true,thinking:`第${i}次核对样本`},
        {type:'toolCall',id,name:'read',arguments:{path:`sample-${i}.txt`}}
      ]})
      const content = [{type:'text',text:`样本${i}`}]
      if (i === 2) content.push({type:'image',mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='})
      message({role:'toolResult',toolCallId:id,toolName:'read',isError:false,content})
    }
    custom('irc:incoming',{from:'Sample',message:reply},`<irc>Sample: ${reply}</irc>`)
  } else {
    message({role:'user',attribution:'user',content:question})
  }
  const paragraphs = Array.from({length:240}, (_,i) => `第${i+1}项检查结果与样本一致，所有记录都已按顺序整理。`)
  message({role:'assistant',stopReason:'stop',content:[{type:'text',text:[start,...paragraphs,`${start}结束`].join('\n\n')}]})
  fs.writeFileSync(path.join(folder,id+'.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
}

async function hiddenReply(chat) {
  assert.doesNotMatch(await chat.locator('.oc-scroll').innerText(),/回信原文第\d+行/)
}

async function checkCollapsed(chat) {
  assert.equal(await chat.locator('.ot-total .ot-process').getAttribute('aria-expanded'),'false')
  assert.equal(await chat.locator('.oc-job-notice').count(),0)
  assert.equal(await chat.locator('.oc-image').count(),0)
  assert.match(await chat.locator('.ot-total .ot-process').innerText(),/(?:总耗时|已完成).*1 封回信.*1 张图片/s)
  await hiddenReply(chat)
}

async function checkFold(chat) {
  const work = chat.locator('.ot-total .ot-process'), notice = chat.locator('.oc-job-notice')
  await checkCollapsed(chat)
  await work.click()
  assert.equal(await work.getAttribute('aria-expanded'),'true')
  const image = chat.locator('.oc-tool-line button').filter({hasText:'1 张图片'})
  assert.equal(await chat.locator('.oc-tool-line').count(),4)
  await image.click()
  await chat.locator('.oc-image img').waitFor()
  await image.click()
  assert.equal(await notice.getAttribute('aria-expanded'),'false')
  await hiddenReply(chat)
  await notice.click()
  assert.equal(await notice.getAttribute('aria-expanded'),'true')
  const original = chat.locator('.oc-job-notice + .oc-plain')
  await original.waitFor()
  assert.equal(await original.innerText(),reply,'子代理回信应包含全部原文和换行，不重复显示协议包装')
  await notice.click()
  assert.equal(await notice.getAttribute('aria-expanded'),'false')
  await hiddenReply(chat)
  await work.click()
  await checkCollapsed(chat)
}

async function checkNavigation(page, chat, start) {
  const up = chat.locator('.oc-footer').getByTitle(/回复.*开头/)
  const down = chat.locator('.oc-jump[title="回到底部"]')
  const atBottom = () => page.waitForFunction(() => {
    const node = document.querySelector('.primary-view .oc-scroll')
    return node && node.scrollTop > node.clientHeight && node.scrollHeight-node.scrollTop-node.clientHeight <= 2
  })
  await atBottom()
  assert.equal(await chat.locator('.ot-turn-rail').count(),0)
  await up.waitFor()
  const button = await up.boundingBox(), input = await chat.locator('.oc-compose textarea[aria-label="消息"]').boundingBox()
  assert.ok(button && input && button.y+button.height <= input.y+1,'回复开头按钮应位于输入框上方')
  await up.click()
  await down.waitFor()
  // Match the final text, since thinking and tool rows also render as assistants.
  await page.waitForFunction(start => {
    const node = document.querySelector('.primary-view .oc-scroll')
    const body = [...node.querySelectorAll('.oc-assistant .oc-body')].find(el=>el.textContent.startsWith(start))
    if (!body) return false
    const offset = body.getBoundingClientRect().top - node.getBoundingClientRect().top
    return offset >= -2 && offset <= 32 && body.clientHeight > node.clientHeight*2
  },start)
  assert.equal(await chat.locator('.ot-turn-rail').count(),0)
  await down.click()
  await atBottom()
  await down.waitFor({state:'hidden'})
}

async function test() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-reply-fold-')), data = path.join(base,'data')
  const env = {...process.env}
  for (const key of Object.keys(env)) if (/API_KEY|TOKEN|^FORGE_|^ORBIT_|^PI_|^OMP_|^ELECTRON_|^NODE_|_PROXY$/i.test(key)) delete env[key]
  Object.assign(env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,FORGE_DATA:data,FORGE_PRIVATE_ROOT:base,FORGE_AGY_ARCHIVE:path.join(base,'archive')})
  let app, page, safe = false
  try {
    for (const item of cases) journal(base,item)
    app = await require('./smoke-launch.cjs')({entry:__filename,env})
    page = await app.firstWindow()
    page.setDefaultTimeout(12000)
    const errors = []
    page.on('pageerror',error=>errors.push(error.message))
    const info = await page.evaluate(()=>window.forge.call('info'))
    assert.equal(info.dataDir,data)
    assert.equal(info.standalone,true)
    safe = true
    const chat = page.locator('.primary-view .oc-chat')
    for (const {title,start,contact} of cases) {
      await page.locator('.on-row').getByText(title,{exact:true}).first().click()
      await chat.locator('.oc-assistant .oc-body').getByText(`${start}结束`,{exact:true}).waitFor()
      assert.deepEqual(await chat.locator('.oc-user .oc-body').allTextContents(),contact ? [] : [question])
      if (contact) await checkCollapsed(chat)
      await checkNavigation(page,chat,start)
      if (contact) await checkFold(chat)
      assert.deepEqual(await page.evaluate(()=>window.forge.call('workers')),[])
      assert.deepEqual(errors,[])
      console.log(`${title}通过`)
    }
  } finally {
    if (safe && !page.isClosed()) await page.evaluate(()=>window.forge.call('shutdown')).catch(()=>{})
    if (app) await app.close().catch(()=>{})
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:12,retryDelay:150})
  }
}
if (process.versions.electron) require('./smoke-host.cjs').start({standalone:true})
else test().then(()=>process.exit(0),error=>{console.error(error.stack);process.exit(1)})
