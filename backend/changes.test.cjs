'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const changes = require('./changes.cjs')

function fixture(t, fuseParent) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-change-'))
  const cwd = path.join(root, 'project'), dataDir = path.join(root, 'index')
  fs.mkdirSync(cwd); fs.mkdirSync(dataDir)
  const previous = process.env.FORGE_CHANGES_PIPE
  const ref = { id: 'synthetic', sid: 'synthetic', cwd }
  const api = changes({ dataDir, fuseParent, broadcast() {} })
  const pipe = process.env.FORGE_CHANGES_PIPE
  t.after(async () => {
    await api.close()
    if (previous) process.env.FORGE_CHANGES_PIPE = previous
    fs.rmSync(root, { recursive: true, force: true })
  })
  api.observe({ ...ref, type: 'worker', busy: false })
  const emit = frame => api.observe({ id: ref.id, type: 'rpc', frame })
  emit({ type: 'message_end', message: { role: 'user', content: '更新示例', timestamp: 123456789 } })
  async function request(packet) {
    const socket = net.connect(pipe)
    await once(socket, 'connect')
    socket.write(JSON.stringify({ ...ref, worker: ref.id, ...packet }) + '\n')
    socket.setEncoding('utf8')
    let reply = ''
    for await (const part of socket) reply += part
    return JSON.parse(reply)
  }
  return { api, ref, emit, request, dataDir }
}

test('安装目录允许修改和恢复插件，后台数据及指向它的链接仍受保护', async t => {
  const { api, ref, request, dataDir } = fixture(t)
  const plugin = path.join(dataDir, 'plugins', 'demo')
  const file = path.join(plugin, 'sidecars', 'monitor', 'index.html')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'before')
  const start = { phase: 'before', key: 'panel', tool: 'edit', args: { input: `@@:open ${file}\n@@:find\nbefore\n@@:rep\nafter` } }
  assert.deepEqual(await request(start), {})
  fs.writeFileSync(file, 'after')
  await request({ phase: 'after', key: start.key })
  const [row] = api.changes(ref).rows
  const selection = { ...ref, files: [{ id: row.id }] }
  await api.restoreChanges({ ...selection, token: api.previewChanges(selection).token })
  assert.equal(fs.readFileSync(file, 'utf8'), 'before')
  const write = file => request({ phase: 'before', key: 'config', tool: 'write', args: { path: file } })
  for (const name of ['plugins', 'plugins-old/x', 'scopes.json', 'broker.json', 'plugin-data/demo/x', 'plugin-runtime/demo/x']) {
    assert.match((await write(path.join(dataDir, name))).error, /后台数据/)
  }
  fs.symlinkSync(dataDir, path.join(plugin, 'linked'), 'junction')
  assert.match((await write(path.join(plugin, 'linked', 'scopes.json'))).error, /链接/)
  const config = path.join(plugin, 'mcp.json')
  assert.deepEqual(await write(config), {})
  const value = api.changes(ref).conversation
  api.saveChangeScope({ ...ref, scope: 'session', value: { ...value, protected: [plugin] } })
  assert.match((await request({ phase: 'recheck', key: 'config' })).error, /受保护/)
  api.saveChangeScope({ ...ref, scope: 'session', value: { ...value, allowed: [ref.cwd] } })
  assert.match((await write(config)).error, /允许修改/)
  api.saveChangeScope({ ...ref, scope: 'session', value: { ...value, readOnly: true } })
  assert.match((await write(config)).error, /只读/)
  for (const tool of ['forge_audio_read','forge_video_read','video_read']) {
    const args = tool === 'forge_audio_read' ? {action:'metadata',path:'track.ogg'} : {action:'metadata',video_id:'clip'}
    assert.deepEqual(await request({phase:'before',tool,key:tool,args}),{})
  }
  assert.match((await request({phase:'before',tool:'mcp__media__video_read',key:'plugin'})).error,/只读/)
})

