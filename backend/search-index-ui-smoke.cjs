// node backend/search-index-ui-smoke.cjs — standalone Electron, four disposable histories, no model.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { randomUUID } = require('node:crypto')

const query = '云上小镇夏夜冒险记', nearQuery = '云上小镇春日冒险记'
const bodyQuery = '已完成', question = '进展如何？'
function sample(source, name, topic, result) {
  return { source, name, title: `${query} · ${topic}`, answer: `${query}${bodyQuery}${result}。` }
}
const forge = sample('omp', 'Forge', '分镜', '镜头编排')
const legacy = sample('omp-legacy', 'OMP', '音乐', '配乐录制')
const agy = sample('agy', 'Antigravity', '美术', '场景绘制')
const hermes = sample('hermes', 'Hermes', '配音', '对白校对')
const external = [legacy, agy, hermes], all = [forge, ...external]

function seed(env) {
  const { DatabaseSync } = require('node:sqlite')
  // Reuse a raw UUID across installations so that dropping the source prefix loses a result.
  const id = randomUUID(), hermesId = '20260101_120000_abcdef', cwd = path.join(env.HOME, 'project')
  const now = Date.now() - 2000, timestamp = new Date(now).toISOString()
  fs.mkdirSync(cwd)
  function journal(home, chat) {
    const file = path.join(home, '.omp/agent/sessions/--project--', id + '.jsonl')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const rows = [
      { type: 'session', version: 3, id, title: chat.title, cwd, timestamp },
      { type: 'message', id: '00000001', parentId: null, timestamp,
        message: { role: 'user', attribution: 'user', content: question, timestamp: now } },
      { type: 'message', id: '00000002', parentId: '00000001', timestamp: new Date(now + 1000).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: chat.answer }], stopReason: 'stop', timestamp: now + 1000 } },
    ]
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    return file
  }
  function database(root, name, populate) {
    fs.mkdirSync(root)
    const file = path.join(root, name), db = new DatabaseSync(file)
    try { populate(db) } finally { db.close() }
    return file
  }
  const files = [journal(path.join(env.HOME, 'home'), forge), journal(env.HOME, legacy)]
  files.push(database(env.FORGE_AGY_ARCHIVE, 'conversation_summaries.db', db => {
    db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title,preview,workspace_uris,last_modified_time);
      CREATE TABLE conversations_fts(conversation_id,chunk_index,user_step_byte_offsets,agent_step_byte_offsets,user_body,agent_body)`)
    db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?)').run(id, agy.title, question, '[]', timestamp)
    db.prepare('INSERT INTO conversations_fts VALUES (?,?,?,?,?,?)').run(id, 0, '[[0,0]]', '[[1,0]]', question, '过期的索引摘要')
  }))
  files.push(database(path.join(env.FORGE_AGY_ARCHIVE, 'conversations'), id + '.db', db => {
    db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)')
    const insert = db.prepare('INSERT INTO steps VALUES (?,?,?)')
    // Nested protobuf text fields 19.2 (user) and 20.1 (assistant), with one-byte lengths.
    function step(tag, field, text) {
      const bytes = Buffer.from(text)
      assert.ok(bytes.length + 2 < 128)
      return Buffer.concat([Buffer.from([tag, 1, bytes.length + 2, field, bytes.length]), bytes])
    }
    insert.run(0, 14, step(0x9a, 0x12, question))
    insert.run(1, 15, step(0xa2, 0x0a, agy.answer))
  }))
  files.push(database(env.HERMES_HOME, 'state.db', db => {
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,source TEXT,started_at REAL,last_activity_at REAL,cwd TEXT,title TEXT,
        parent_session_id TEXT,end_reason TEXT,hidden INTEGER DEFAULT 0,archived INTEGER DEFAULT 0,pinned INTEGER DEFAULT 0);
      CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,timestamp REAL,tool_calls TEXT,
        reasoning TEXT,reasoning_content TEXT,display_kind TEXT,active INTEGER DEFAULT 1,compacted INTEGER DEFAULT 0,_compressed_summary INTEGER DEFAULT 0)`)
    db.prepare('INSERT INTO sessions(id,source,started_at,last_activity_at,cwd,title) VALUES (?,?,?,?,?,?)')
      .run(hermesId, 'cli', now / 1000, now / 1000 + 1, cwd, hermes.title)
    const insert = db.prepare('INSERT INTO messages(session_id,role,content,timestamp) VALUES (?,?,?,?)')
    insert.run(hermesId, 'user', question, now / 1000)
    insert.run(hermesId, 'assistant', hermes.answer, now / 1000 + 1)
  }))
  const originals = files.map(file => ({ file, bytes: fs.readFileSync(file), mtime: fs.statSync(file).mtimeMs }))
  return function unchanged() {
    for (const { file, bytes, mtime } of originals) {
      assert.equal(fs.statSync(file).mtimeMs, mtime, file)
      assert.deepEqual(fs.readFileSync(file), bytes, file)
    }
  }
}

