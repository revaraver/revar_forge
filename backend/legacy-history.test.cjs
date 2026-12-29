'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createLegacyHistory } = require('./legacy-history.cjs')
const { createProjectIndex } = require('./history.cjs')
const { createHistoryPages } = require('./history-pages.cjs')
const promptTimes = require('./prompt-times.cjs')

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-legacy-'))
  t.after(() => fs.rm(base, {recursive:true, force:true}))
  const agent = path.join(base, 'agent')
  const root = path.join(agent, 'sessions')
  const bucket = path.join(root, 'project')
  const blobs = path.join(agent, 'blobs')
  const history = createLegacyHistory(agent)
  async function save(name, id, entries, extra = {}) {
    await fs.mkdir(bucket, {recursive:true})
    const file = path.join(bucket, name + '.jsonl')
    const header = {type:'session', id, cwd:base, ...extra}
    await fs.writeFile(file, [header, ...entries].map(e => JSON.stringify(e)).join('\n'))
    return file
  }
  return {base, agent, root, bucket, blobs, history, save}
}

const message = (id, content, role = 'user') => ({type:'message', id, message:{role, content}})
const image = hash => ({type:'image', mimeType:'image/png', data:`blob:sha256:${hash}`})
const hash = 'a'.repeat(64)
const longJournal = () => Array.from({length:240}, (_, i) => message(`m${i}`, `消息 ${i}`))

test('目录缺失时不创建文件；沿用原索引的续接、分支和全文检索，不查询当前引擎', async t => {
  const {agent, history, save} = await fixture(t)
  t.mock.method(require('./engine.cjs'), 'paths', () => assert.fail('不应查询当前配置'))
  assert.deepEqual(await history.list(), [])
  assert.deepEqual(await history.search({text:'不存在'}), [])
  await assert.rejects(fs.stat(agent), {code:'ENOENT'})
  await save('old', 'old', [message('a', '过期')], {timestamp:'2020-01-01'})
  const active = await save('active', 'current', [
    message('a', '第一条'), message('b', '废弃分支'),
    {...message('c', 'Needle in body', 'assistant'), parentId:'a'},
    {...message('d', '最后一条'), timestamp:'2099-01-01T00:00:00Z'}
  ], {continuationOf:'old', title:'续接标题'})
  await fs.writeFile(active, '\uFEFF' + await fs.readFile(active, 'utf8'))
  await save('fork', 'child', [message('a', '独立分支')], {branchOf:'current'})
  const rows = await history.list()
  assert.deepEqual(rows.map(r => r.id).sort(), ['legacy:child','legacy:current'])
  for (const row of rows) {
    assert.equal(row.source, 'omp-legacy')
    assert.equal(row.id, `legacy:${row.originalId}`)
    assert.ok(!('sid' in row) && !('held' in row))
  }
  assert.equal(rows.find(r => r.originalId === 'child').parent, 'legacy:current')
  const current = rows.find(r => r.originalId === 'current')
  assert.equal(current.lastPrompt, Date.parse('2099-01-01T00:00:00Z'))
  assert.equal(current.messageAt, current.lastPrompt)
  assert.deepEqual(await history.search({text:'续接标题'}), ['legacy:current'])
  assert.deepEqual(await history.search({text:'  NEEDLE  '}), ['legacy:current'])
  for (const text of ['废弃分支', '过期', ' ']) assert.deepEqual(await history.search({text}), [])
  await assert.rejects(history.open('w', {id:'legacy:old'}), /未找到/)
  const snapshot = await history.open('w', {id:'legacy:current'})
  assert.equal(snapshot.sid, 'legacy:current')
  assert.equal(snapshot.state.sessionId, snapshot.sid)
  assert.equal(snapshot.historyPage, undefined)
  assert.deepEqual(snapshot.messages.map(m => m.content), ['第一条','Needle in body','最后一条'])
})

