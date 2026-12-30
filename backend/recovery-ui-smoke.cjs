// node backend/recovery-ui-smoke.cjs — reopen a kept answer in the hidden source desktop.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const http = require('node:http'), {once} = require('node:events'), {randomUUID} = require('node:crypto')
const launchDesktop = require('./smoke-launch.cjs'), {profile} = require('./fuse-smoke.cjs')

const question = '请列出已经核对的条目。'
const answer = '已核对第一项，编号 7281。'
const errorMessage = 'Please include the request ID req-7281 (server_error)'
const reconnectHint = '重连后已恢复 eval 状态 7281。'
const receipt = '已保留中断前的正文，可在本对话继续。'

function writeHistory(cwd, id) {
  const bucket = path.join(process.env.PI_CODING_AGENT_DIR, 'sessions', '-project')
  const now = Date.now(), timestamp = new Date(now - 500).toISOString()
  const user = {type:'message', id:'00000001', parentId:null, timestamp,
    message:{role:'user', content:question, timestamp:now - 500}}
  const failed = {type:'message', id:'00000002', parentId:user.id, timestamp:new Date(now - 100).toISOString(),
    message:{role:'assistant', provider:'demo-local', model:'demo-root', api:'openai-completions',
      content:[{type:'text', text:answer}], stopReason:'error', errorMessage, timestamp:now - 200}}
  const exit = {type:'custom', id:'00000003', parentId:failed.id, timestamp:new Date(now - 75).toISOString(),
    customType:'session_exit'}
  const context = {type:'custom_message', id:'00000004', parentId:exit.id, timestamp:new Date(now - 50).toISOString(),
    customType:'eval-state-context', display:false, attribution:'agent', content:reconnectHint}
  const activation = {type:'custom', id:'00000005', parentId:context.id, timestamp:new Date(now - 25).toISOString(),
    customType:'session_activation'}
  const kept = {type:'custom_message', id:'00000006', parentId:activation.id, timestamp:new Date(now).toISOString(),
    customType:'forge-kept-answer', display:true, content:receipt,
    details:{sourceId:failed.id, sourceTimestamp:failed.message.timestamp}}
  const rows = [{type:'session', version:3, id, cwd, timestamp, title:'保留中断正文检查'},
    user, failed, exit, context, activation, kept]
  fs.mkdirSync(bucket, {recursive:true})
  const file = path.join(bucket, timestamp.replace(/[.:]/g, '-') + '_' + id + '.jsonl')
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
}

async function test() {
  const original = process.cwd(), base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-recovery-ui-'))
  const dataDir = path.join(base, 'data'), cwd = path.join(base, 'project'), id = randomUUID()
  let app, page, isolated = false, requests = 0
  const errors = []
  const server = http.createServer((req, res) => {
    if (req.method === 'POST') requests++
    res.writeHead(404).end()
  })
  const call = method => page.evaluate(name => window.forge.call(name), method)
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    profile(base, cwd, dataDir, server.address().port)
    Object.assign(process.env, {
      APPDATA:base, LOCALAPPDATA:base, TEMP:base, TMP:base, TMPDIR:base,
      XDG_CONFIG_HOME:base, XDG_CACHE_HOME:base, XDG_DATA_HOME:base, XDG_STATE_HOME:base,
      HERMES_HOME:path.join(base, 'hermes-home'), OMP_DAEMON_DIR:path.join(base, 'daemon'),
      HTTP_PROXY:'http://127.0.0.1:1', HTTPS_PROXY:'http://127.0.0.1:1',
    })
    fs.writeFileSync(path.join(dataDir, 'desktop-options.json'), JSON.stringify({acceleration:false, tray:false, bell:'off', motion:'reduce'}))
    writeHistory(cwd, id)
    app = await launchDesktop()
    page = await app.firstWindow()
    page.setDefaultTimeout(13000)
    page.on('pageerror', error => errors.push(error.message))
    const info = await call('info')
    assert.equal(info.dataDir, dataDir)
    assert.equal(info.home, base)
    isolated = true
    await page.evaluate(id => localStorage.setItem('forge.last', JSON.stringify(id)), id)
    await page.reload()

    const timeline = page.locator('.primary-view .oc-chat .ot-list')
    await timeline.locator('.oc-user').filter({hasText:question}).waitFor()
    const reply = timeline.locator('.oc-assistant')
    await reply.locator('.oc-markdown').getByText(answer, {exact:true}).waitFor()
    const badge = reply.locator('.ot-recovery')
    await badge.waitFor()
    assert.equal(await badge.innerText(), '已保留中断正文')
    const visible = await timeline.innerText()
    assert.equal(visible.split(answer).length - 1, 1, visible)
    assert(!visible.includes(receipt), visible)
    assert(!visible.includes(reconnectHint), visible)
    assert.doesNotMatch(visible, /req-7281|server_error|eval-state-context|自动恢复|自动续写/)
    assert.equal(await timeline.locator('.oc-error').count(), 0)
    // Chromium exposes the original request error as the badge's native hover hint.
    await badge.hover()
    assert.equal(await badge.getAttribute('title'), errorMessage)
    assert.deepEqual(await call('workers'), [])
    assert.equal(requests, 0)
    assert.deepEqual(errors, [])
    console.log('Recovery UI OK: one kept answer, original server error in the badge title only, no model calls')
  } catch (error) {
    if (isolated) console.error(errors, (await page.locator('body').innerText().catch(() => '')).slice(-600))
    throw error
  } finally {
    if (isolated) await call('shutdown').catch(() => {})
    if (app) await app.close().catch(() => {})
    process.chdir(original)
    server.close()
    server.closeAllConnections()
    await fs.promises.rm(base, {recursive:true, force:true, maxRetries:10, retryDelay:180})
  }
}
test().catch(error => { console.error(error); process.exitCode = 1 })
