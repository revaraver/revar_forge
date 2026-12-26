'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomUUID } = require('node:crypto')
const createMemo = require('./memo.cjs')
const { forkMemo } = createMemo

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-memo-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const dataDir = path.join(root, 'profile')
  const events = []
  const api = createMemo({ dataDir, broadcast: event => events.push(event) })
  function put(name, content) {
    const file = path.join(root, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
    return file
  }
  return { root, dataDir, put, events, ...api }
}

function archiveFixture(t, history = []) {
  const { root, put, dataDir, events } = fixture(t)
  const id = randomUUID()
  const before = process.env.FORGE_AGY_ARCHIVE
  const file = require.resolve('./agy.cjs')
  const cached = require.cache[file]
  const calls = []
  try {
    process.env.FORGE_AGY_ARCHIVE = root
    delete require.cache[file]
    const { agyRead, agyList } = require(file)
    const ctx = { dataDir, broadcast: event => events.push(event), async call(method) {
      calls.push(method)
      if (method === 'history') return history
      if (method === 'agyList') return agyList()
      throw Error('意外调用 ' + method)
    } }
    return {
      ...createMemo(ctx), ctx, calls, root, put, id, agyList, dataDir, events,
      read: () => agyRead({ id: `agy:${id}` }), add: (name, content) => put(`brain/${id}/${name}`, content)
    }
  } finally {
    delete require.cache[file]
    if (cached) require.cache[file] = cached
    if (before === undefined) delete process.env.FORGE_AGY_ARCHIVE
    else process.env.FORGE_AGY_ARCHIVE = before
  }
}

test('独立会话的结构化增改删、AI 来源、时间、标签、置顶、完成与更新通知', async t => {
  const { memoRead, memoSave, memoDelete, dataDir, events } = fixture(t)
  const id = 'workspace-1'
  assert.equal((await memoRead({ id })).revision, '')
  assert.equal(fs.existsSync(dataDir), false)
  const first = await memoSave({ id, item: { type: 'todo', title: ' 审核 ', content: '一\n二', source: 'agent', tags: ['发布', '  发布', '检查'] } })
  const todo = first.memo.items[0]
  assert.deepEqual(todo.tags, ['发布', '检查'])
  assert.equal(todo.title, '审核')
  assert.ok(Date.parse(todo.createdAt))
  assert.deepEqual(events, [{ type: 'memoChanged', id, sid: id }])
  const other = await memoRead({ id: 'workspace-2' })
  assert.deepEqual(other.memo.items, [])
  await memoSave({ id, item: { type: 'link', url: 'https://example.com/a?x=1' } })
  await memoSave({ id, item: { content: '备忘' } })
  await memoSave({ id, item: { id: todo.id, pinned: true, done: true } })
  const loaded = await createMemo({ dataDir }).memoRead({ id })
  assert.equal(loaded.memo.items.length, 3)
  assert.deepEqual(loaded.memo.items[2], { ...todo, pinned: true, done: true, updatedAt: loaded.memo.items[2].updatedAt })
  assert.equal((await memoDelete({ id, itemId: todo.id })).memo.items.length, 2)
  await assert.rejects(memoDelete({ id, itemId: todo.id }), /找不到/)
  await assert.rejects(memoSave({ id, item: { type: 'link', url: 'javascript:alert(1)' } }), /HTTPS/)
  for (const name of ['agy:archive', 'legacy:test']) {
    await assert.rejects(memoSave({ id: name, sid: id, item: { title: '禁止写入' } }), /只读/)
    await assert.rejects(memoDelete({ id, sid: name, itemId: 'x' }), /只读/)
  }
})