async function beforeBuild(page) {
  const nav = page.locator('.forge-nav')
  await page.keyboard.press('Control+k')
  const input = nav.getByLabel('搜索对话', {exact:true})
  await input.fill(query)
  for (const chat of all) await nav.locator(`.on-session[data-source="${chat.source}"]`).filter({hasText:chat.title}).waitFor()
  const missing = nav.locator('.on-search-incomplete')
  await missing.waitFor()
  const text = await missing.textContent()
  for (const chat of external) assert.ok(text.includes(chat.name),text)
  assert.ok(text.includes('存储管理'),text)
  await input.press('Escape')
  await missing.waitFor({state:'hidden'})
}

async function buildIndexes(page, call) {
  await page.locator('.on-footer [title="设置"]').click()
  const settings = page.getByRole('dialog', { name: '工作台设置' })
  await settings.getByRole('button', { name: '存储管理', exact: true }).click()
  const panel = settings.getByRole('region', { name: '搜索索引', exact: true })
  for (const { source } of external) {
    const row = panel.locator(`[data-source="${source}"]`)
    await row.locator('button[data-action="build"]').click()
    await panel.locator(`[data-source="${source}"][data-phase="ready"]`).waitFor()
  }
  await panel.locator('[data-source="hermes"] .st-index-segments').getByText('历史段已收录 1 / 1', { exact: true }).waitFor()
  const { sources } = await call('searchIndex', { action: 'status' })
  for (const { source } of external) assert.equal(sources.find(item => item.source === source)?.phase, 'ready', source)
  const { groups, incomplete } = await call('archiveSearch', { text: bodyQuery, sources: external.map(chat => chat.source) })
  assert.deepEqual(incomplete, [])
  assert.equal(groups.length, external.length)
  for (const chat of external) {
    const hit = groups.find(group => group.source === chat.source)
    assert.equal(hit?.role, 'assistant', chat.name)
    assert.equal(hit.count, 1, chat.name)
    assert.ok(hit.snippet.includes(chat.answer), chat.name)
  }
  if (process.env.FORGE_INDEX_SCREENSHOT) await panel.screenshot({ path: process.env.FORGE_INDEX_SCREENSHOT })
  await settings.locator('[title="关闭设置"]').click()
  await settings.waitFor({ state: 'hidden' })
}