test('独立分支保留只读与路径保护，失败回滚不影响源设置', t=>{
  const {api,ref}=fixture(t)
  const policy=api.saveChangeScope({...ref,scope:'session',value:{readOnly:true,protected:[ref.cwd],allowed:[]}})
  const next={id:'fork',sid:'fork',cwd:ref.cwd}
  const rollback=api.forkPolicy(ref.cwd,ref.sid,next.sid)
  assert.deepEqual(api.changes(next).conversation,policy)
  rollback()
  assert.equal(api.changes(next).conversation.readOnly,false)
  assert.deepEqual(api.changes(ref).conversation,policy)
})

test('Fuse 三级继承一级文件保护，同一文件并发写入互斥，取消后释放', async t => {
  const { api, ref, request } = fixture(t, sid => ['alpha','beta'].includes(sid) ? 'synthetic' : undefined)
  for (const worker of ['alpha','beta']) await request({phase:'ready', worker, sid:worker})
  const file = path.join(ref.cwd,'target.txt')
  const start = {phase:'before', tool:'write', args:{path:file}, key:'write', child:true, sid:'leaf', worker:'alpha'}
  const value = api.changes(ref).conversation
  api.saveChangeScope({...ref, scope:'session', value:{...value, protected:[file]}})
  assert.match((await request(start)).error, /受保护/)
  api.saveChangeScope({...ref, scope:'session', value})
  assert.deepEqual(await request(start), {})
  const other = {...start, worker:'beta', sid:'other-leaf'}
  assert.match((await request(other)).error, /同一文件/)
  assert.deepEqual(await request({...start, phase:'cancel'}), {})
  assert.deepEqual(await request(other), {})
})

test('partial inverse patches preserve later edits and stale previews cannot overwrite a save', async t => {
  const { api, ref, emit } = fixture(t)
  const file = path.join(ref.cwd, 'sample.txt')
  fs.writeFileSync(file, '\ufeffone\r\nkeep\r\ntwo\r\n')
  emit({ type: 'tool_execution_start', toolName: 'edit', args: { input: '@@:open sample.txt\n@@:find\none\n@@:rep\nONE' }, toolCallId: 'edit' })
  fs.writeFileSync(file, '\ufeffONE\r\nkeep\r\nTWO\r\n')
  emit({ type: 'tool_execution_end', toolCallId: 'edit' })
  const [row] = api.changes(ref).rows
  assert.equal(row.timestamp, 123456789)
  fs.appendFileSync(file, 'later\r\n')
  const selection = { ...ref, files: [{ id: row.id, hunks: [0] }] }
  const proposal = api.previewChanges(selection)
  assert.equal(proposal.files[0].merged, true)
  fs.appendFileSync(file, 'again\r\n')
  await assert.rejects(api.restoreChanges({ ...selection, token: proposal.token }), /重新预览/)
  await api.restoreChanges({ ...selection, token: api.previewChanges(selection).token })
  assert.equal(fs.readFileSync(file, 'utf8'), '\ufeffone\r\nkeep\r\nTWO\r\nlater\r\nagain\r\n')
  assert.throws(() => api.previewChanges(selection), /冲突/)
})