test('多文件同名副本、引用、会话 ID 切换、源文件移走后编辑与删除', async t => {
  const { put, memoRead, memoSave, memoDelete, dataDir } = fixture(t)
  const a = put('a/图 1.txt', 'A'), b = put('b/图 1.txt', 'B')
  const id = 'temporary', sid = 'persistent'
  const saved = await memoSave({ id, item: { type: 'file', paths: [a, b, a] }, copyToConversation: true })
  const item = saved.memo.items[0]
  assert.equal(item.paths.length, 2)
  assert.equal(item.path, item.paths[0])
  assert.equal(item.managedCopy, true)
  fs.unlinkSync(a)
  const migrated = await memoRead({ id, sid })
  assert.equal(migrated.memo.conversationId, sid)
  assert.deepEqual(await memoRead({ id }), migrated)
  assert.deepEqual(await createMemo({ dataDir }).memoRead({ id: sid }), migrated)
  const [first, second] = item.paths.map(file => migrated.copies[file])
  assert.ok(first.startsWith(dataDir + path.sep))
  assert.equal(fs.readFileSync(first, 'utf8'), 'A')
  assert.equal(fs.readFileSync(second, 'utf8'), 'B')
  const edit = await memoSave({ id: sid, item: { id: item.id, title: '图', paths: [item.path, b] } })
  assert.deepEqual(edit.memo.items[0].paths, [item.path, b])
  assert.equal(fs.existsSync(second), false)
  await memoDelete({ id: sid, itemId: item.id })
  assert.equal(fs.existsSync(first), false)
  assert.equal(fs.readFileSync(b, 'utf8'), 'B')
})

test('Fork 与写入按顺序执行，双方编辑、删除副本和引用互不影响', async t => {
  const { dataDir, memoRead, memoSave, memoDelete, put } = fixture(t)
  const a = put('a/图.txt', 'A'), b = put('b/图.txt', 'B'), ref = put('外部.txt', '外部')
  const saved = await memoSave({ id: 'a', item: { type: 'file', paths: [a, b] }, copyToConversation: true })
  const { id, paths: [first, second] } = saved.memo.items[0]
  fs.unlinkSync(a)
  const edit = memoSave({ id: 'a', item: { id, paths: [first, second, ref], pinned: true, extra: { x: 1 } } })
  const fork = forkMemo(dataDir, 'a', 'b')
  const original = await edit
  const rollback = await fork
  const branch = await createMemo({ dataDir }).memoRead({ id: 'b' })
  assert.deepEqual(branch.memo, { ...original.memo, conversationId: 'b' })
  assert.notEqual(branch.revision, original.revision)
  fs.writeFileSync(branch.copies[first], '分支')
  fs.writeFileSync(original.copies[second], '原会话')
  assert.equal(fs.readFileSync(original.copies[first], 'utf8'), 'A')
  assert.equal(fs.readFileSync(branch.copies[second], 'utf8'), 'B')
  await memoSave({ id: 'b', item: { id, paths: [first], pinned: false } })
  await rollback()
  assert.equal(fs.existsSync(branch.copies[second]), false)
  assert.deepEqual(await memoRead({ id: 'a' }), original)
  assert.equal(fs.readFileSync(original.copies[second], 'utf8'), '原会话')
  await memoDelete({ id: 'a', itemId: id })
  assert.equal(fs.readFileSync(branch.copies[first], 'utf8'), '分支')
  await memoDelete({ id: 'b', itemId: id })
  assert.equal(fs.readFileSync(ref, 'utf8'), '外部')
  assert.equal(fs.readFileSync(b, 'utf8'), 'B')
})

test('Fork 无备忘不落盘，拒绝档案与覆盖，外部引用离线也可复制并撤销', async t => {
  const { dataDir, memoSave, memoRead, put } = fixture(t)
  const undo = await forkMemo(dataDir, 'a', 'b')
  await undo()
  assert.equal(fs.existsSync(dataDir), false)
  await assert.rejects(forkMemo(dataDir, 'agy:a', 'b'), /只读/)
  await assert.rejects(forkMemo(dataDir, 'a', 'legacy:b'), /只读/)
  const file = put('ref.txt', 'ref')
  const original = await memoSave({ id: 'a', item: { type: 'file', paths: [file] } })
  fs.unlinkSync(file)
  const rollback = await forkMemo(dataDir, 'a', 'b')
  await assert.rejects(forkMemo(dataDir, 'a', 'b'), { code: 'EEXIST' })
  assert.deepEqual((await memoRead({ id: 'b' })).memo.items, original.memo.items)
  await rollback()
  assert.equal((await memoRead({ id: 'b' })).revision, '')
  await forkMemo(dataDir, 'a', 'b')
  await rollback()
  assert.deepEqual((await memoRead({ id: 'b' })).memo.items, original.memo.items)
  assert.deepEqual(await memoRead({ id: 'a' }), original)
})