test('只接受带前缀的索引 ID，拒绝指定日志和路径，重新核验原始会话', async t => {
  const {history, save, base} = await fixture(t)
  const file = await save('different-name', 'one', [message(undefined, '旧版记录')], {version:1})
  const outside = path.join(base, 'other.jsonl')
  await fs.copyFile(file, outside)
  for (const id of ['one', 'legacy:../other', 'legacy:..\\other', 'legacy:different-name', 'legacy:missing']) {
    await assert.rejects(history.open('w', {id}))
  }
  const id = 'legacy:one'
  await assert.rejects(history.open('w', {id, file:outside}), /指定文件/)
  const snapshot = await history.open('w', {id})
  assert.equal(snapshot.state.sessionFile, file)
  assert.equal(snapshot.messages[0].content, '旧版记录')
  await save('different-name', 'replacement', [message('x', '另一条记录')])
  await assert.rejects(history.open('w', {id}), /未找到/)
})

test('同 ID 的不同 agent 隔离索引、分页和图片，按窗口释放且不修改原始文件', async t => {
  const a = await fixture(t), b = await fixture(t)
  const entries = longJournal()
  entries[0] = message('m0', [image(hash)])
  entries[239] = message('m239', [image(hash), image('b'.repeat(64))])
  async function prepare({history, blobs, save}, data) {
    await fs.mkdir(blobs, {recursive:true})
    await fs.writeFile(path.join(blobs, hash), data)
    const file = await save('journal', 'shared', entries)
    const original = await fs.readFile(file)
    const {messages, historyPage} = await history.open('w', {id:'legacy:shared'})
    assert.ok(messages[0].deferred)
    const expected = Buffer.from(data).toString('base64')
    assert.equal(messages.at(-1).content[0].data, expected)
    assert.equal(messages.at(-1).content[1].text, '[图片文件已丢失]')
    let before = historyPage.before
    while (before) {
      const page = await history.page('w', {token:historyPage.token, before})
      assert.equal(page.from + page.messages.length, before)
      before = page.from
      if (!before) assert.equal(page.messages[0].content[0].data, expected)
    }
    assert.deepEqual(await fs.readFile(file), original)
    assert.equal(await fs.readFile(path.join(blobs, hash), 'utf8'), data)
    assert.deepEqual(await fs.readdir(blobs), [hash])
    return historyPage
  }
  const [first, second] = await Promise.all([prepare(a, '图片 A'), prepare(b, '图片 B')])
  await assert.rejects(a.history.page('w', second), /失效/)
  await assert.rejects(a.history.page('other', first), /失效/)
  a.history.release('other', first.token)
  a.history.release('w', '')
  await a.history.page('w', first)
  a.history.release('w', first.token)
  await assert.rejects(a.history.page('w', first), /失效/)
  b.history.release('w')
  await assert.rejects(b.history.page('w', second), /失效/)
})

test('Forge 和旧 OMP 同 UUID 的当前分支、分页令牌及最后提问时间相互独立', async t => {
  const current = await fixture(t), legacy = await fixture(t)
  const uuid = 'c50014f7-495d-4171-bc43-ab16c680c78b', id = `legacy:${uuid}`
  const pages = createHistoryPages(current.root)
  const index = createProjectIndex(current.root)
  t.mock.method(require('./engine.cjs'), 'paths', () => ({agent:current.agent}))
  async function prepare({save}, title, time) {
    const entries = longJournal()
    entries[0].message.content = title
    entries[239].message.timestamp = time
    entries.push({...message('other', '废弃分支'), timestamp:'2099-01-01T00:00:00Z'},
      {...message('answer', '回复', 'assistant'), parentId:'m239'})
    return save('same', uuid, entries)
  }
  const file = await prepare(current, '新来源', 100)
  await prepare(legacy, '旧来源', 200)
  const [rows, oldRows] = await Promise.all([index.projectRows(), legacy.history.list()])
  assert.deepEqual(await Promise.all([promptTimes(rows, [id,uuid]), promptTimes(oldRows, [id,uuid])]),
    [{[uuid]:100}, {[id]:200}])
  assert.deepEqual(await promptTimes([...oldRows, ...rows], [uuid,id]), {[uuid]:100, [id]:200})
  assert.deepEqual(await promptTimes(oldRows, [uuid]), {})
  assert.deepEqual(await promptTimes(rows, [id]), {})
  const live = await pages.offline('w', {file, sid:uuid})
  const old = await legacy.history.open('w', {id})
  assert.equal(live.state.sessionId, uuid)
  assert.equal(old.state.sessionId, id)
  assert.equal(old.messages.at(-2).timestamp, 200)
  assert.equal(old.messages.length, 241)
  await assert.rejects(pages.page('w', old.historyPage), /失效/)
  await assert.rejects(legacy.history.page('w', live.historyPage), /失效/)
  const first = {before:1, token:old.historyPage.token}
  assert.equal((await legacy.history.page('w', first)).messages[0].content, '旧来源')
  legacy.history.release('w')
  assert.equal((await pages.page('w', {before:1, token:live.historyPage.token})).messages[0].content, '新来源')
  pages.release('w')
})