test('回退预览限定当前分支，冲突、文件变化、切换分支或取消时都不写入', async t => {
  const { api, ref, emit, dataDir } = fixture(t)
  const rewind = require('./rewind.cjs')
  const file = path.join(ref.cwd, 'sample.txt')
  fs.writeFileSync(file, 'before\nkeep\n')
  const entries = []
  for (const [i, text] of ['one', 'two'].entries()) {
    const message = { role: 'user', content: text, timestamp: i + 1 }
    entries.push({ type: 'message', id: text, parentId: i ? 'one' : null, message })
    emit({ type: 'message_end', message })
    emit({ type: 'tool_execution_start', toolName: 'write', args: { path: file }, toolCallId: text })
    fs.writeFileSync(file, text + '\nkeep\n')
    emit({ type: 'tool_execution_end', toolCallId: text })
  }
  let leafId = 'two', navigations = 0, busy = false, navigation = { cancelled: true }
  const call = async (method, params) => {
    if (method === 'workers') return [{ ...ref, busy }]
    if (method !== 'rpc') return api[method](params)
    const target = { role: 'user', timestamp: 1 }
    if (params.cmd.type === 'forge_rewind_plan') {
      assert.deepEqual(params.cmd, { type: 'forge_rewind_plan', sid: ref.sid, target })
      const turns = entries.slice(0, leafId === 'one' ? 1 : 2).map(e => String(e.message.timestamp))
      return { entryId: 'one', turns, leafId }
    }
    assert.deepEqual(params.cmd, { type: 'forge_rewind', sid: ref.sid, action: 'edit', target, files: { entryId: 'one', leafId: 'two' } })
    navigations++
    return navigation
  }
  const p = { ...ref, timestamp: 1, ids: [api.changes(ref).rows[0].id] }
  const { token, files } = await rewind({ dataDir, call }, p, false)
  assert.equal(files[0].count, 2)
  const commit = () => rewind({ dataDir, call }, { ...p, token }, true)
  busy = true
  await assert.rejects(commit(), /任务结束/)
  busy = false
  leafId = 'one'
  await assert.rejects(commit(), /当前分支/)
  leafId = 'two'
  fs.writeFileSync(file, 'two\nkeep\nexternal\n')
  await assert.rejects(commit(), /重新预览/)
  fs.writeFileSync(file, 'conflicting edit\nkeep\n')
  await assert.rejects(commit(), /冲突/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'conflicting edit\nkeep\n')
  assert.equal(navigations, 0)
  fs.writeFileSync(file, 'two\nkeep\n')
  assert.equal((await commit()).cancelled, true)
  assert.equal(navigations, 1)
  assert.equal(fs.readFileSync(file, 'utf8'), 'two\nkeep\n')
  navigation = { sessionId: 'elsewhere' }
  await assert.rejects(commit(), /会话已变化/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'two\nkeep\n')
  navigation = { sessionId: ref.sid, editorText: 'one' }
  assert.deepEqual(await commit(), { ...navigation, restored: 1 })
  assert.equal(fs.readFileSync(file, 'utf8'), 'before\nkeep\n')
})
test('project and child session policy guard both ends of moves, shell bypasses and protected restores', async t => {
  const { api, ref, request } = fixture(t)
  await request({ phase: 'ready' })
  const file = path.join(ref.cwd, 'created.md')
  const start = { phase: 'before', tool: 'write', args: { path: file }, key: 'call' }
  assert.deepEqual(await request(start), {})
  fs.writeFileSync(file, 'result')
  await request({ phase: 'after', key: 'call' })
  const [row] = api.changes(ref).rows
  const [artifact] = api.artifacts(ref)
  assert.equal(api.artifactPreview({ artifact: artifact.id }).text, 'result')
  const project = api.changes(ref).project
  api.saveChangeScope({ ...ref, scope: 'project', value: { ...project, protected: [file] } })
  const move = '*** Begin Patch\n*** Update File: old.md\n*** Move to: created.md\n*** End Patch'
  const blocked = await request({ ...start, sid: 'child', child: true, tool: 'apply_patch', args: { input: move } })
  assert.match(blocked.error, /受保护/)
  assert.match((await request({ ...start, tool: 'bash' })).error, /阻止/)
  assert.match((await request({ ...start, tool: 'fuse_deliver' })).error, /受保护/)
  const selection = { ...ref, files: [{ id: row.id }] }
  assert.throws(() => api.previewChanges(selection), /受保护/)
  api.saveChangeScope({ ...ref, scope: 'project', value: project })
  const plan = api.previewChanges(selection)
  assert.equal(plan.files[0].action, '移除新文件')
  fs.writeFileSync(file, 'user edit')
  await assert.rejects(api.restoreChanges({ ...selection, token: plan.token }), /无法安全恢复/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'user edit')
})