test('Fork 缺失副本或目录链接不能越界，部分复制失败和显式撤销均清理分支', async t => {
  const { root, dataDir, memoSave, put } = fixture(t)
  const a = put('a.txt', 'A'), b = put('outside/b.txt', 'B')
  const saved = await memoSave({ id: 'a', item: { type: 'file', paths: [a, b] }, copyToConversation: true })
  const [first, second] = Object.values(saved.copies)
  const before = () => fs.readdirSync(dataDir, { recursive: true }).sort()
  const initial = before()
  const rollback = await forkMemo(dataDir, 'a', 'b')
  await rollback()
  assert.deepEqual(before(), initial)
  fs.unlinkSync(second)
  const missing = before()
  await assert.rejects(forkMemo(dataDir, 'a', 'b'), /副本缺失/)
  assert.deepEqual(before(), missing)
  fs.rmdirSync(path.dirname(second))
  fs.symlinkSync(path.join(root, 'outside'), path.dirname(second), 'junction')
  await assert.rejects(forkMemo(dataDir, 'a', 'b'), /链接/)
  assert.equal(fs.readFileSync(first, 'utf8'), 'A')
  assert.equal(fs.readFileSync(b, 'utf8'), 'B')
})

test('批量复制失败回滚，过期写入不覆盖，多次并发提交保留所有条目', async t => {
  const { memoRead, memoSave, put, events, dataDir, root } = fixture(t)
  const id = 'atomic'
  const a = put('ok.txt', 'A')
  const first = await memoSave({ id, item: { title: '原始' } })
  await assert.rejects(memoSave({ id, item: { type: 'file', paths: [a, path.join(root, 'missing.txt')] }, copyToConversation: true }))
  assert.deepEqual(await memoRead({ id }), first)
  assert.equal(events.length, 1)
  assert.equal(fs.readdirSync(dataDir, { recursive: true }).some(s => s.endsWith('ok.txt')), false)
  await Promise.all(['甲', '乙', '丙'].map(title => memoSave({ id, item: { title } })))
  await assert.rejects(memoSave({ id, revision: first.revision, item: { title: '过期' } }), /更新/)
  assert.equal((await memoRead({ id })).memo.items.length, 4)
})

test('局部修改保留根字段、扩展条目和嵌套数据，损坏文档拒绝改写', async t => {
  const { memoSave, dataDir } = fixture(t)
  const id = 'future'
  const doc = (await memoSave({ id, item: { title: '测试', details: { opaque: [1, null, 'xyz'] } } })).memo
  const file = path.join(dataDir, fs.readdirSync(dataDir, { recursive: true }).find(s => s.endsWith('memo.json')))
  doc.items.push({ type: 'future', field: 42 })
  doc.future = { version: 4, nested: [false] }
  fs.writeFileSync(file, JSON.stringify(doc))
  const { memo } = await memoSave({ id, item: { id: doc.items[0].id, title: '更新' } })
  assert.deepEqual(memo.future, doc.future)
  assert.deepEqual(memo.items[0].details, doc.items[0].details)
  assert.deepEqual(memo.items[1], doc.items[1])
  for (const invalid of ['{', '{"other":true}']) {
    fs.writeFileSync(file, invalid)
    await assert.rejects(memoSave({ id, item: { title: '不可覆盖' } }), /保留原文件/)
    assert.equal(fs.readFileSync(file, 'utf8'), invalid)
  }
})