async function checkSearch(page) {
  const nav = page.locator('.forge-nav'), input = nav.getByLabel('搜索对话', { exact: true })
  const sources = nav.locator('.on-source'), view = page.locator('.primary-view')
  const title = chat => nav.locator(`.on-session[data-source="${chat.source}"]`)
  const body = chat => nav.locator(`.on-body-result[data-source="${chat.source}"]`)
  async function open() {
    await page.keyboard.press('Control+k')
    await nav.locator('.on-search input:focus').waitFor()
  }
  async function results(enabled, text = query) {
    const near = text === nearQuery
    const start = performance.now()
    await input.fill(text)
    if (near) {
      // Time the rendered results, including input, debounce and both search requests.
      await page.waitForFunction(count =>
        document.querySelectorAll('.forge-nav .on-session[data-near="title"] .on-open mark').length === count &&
        document.querySelectorAll('.forge-nav .on-body-result[data-near="body"] .on-result-preview mark').length === count,
      enabled.length)
      console.log(`Near titles and bodies (${enabled.length} sources, including debounce): ${Math.round(performance.now() - start)} ms`)
      for (const [kind, label] of [['title', '相近标题'], ['body', '相近正文']]) {
        await nav.locator(`.on-result-heading[data-near="${kind}"]`).filter({ hasText: label }).waitFor()
      }
    }
    for (const chat of enabled) {
      const label = title(chat).locator('.on-open > span').filter({ hasText: chat.title })
      const preview = body(chat).locator('.on-result-preview')
      for (const match of [label, preview]) {
        const mark = match.locator('mark')
        await mark.waitFor()
        assert.equal(await mark.textContent(), query, chat.name)
      }
      await body(chat).locator('.on-result-title').filter({ hasText: chat.title }).waitFor()
      assert.ok((await preview.textContent()).includes(chat.answer), chat.name)
      assert.equal(await title(chat).getAttribute('data-near'), near ? 'title' : null, chat.name)
      assert.equal(await body(chat).getAttribute('data-near'), near ? 'body' : null, chat.name)
      if (near) await body(chat).getByText('近似匹配', { exact: true }).waitFor()
      for (const row of [title(chat), body(chat)]) {
        const badge = row.locator('.on-result-source')
        await badge.waitFor()
        assert.equal(await badge.textContent(), chat.name)
      }
    }
    assert.equal(await nav.locator('.on-session').count(), enabled.length)
    assert.equal(await nav.locator('.on-body-result').count(), enabled.length)
    assert.equal(await nav.locator('.on-search-incomplete').count(), 0)
  }
  async function selected(chat) {
    await sources.getByRole('button', { name: chat.name, exact: true, pressed: true }).waitFor()
    await view.locator('.oc-assistant .oc-body').filter({ hasText: chat.answer }).waitFor()
  }
  await open()
  await nav.locator('.on-search-mode').click()
  for (const name of ['全部已启用来源', '标题和正文']) {
    await page.getByRole('menuitemradio', { name, exact: true, checked: true }).waitFor()
  }
  await page.keyboard.press('Escape')
  await results(all)
  if (process.env.FORGE_GLOBAL_SCREENSHOT) await nav.screenshot({ path: process.env.FORGE_GLOBAL_SCREENSHOT })
  await title(hermes).locator('.on-open').click()
  await selected(hermes)

  const find = view.locator('.ot-find input[aria-label="查找当前对话"]')
  async function openBody(chat, matchedText) {
    await body(chat).click()
    await selected(chat)
    await find.waitFor()
    assert.equal(await find.inputValue(), matchedText)
    await page.waitForFunction(({ answer, text }) => {
      const ranges = CSS.highlights.get('forge-current')
      if (ranges?.size !== 1) return false
      const [range] = ranges, element = range.startContainer.parentElement
      return range.toString() === text && element.closest('.primary-view .oc-assistant .oc-body')?.textContent.includes(answer)
    }, { answer: chat.answer, text: matchedText })
    await find.press('Escape')
    await find.waitFor({ state: 'hidden' })
  }
  // Search from each archive as well as Forge. A matching title alone cannot satisfy this query.
  for (const chat of [...external, forge]) {
    await open()
    await input.fill(bodyQuery)
    await body(chat).locator('.on-result-preview mark').filter({ hasText: bodyQuery }).waitFor()
    await openBody(chat, bodyQuery)
  }

  await open()
  await results(all, nearQuery)
  if (process.env.FORGE_NEAR_SCREENSHOT) await nav.screenshot({ path: process.env.FORGE_NEAR_SCREENSHOT })
  await openBody(hermes, query)

  await nav.locator('.on-footer [title="设置"]').click()
  await page.getByRole('dialog', { name: '工作台设置' }).getByRole('button', { name: '常规', exact: true }).click()
  await page.getByRole('switch', { name: '显示 Hermes', exact: true, checked: true }).click()
  await sources.getByRole('button', { name: 'Hermes', exact: true }).waitFor({ state: 'hidden' })
  await page.locator('[title="关闭设置"]').click()
  await open()
  for (const text of [query, nearQuery]) {
    await results([forge, legacy, agy], text)
    assert.equal(await title(hermes).count(), 0)
    assert.equal(await body(hermes).count(), 0)
  }
}

async function test() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-search-index-')), errors = []
  let app, page, isolated = false
  try {
    const env = require('./standalone-ui-smoke.cjs').standaloneEnv(base)
    assert.equal(env.HOME, base)
    assert.equal(env.FORGE_AGY_ARCHIVE, path.join(base, 'archive'))
    assert.equal(env.HERMES_HOME, path.join(base, 'hermes-home'))
    assert.equal(env.FORGE_DATA, path.join(base, 'data'))
    const unchanged = seed(env)
    app = await require('./smoke-launch.cjs')({ entry: __filename, env })
    page = await app.firstWindow()
    page.setDefaultTimeout(12000)
    page.on('pageerror', error => errors.push(error.message))
    const call = (method, params) => page.evaluate(([name, args]) => window.forge.call(name, args), [method, params])
    const info = await call('info')
    assert.equal(info.dataDir, env.FORGE_DATA)
    assert.equal(info.standalone, true)
    isolated = true
    assert.deepEqual(info.archiveSources, { 'omp-legacy': true, agy: true, hermes: true })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1200, 1100))
    await page.locator('.on-row').getByText(forge.title, { exact: true }).waitFor()
    await beforeBuild(page)
    await buildIndexes(page, call)
    unchanged()
    await checkSearch(page)
    assert.deepEqual((await call('history')).map(row => row.title), [forge.title])
    assert.deepEqual(await call('workers'), [])
    assert.deepEqual(errors, [])
    unchanged()
  } finally {
    if (isolated && !page.isClosed()) await page.evaluate(() => window.forge.call('shutdown')).catch(() => {})
    if (app) await app.close().catch(() => {})
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 })
  }
}

if (process.versions.electron) require('./smoke-host.cjs').start({ standalone: true })
else test().then(() => { console.log('Offscreen search index, four-source exact and near results, navigation, highlights, hidden source and original histories OK'); process.exit(0) },
  error => { console.error(error.stack); process.exit(1) })