test('列表生成后日志被替换，promptTimes 不把新会话的时间记到旧 ID 下', async t => {
  const {history, save} = await fixture(t)
  const question = timestamp => ({type:'message', id:'q', message:{role:'user', content:'问题', timestamp}})
  await save('journal', 'one', [question(100)])
  const rows = await history.list()
  const file = await save('journal', 'two', [question(200), message('last', '回复', 'assistant')])
  assert.deepEqual(await promptTimes(rows, ['legacy:one']), {})
  const fixed = new Date('2020-01-01T00:00:00Z')
  await fs.utimes(file, fixed, fixed)
  const first = await history.list()
  assert.deepEqual(await promptTimes(first, ['legacy:two']), {'legacy:two':200})
  await save('journal', 'two', [question(300), message('last', '回复', 'assistant')])
  await fs.utimes(file, fixed, fixed)
  const rewritten = await history.list()
  assert.equal(rewritten[0].size, first[0].size)
  assert.equal(rewritten[0].updated, first[0].updated)
  assert.deepEqual(await promptTimes(rewritten, ['legacy:two']), {'legacy:two':300})
})

test('换成相同消息偏移和编号的其他日志后旧令牌失效', async t => {
  const {base, history, save} = await fixture(t)
  const entries = longJournal()
  const file = await save('journal', 'aaa', entries)
  const {historyPage} = await history.open('w', {id:'legacy:aaa'})
  await fs.rename(file, path.join(base, 'original'))
  await save('journal', 'bbb', entries)
  await assert.rejects(history.page('w', historyPage), /文件已变化/)
})

test('日志和图片文件的符号链接均不可读', async t => {
  const {base, history, save, blobs} = await fixture(t)
  const file = await save('journal', 'journal', [message('m', [image(hash)])])
  const outside = path.join(base, 'outside.jsonl')
  await fs.rename(file, outside)
  try { await fs.symlink(outside, file, 'file') }
  catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('当前用户无文件符号链接权限')
    throw error
  }
  assert.deepEqual(await history.list(), [])
  await assert.rejects(history.open('w', {id:'legacy:journal'}), /未找到/)
  await fs.unlink(file)
  await fs.copyFile(outside, file)
  await fs.mkdir(blobs)
  await fs.symlink(outside, path.join(blobs, hash), 'file')
  await assert.rejects(history.open('w', {id:'legacy:journal'}), /符号链接/)
})

test('不跟随 sessions、项目目录或 blobs 链接，打开后替换目录也不能翻页', async t => {
  const {base, history, save, bucket, root, blobs} = await fixture(t)
  await save('long', 'long', longJournal())
  const rows = await history.list()
  const {historyPage} = await history.open('w', {id:'legacy:long'})
  const outside = path.join(base, 'outside')
  await fs.rename(bucket, outside)
  await fs.symlink(outside, bucket, 'junction')
  assert.deepEqual(await history.list(), [])
  assert.deepEqual(await history.search({text:'消息'}), [])
  await assert.rejects(history.open('w', {id:'legacy:long'}))
  await assert.rejects(history.page('w', historyPage), /符号链接/)
  await assert.rejects(promptTimes(rows, ['legacy:long']), /符号链接/)
  await fs.unlink(bucket)
  await fs.writeFile(path.join(outside, hash), 'outside')
  await fs.symlink(outside, blobs, 'junction')
  await save('image', 'image', [message('m', [image(hash)])])
  await assert.rejects(history.open('w', {id:'legacy:image'}), /符号链接/)
  const moved = path.join(base, 'moved')
  await fs.rename(root, moved)
  await fs.symlink(moved, root, 'junction')
  await assert.rejects(history.list(), /符号链接/)
  await assert.rejects(history.open('w', {id:'legacy:image'}), /符号链接/)
})