test('Antigravity 原始文档、旧纯文本、搬迁后的副本、未关联附件与未钉选产物', t => {
  const { id, add, read } = archiveFixture(t)
  const file = add('memo_files/图/样本.txt', '独立')
  const loose = add('memo_files/other.txt', '遗留')
  const report = add('report.md', '报告')
  add('draft.png', 'image')
  add('report.md.metadata.json', '{}')
  add('report.md.resolved.2', 'old')
  const old = 'D:\\old\\brain\\' + id + '\\memo_files\\图\\样本.txt'
  const doc = { version: 7, clonedFrom: 'parent', unknown: { a: [null, 1] }, items: [
    { type: 'file', title: '多文件', path: old, paths: [old, report], source: 'agent', managedCopy: true, tags: ['样本'], extra: { keep: true } },
    { type: 'todo', title: '完成', done: true, pinned: true, content: '存档' },
    { type: 'link', url: 'https://example.com/' }, { type: 'future', x: 1 }, null
  ] }
  const raw = '\uFEFF' + JSON.stringify(doc)
  const source = add('memo.json', raw)
  const archive = read()
  assert.deepEqual(archive.memoData, doc)
  assert.deepEqual(archive.memoPaths[0], [file, report])
  assert.equal(archive.memo, `多文件\n${old}\n${report}\n\n完成\n存档\n\nhttps://example.com/`)
  assert.equal(archive.memoFiles.length, 2)
  assert.deepEqual(archive.memoFiles.filter(f => !f.alreadyPinned).map(f => f.path), [loose])
  assert.equal(archive.artifacts.length, 2)
  assert.deepEqual(archive.artifacts.filter(f => !f.alreadyPinned).map(f => f.name), ['draft.png'])
  assert.equal(fs.readFileSync(source, 'utf8'), raw)
  assert.equal(fs.readFileSync(file, 'utf8'), '独立')
})

test('缺失或损坏的 memo.json 不影响独立附件，保留原始内容供检查', t => {
  const { add, read } = archiveFixture(t)
  add('memo_files/orphan.txt', '1')
  assert.equal(read().memoFiles.length, 1)
  add('memo.json', 'bad json')
  const archive = read()
  assert.equal(archive.memoRaw, 'bad json')
  assert.match(archive.notice, /备忘录格式异常/)
  assert.equal(archive.memoFiles.length, 1)
  add('memo.json', JSON.stringify({ items: ['第一行', { title: '第二行', paths: 'memo_files/orphan.txt' }] }))
  assert.equal(read().memo, '第一行\n\n第二行\nmemo_files/orphan.txt')
})

test('memoList 仅查会话标题与备忘，合并无摘要的克隆并保留原始条目', async t => {
  const { DatabaseSync } = require('node:sqlite')
  const { root, put, id, add, calls, memoSave, memoList, agyList } = archiveFixture(t, [{ id: 'native', title: 'Forge 创作' }])
  const clone = randomUUID(), unrelated = randomUUID()
  const original = put('design/稿件 A.txt', '原件')
  const saved = await memoSave({ id: 'native', item: { type: 'file', paths: [original], extra: { keep: true } }, copyToConversation: true })
  const managed = add('memo_files/sub/副本.txt', '备份')
  const nested = add('dir/report.md', '内嵌')
  const old = `D:\\old\\brain\\${id}\\memo_files\\sub\\副本.txt`
  const item = { id: 'shared', type: 'file', source: 'agent', managedCopy: true, path: old,
    paths: [old, `D:\\old\\brain\\${id}\\dir\\report.md`, original], extra: { future: [2] } }
  const raw = '\uFEFF' + JSON.stringify({ conversationId: id, version: 7, future: 42, items: [item] })
  const file = add('memo.json', raw)
  put(`brain/${clone}/memo.json`, raw)
  put(`brain/${unrelated}/other.md`, '不属于备忘')
  put('brain/invalid/memo.json', raw)
  assert.deepEqual(agyList().map(row => row.id).sort(), [`agy:${id}`, `agy:${clone}`].sort())
  const db = new DatabaseSync(path.join(root, 'conversation_summaries.db'))
  db.exec('CREATE TABLE conversation_summaries(conversation_id,title)')
  db.prepare('INSERT INTO conversation_summaries VALUES (?,?)').run(id, '档案标题')
  db.close()
  assert.deepEqual(agyList().map(row => row.id).sort(), [`agy:${id}`, `agy:${clone}`].sort())
  const reads = t.mock.method(fs, 'readFileSync')
  const sql = t.mock.method(DatabaseSync.prototype, 'prepare')
  const result = await memoList()
  assert.deepEqual(calls, ['history', 'agyList'])
  assert.deepEqual(Object.keys(result).sort(), ['hasMore', 'notices', 'rows', 'total'])
  for (const row of result.rows) {
    assert.deepEqual(Object.keys(row).sort(), ['copies', 'files', 'id', 'index', 'item', 'key', 'readOnly', 'revision', 'source', 'title'])
    assert.equal(row.index, 0)
  }
  assert.deepEqual(result.notices, [])
  assert.equal(result.total, 3)
  assert.deepEqual(reads.mock.calls.map(c => path.basename(c.arguments[0])), Array(3).fill('memo.json'))
  for (const { arguments: [statement] } of sql.mock.calls) {
    assert.match(statement, /conversation_summaries/)
    assert.doesNotMatch(statement, /steps|conversations_fts/)
  }
  const rows = new Map(result.rows.map(row => [row.id, row]))
  assert.equal(new Set(result.rows.map(row => row.key)).size, 3)
  assert.equal(rows.get('native').title, 'Forge 创作')
  assert.equal(rows.get('native').revision, saved.revision)
  assert.deepEqual(rows.get('native').item, saved.memo.items[0])
  assert.deepEqual(rows.get('native').files, saved.memo.items[0].paths.map(file=>saved.copies[file] || file))
  assert.deepEqual(rows.get('native').copies, saved.copies)
  assert.equal(rows.get(`agy:${clone}`).title, clone.slice(0, 8))
  const archive = rows.get(`agy:${id}`)
  assert.equal(archive.title, '档案标题')
  assert.equal(archive.readOnly, true)
  assert.deepEqual(archive.item, item)
  assert.deepEqual(archive.files, [managed, nested, original])
  assert.deepEqual(archive.copies, {})
  assert.equal(archive.revision, '')
  assert.equal((await memoList({ query: '创作 DESIGN' })).total, 1)
  assert.equal((await memoList({ query: '档案标题 副本' })).total, 1)
  assert.equal(fs.readFileSync(file, 'utf8'), raw)
})

test('memoList 跨会话筛选、组合搜索、先置顶再按更新时间分页', async t => {
  const { memoList, memoSave, add } = archiveFixture(t)
  const pending = memoSave({ id: 'draft', item: { title: '草稿', type: 'todo', tags: ['待审'] } })
  add('memo.json', JSON.stringify({ items: [
    { type: 'note', title: '笔记', content: '正文 Delta', tags: ['发布'], createdAt: '2024-01-01' },
    { type: 'todo', title: '完成', done: true, updatedAt: '2023-01-01' },
    { type: 'file', title: '附件', paths: '"memo_files/a b.txt"；\'c.txt\'', pinned: true, updatedAt: '2020-01-01' },
    { title: '站点', url: 'https://example.com', pinned: true, updatedAt: '2021-01-01' }
  ] }))
  const all = await memoList({ filter: '' })
  await pending
  const titles = rows => rows.map(row => row.item.title)
  assert.deepEqual(titles(all.rows), ['站点', '附件', '草稿', '笔记', '完成'])
  assert.deepEqual(all.rows[1].files, ['memo_files/a b.txt', 'c.txt'])
  for (const [filter, expected] of Object.entries({
    note: ['笔记'], file: ['附件'], link: ['站点'], todo: ['草稿', '完成'],
    pinned: ['站点', '附件'], open: ['草稿'], done: ['完成']
  })) assert.deepEqual(titles((await memoList({ filter })).rows), expected)
  for (const [query, expected] of [[' 笔记 DELTA #发布 ', '笔记'], ['EXAMPLE', '站点'], ['a B.TXT', '附件'], ['待审 draft', '草稿']]) {
    assert.deepEqual(titles((await memoList({ query })).rows), [expected])
  }
  assert.deepEqual(titles((await memoList({ tag: '发布', query: 'Delta', filter: 'note' })).rows), ['笔记'])
  assert.equal((await memoList({ tag: '发' })).total, 0)
  assert.equal((await memoList({ tag: '草稿' })).total, 0)
  assert.deepEqual(titles((await memoList({ tag: '待审' })).rows), ['草稿'])
  assert.deepEqual(all.rows.map(row => row.index), [3, 2, 0, 0, 1])
  assert.equal((await memoList({ filter: 'done', query: '草稿' })).total, 0)
  const first = await memoList({ offset: 0, limit: 2 }), last = await memoList({ offset: 2, limit: 3 })
  assert.equal(first.total, 5)
  assert.equal(first.hasMore, true)
  assert.equal(last.hasMore, false)
  assert.deepEqual([...first.rows, ...last.rows], all.rows)
  assert.deepEqual((await memoList({ offset: 100 })).rows, [])
  await assert.rejects(memoList({ filter: 'other' }), /筛选/)
})

test('memoList 隔离标题索引和文档损坏，未关联附件仅显示一次，保留扩展类型', async t => {
  const { ctx, id, put, add, memoSave, memoList } = archiveFixture(t)
  ctx.call = async () => { throw Error('不可读取标题') }
  await memoSave({ id: 'bad', item: { title: '无效' } })
  const dir = path.join(ctx.dataDir, 'conversation-memo')
  fs.writeFileSync(path.join(dir, fs.readdirSync(dir)[0], 'memo.json'), '{')
  await memoSave({ id: 'good', item: { content: '可用' } })
  add('memo.json', '{')
  const loose = add('memo_files/loose.txt', '独立附件')
  const other = randomUUID()
  const future = { type: 'future', opaque: { a: 3 } }
  put(`brain/${other}/memo.json`, JSON.stringify({ items: [null, '旧笔记', future] }))
  const { rows, total, notices } = await memoList()
  assert.equal(total, 4)
  assert.equal(notices.length, 4)
  assert.ok(notices.some(message => message.includes(`agy:${id}`)))
  assert.equal(rows.find(row => row.id === 'good').item.content, '可用')
  assert.deepEqual(rows.find(row => row.item.type === 'future').item, future)
  assert.deepEqual(rows.find(row => row.item.type === 'file').files, [loose])
  assert.equal((await memoList({ filter: 'note', query: '旧笔记' })).total, 1)
})

test('memoBrains 单个目录读取失败时返回提示，其他无摘要会话仍可索引', async t => {
  const { id, add, put, memoList, agyList } = archiveFixture(t)
  const blocked = add('memo.json', '{}')
  const other = randomUUID()
  const loose = put(`brain/${other}/memo_files/sub/example.txt`, '仅附件')
  const lstat = fs.lstatSync
  t.mock.method(fs, 'lstatSync', (file, options) => {
    if (file === blocked) throw Object.assign(Error('无权访问'), { code: 'EACCES' })
    return lstat(file, options)
  })
  assert.deepEqual(agyList().map(row => row.id), [`agy:${other}`])
  const { rows, notices } = await memoList({ sources: ['agy'] })
  assert.equal(notices.length, 1)
  assert.ok(notices[0].includes(`agy:${id}`))
  assert.deepEqual(rows.map(row => row.files), [[loose]])
})

test('memoList 仅索引启用的来源，保留占用状态、文件名标点和同时间的分页顺序', async t => {
  const { calls, add, memoSave, memoList } = archiveFixture(t, [{ id: 'native', held: true, title: '忙碌' }])
  await memoSave({ id: 'native', item: { title: '草稿' } })
  const pathName = "memo_files/a,b's;test.txt"
  const file = add(pathName, '副本')
  add('memo.json', JSON.stringify({ items: [
    { id: 'same-time-b', type: 'note', content: '略' },
    { id: 'same-time-a', paths: [pathName], path: pathName }
  ] }))
  const reads = t.mock.method(fs, 'readFileSync')
  assert.equal((await memoList({ sources: [] })).total, 0)
  assert.deepEqual(calls, [])
  assert.equal(reads.mock.callCount(), 0)
  const native = await memoList({ sources: ['omp'] })
  assert.equal(native.total, 1)
  assert.equal(native.rows[0].readOnly, true)
  assert.deepEqual(calls, ['history'])
  assert.equal(reads.mock.callCount(), 1)
  const options = { sources: ['agy'], limit: 1 }
  const first = await memoList(options), second = await memoList({ ...options, offset: 1 })
  assert.equal(first.total, 2)
  assert.deepEqual(first.rows[0].files, [file])
  assert.equal(second.rows[0].item.type, 'note')
  assert.deepEqual(calls, ['history', 'agyList', 'agyList'])
  assert.equal(reads.mock.callCount(), 3)
})

test('memoList 旧数组中重复或缺失的 ID 不会合并，查询前后可定位同一条', async t => {
  const { memoList, add } = archiveFixture(t)
  add('memo.json', JSON.stringify([{ id: '2', title: '甲' }, { id: '2', title: '乙' }, '丙']))
  const { rows, notices } = await memoList()
  assert.deepEqual(notices, [])
  assert.equal(new Set(rows.map(row => row.key)).size, 3)
  const match = await memoList({ query: '乙' })
  assert.equal(match.rows[0].key, rows.find(row => row.item.title === '乙').key)
})

// Optional headless smoke test. Bundle in memory and route IPC into a temporary
// profile. No installed Forge daemon, desktop window or legacy plugin is used.
if (process.env.FORGE_MEMO_CHROME) test('React 面板交互、档案只读、旧文本与插件开关', async t => {
  const { chromium } = require('playwright-core')
  const { buildSync } = require('esbuild')
  const api = archiveFixture(t, [{ id: 'native', title: '本地项目' }])
  const agy = api
  const first = api.put('one.txt', 'A'), second = api.put('two.txt', 'B')
  const errors = [], calls = []
  const bundle = buildSync({
    stdin: { resolveDir: __dirname, contents: `
      import React from 'react'
      import { createRoot } from 'react-dom/client'
      import '../src/style.css'
      import Panel from '../src/Panel.jsx'
      const root = createRoot(document.getElementById('root'))
      window.renderPanel = props => root.render(React.createElement(Panel, {
        session: {id:'native',source:'omp',cwd:'project'}, tab:{kind:'memo'},
        toast: message => console.error(message), openTab: tab => window.preview = tab, ...props
      }))` },
    format: 'iife', platform: 'browser', bundle: true, write: false, outdir: 'memory', external: ['*?url']
  })
  const browser = await chromium.launch({ executablePath: process.env.FORGE_MEMO_CHROME, headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 342, height: 720 } })
  page.setDefaultTimeout(4500)
  page.on('pageerror', err => errors.push(err.message))
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()) })
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('http://fixture.invalid/')
  await page.exposeFunction('invoke', (method, args) => {
    calls.push(method)
    if (method === 'artifacts') return [{ path: first }, { path: 'unrequested.png' }]
    if (method === 'pick') return args.multiple ? [first, second] : []
    if (method === 'confirmAction') return true
    if (!['memoRead', 'memoSave', 'memoDelete', 'memoList'].includes(method)) throw Error(method)
    return api[method](args)
  })
  await page.evaluate(() => {
    const listeners = new Set()
    window.forge = { call: window.invoke, on(fn) { listeners.add(fn); return () => listeners.delete(fn) } }
    window.deliver = event => listeners.forEach(fn => fn(event))
    localStorage.setItem('forge:native:memo', '旧文本')
    localStorage.setItem('forge:native:pins', JSON.stringify(['pinned.txt']))
  })
  for (const output of bundle.outputFiles) {
    if (output.path.endsWith('.css')) await page.addStyleTag({ content: output.text })
    else await page.addScriptTag({ content: output.text })
  }
  const render = props => page.evaluate(value => window.renderPanel(value), props)
  const button = name => page.getByRole('button', { name, exact: true })
  const click = name => button(name).click()
  const field = name => page.getByLabel(name, { exact: true })
  const entry = page.locator('.fm-entry')
  const disabled = { plugins: { 'conversation-memo': { panel: false } } }
  await render({ scope: { config: disabled } })
  await page.getByText('面板未启用').waitFor()
  await render({ session: { id: 'native', config: { plugins: { 'builtin/memo': { panel: false } } } } })
  await page.getByText('面板未启用').waitFor()
  assert.deepEqual(calls, [])
  await render({ scope: { config: { plugins: { 'conversation-memo': { panel: false, path: 'external' } } } } })
  await page.getByText('pinned.txt').waitFor()
  await render({ tab: { kind: 'sidecar', pluginId: 'conversation-memo' } })
  await page.getByText('pinned.txt').waitFor()
  await click('刷新')
  assert.equal(await page.getByText(/本对话未钉选产物/).count(), 0)
  assert.equal(calls.includes('artifacts'), false)
  assert.equal(await field('会话备忘录').inputValue(), '旧文本')
  await field('会话备忘录').fill('旧文本更新')
  await click('新建')
  await click('待办')
  await field('标题').fill('确认清单')
  await field('标签').fill('项目，交付')
  await field('AI 创建').check()
  await click('保存')
  await click('标记完成')
  await entry.getByText('已完成').waitFor()
  await click('置顶')
  await button('取消置顶').waitFor()
  await click('编辑')
  await field('内容').fill('已核实')
  await click('保存')
  await entry.getByText('已核实').waitFor()
  await click('编辑')
  await field('内容').fill('保留本地草稿')
  const todo = (await api.memoRead({ id: 'native' })).memo.items[0]
  await api.memoSave({ id: 'native', item: { id: todo.id, content: '另一窗口更新' } })
  await page.evaluate(event => window.deliver(event), api.events.at(-1))
  await page.getByRole('alert').waitFor()
  assert.equal(await field('内容').inputValue(), '保留本地草稿')
  assert.equal(await button('保存').isDisabled(), true)
  await click('取消')
  await entry.getByText('另一窗口更新').waitFor()
  await click('新建')
  await click('文件')
  await click('添加文件')
  await click('保存')
  await entry.getByText('two.txt').waitFor()
  assert.equal(await entry.getByText('独立副本').count(), 2)
  assert.equal(calls.includes('artifacts'), false)
  assert.equal(await page.getByText(/本对话未钉选产物/).count(), 0)
  await click('one.txt')
  assert.ok((await page.evaluate(() => window.preview.path)).startsWith(api.dataDir))
  await field('搜索备忘录').fill('TWO.TXT')
  assert.equal(await entry.count(), 1)
  await field('搜索备忘录').fill('')
  await click('#交付')
  assert.equal(await entry.count(), 1)
  await page.getByTitle('清除标签筛选').click()
  assert.match(await entry.first().innerText(), /确认清单/)
  await entry.first().getByRole('button', { name: '删除' }).click()
  await entry.getByText('确认清单').waitFor({ state: 'detached' })
  await click('新建')
  await click('链接')
  await field('链接地址').fill('https://example.com/forge')
  await click('保存')
  await entry.getByText('https://example.com/forge').waitFor()
  await field('筛选备忘录').selectOption('link')
  assert.equal(await entry.count(), 1)
  await field('筛选备忘录').selectOption('')
  await click('新建')
  await field('标题').fill('笔记标题')
  await field('内容').fill('多行\n笔记')
  await click('保存')
  await entry.getByText('笔记标题').waitFor()
  assert.equal((await api.memoRead({ id: 'native' })).memo.items[0].content, '多行\n笔记')
  assert.equal(await page.evaluate(() => localStorage.getItem('forge:native:memo')), '旧文本更新')
  agy.add('memo_files/b.txt', 'file')
  agy.add('report.md', 'report')
  agy.add('memo.json', JSON.stringify({ version: 1, clonedFrom: 'prev', extra: 12, items: [
    { type: 'link', title: '历史链接', url: 'https://example.com/', source: 'agent', pinned: true, paths: ['memo_files/b.txt'] }
  ] }))
  const count = calls.length
  await render({ session: { id: `agy:${agy.id}`, source: 'agy', config: { plugins: {
    'conversation-memo': { panel: true, path: 'unused' }
  } } }, tab: { kind: 'sidecar', pluginId: 'conversation-memo' }, archive: agy.read() })
  await entry.getByText('历史链接').waitFor()
  await entry.getByText('AI').waitFor()
  await entry.getByText('b.txt').waitFor()
  await page.getByText('report.md', { exact: true }).waitFor()
  assert.equal(await page.locator('button[title="编辑"],button[title="删除"],.primary').count(), 0)
  assert.equal(calls.length, count)
  await page.getByRole('tab', { name: '全部对话' }).click()
  await entry.getByText('笔记标题').waitFor()
  await entry.getByText('历史链接').waitFor()
  assert.deepEqual(calls.slice(count), ['memoList'])
  assert.equal(await entry.filter({ hasText: '历史链接' }).getByTitle('编辑').count(), 0)
  await field('搜索备忘录').fill('本地项目 笔记')
  await entry.getByText('历史链接').waitFor({ state: 'detached' })
  await entry.getByText('笔记标题').waitFor()
  assert.equal(await entry.count(), 1)
  await render({ session: { id: 'native', config: disabled } })
  await page.getByText('面板未启用').waitFor()
  assert.deepEqual(errors, [])
})
