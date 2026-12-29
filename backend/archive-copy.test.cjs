'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {randomUUID} = require('node:crypto')
const {DatabaseSync} = require('node:sqlite')
const copy = require('./archive-copy.cjs')

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archive-copy-'))
  t.after(() => fs.rmSync(root, {recursive:true, force:true, maxRetries:5}))
  for (const [key,value] of Object.entries({FORGE_DATA:root, FORGE_CONFIG_ROOT:root, FORGE_SQL_PRIMARY:'1', FORGE_AGY_ARCHIVE:root})) {
    const old = process.env[key]
    process.env[key] = value
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
  }
  const calls = [], rows = [], messages = [{role:'user', content:'原文'}]
  const ctx = {
    defaultWork:root,
    agy:{agyList:() => rows, agyRead:() => { calls.push('agyRead'); return {messages} }},
    legacyHistory:{list:() => rows, messages:() => { calls.push('messages'); return messages }},
    hermesHistory:{get:({id}) => rows.find(row=>row.id===id), read:() => { calls.push('hermesRead'); return {messages} }},
    call(method) {
      if (method === 'history') return rows
      calls.push(method)
      if (method === 'transcript') return messages
      if (method === 'projectTree') return {nodes:[{id:'target'}]}
      if (method === 'refreshConversationStorage') return {mode:'sqlite',primary:true}
      if (!['prepareConversation','projectEdit'].includes(method)) throw Error(method)
    }
  }
  return {root, ctx, rows, calls}
}

test('续聊按原始 ID、来源、完整标题校验，拒绝时不读正文、不分配项目、不创建会话', async t => {
  const {root, ctx, rows, calls} = fixture(t)
  const uuid = randomUUID(), title = '长'.repeat(120) + '原始结尾'
  for (const [id,source] of [['agy:'+uuid,'agy'], ['legacy:'+uuid,'omp-legacy'], ['hermes:20260101_120000_abcdef','hermes'], [uuid,'omp']]) {
    const params = {id, projectId:'target', expectedTitle:title, expectedSource:source}
    rows[0] = {id, source, title}
    if (source === 'omp-legacy') {
      rows[0].originalId = randomUUID()
      await assert.rejects(copy(ctx, params), /ID 不符/)
      rows[0].originalId = uuid
    }
    await assert.rejects(copy(ctx, {...params, expectedTitle:title.slice(0,120)}), /标题/)
    await assert.rejects(copy(ctx, {id, projectId:'target', expectedTitle:''}), /标题/)
    await assert.rejects(copy(ctx, {id, projectId:'target', expectedSource:source === 'omp' ? 'agy' : 'omp', selection:'选区'}), /来源/)
    rows[0].source = source === 'agy' ? 'omp' : 'agy'
    await assert.rejects(copy(ctx, {...params, expectedSource:rows[0].source}), /来源/)
    rows[0] = {id:id+'x', source, title}
    await assert.rejects(copy(ctx, params), /未找到原对话/)
    rows.length = 0
    await assert.rejects(copy(ctx, {...params, selection:'选区'}), /未找到原对话/)
  }
  assert.deepEqual(calls, [])
  assert.deepEqual(fs.readdirSync(root), [])
})

test('读取正文后源记录消失、改名或来源变化，写入前终止', async t => {
  const {root, ctx, rows, calls} = fixture(t)
  const id = 'agy:'+randomUUID()
  const params = {id,projectId:'target',expectedTitle:'档案',expectedSource:'agy'}
  for (const [change,error] of [
    [() => rows.pop(), /未找到原对话/],
    [() => { rows[0].title = '已改名' }, /标题/],
    [() => { rows[0].source = 'omp' }, /来源/],
  ]) {
    rows[0] = {id,source:'agy',title:'档案'}
    ctx.agy.agyRead = () => { change(); return {messages:[{role:'user',content:'原文'}]} }
    await assert.rejects(copy(ctx, params), error)
  }
  assert.deepEqual(calls.filter(method => method !== 'projectTree'), [])
  assert.deepEqual(fs.readdirSync(root), [])
})

test('原始标题独立于自定义显示名，来源沿用原字段，两个预期参数均可单独省略', async t => {
  const {ctx, rows} = fixture(t)
  const uuid = randomUUID()
  for (const [id,source,expected,title] of [
    ['legacy:'+uuid, 'omp-legacy', {expectedTitle:'原题',expectedSource:'omp-legacy'}, '原题 · OMP'],
    [uuid, 'omp', {expectedTitle:'原题'}, 'Forge · 原题'],
    ['agy:'+uuid, 'agy', {expectedSource:'agy',selection:'选区'}, '原题 · Antigravity'],
    ['agy:'+uuid, 'agy', {}, '原题 · Antigravity'],
    ['hermes:20260101_120000_abcdef', 'hermes', {expectedSource:'hermes'}, '原题 · Hermes'],
  ]) {
    rows[0] = {id,source,title:'原题'}
    const result = await copy(ctx, {id,projectId:'target',title:'自定义显示名',...expected})
    const header = JSON.parse(fs.readFileSync(result.file,'utf8').split('\n')[0])
    assert.equal(header.title,title)
    assert.equal(header.forgeOrigin.id,id)
    assert.equal(header.forgeOrigin.source,source)
    assert.equal(result.projectId,'target')
  }
})

test('续聊副本返回的消息时间与重新枚举一致，合成上下文不视为新回复', async t => {
  const {ctx,rows} = fixture(t)
  const id='legacy:'+randomUUID()
  rows.push({id,source:'omp-legacy',title:'旧记录'})
  ctx.legacyHistory.messages = () => [{role:'user',timestamp:100,content:'问题'}, {role:'assistant',timestamp:200,content:'旧答案'}]
  const result = await copy(ctx,{id,projectId:'target'})
  const {row} = await require('./history.cjs').sample(result.file,fs.statSync(result.file))
  assert.deepEqual([result.lastPrompt,result.messageAt],[100,100])
  assert.deepEqual([row.created,row.lastPrompt,row.messageAt],[result.created,result.lastPrompt,result.messageAt])
})
test('Hermes 选区续聊只复制选择的文字，不将原会话路径或权限带入项目', async t => {
  const {ctx, rows, calls, root} = fixture(t)
  const id='hermes:20260101_120000_abcdef'
  rows.push({id,source:'hermes',title:'档案',cwd:'D:/old'})
  const result = await copy(ctx,{id,projectId:'target',expectedSource:'hermes',expectedTitle:'档案',selection:'选中的段落',includeMemo:true})
  const [header,...records] = fs.readFileSync(result.file,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  assert.deepEqual(header.forgeOrigin,{id,source:'hermes',selection:true,includeMemo:false})
  assert.equal(header.cwd,root)
  assert.deepEqual(records.map(record=>record.message.content),['原对话选区，仅作历史背景\n\n选中的段落'])
  assert(!calls.includes('hermesRead'))
})

test('agyRead 按 ID 隔离同名对话的步骤、索引补文和备忘录，续聊只写入所选内容', async t => {
  const {root, ctx} = fixture(t)
  const file = require.resolve('./agy.cjs'), cached = require.cache[file]
  delete require.cache[file]
  try { ctx.agy = require(file) } finally {
    delete require.cache[file]
    if (cached) require.cache[file] = cached
  }
  const ids = [randomUUID(), randomUUID()]
  const db = new DatabaseSync(path.join(root,'conversation_summaries.db'))
  fs.mkdirSync(path.join(root,'conversations'))
  try {
    db.exec(`CREATE TABLE conversation_summaries(conversation_id, title);
      CREATE TABLE conversations_fts(conversation_id, chunk_index, user_step_byte_offsets, agent_step_byte_offsets, user_body, agent_body)`)
    for (const [i,id] of ids.entries()) {
      db.prepare('INSERT INTO conversation_summaries VALUES (?,?)').run(id,'同名')
      db.prepare('INSERT INTO conversations_fts VALUES (?,?,?,?,?,?)').run(id,0,'[[0,0]]','[[1,0]]','索引旧文','回复'+i)
      const steps = new DatabaseSync(path.join(root,'conversations',id+'.db'))
      try {
        steps.exec('CREATE TABLE steps(idx, step_type, step_payload)')
        // Protobuf field 19 (user input), field 2 (text), one ASCII byte.
        steps.prepare('INSERT INTO steps VALUES (0,14,?)').run(Buffer.from([0x9a,1,3,0x12,1,65+i]))
      } finally { steps.close() }
      const dir = path.join(root,'brain',id)
      fs.mkdirSync(dir,{recursive:true})
      fs.writeFileSync(path.join(dir,'memo.json'),JSON.stringify({conversationId:ids[0],items:['备忘'+i]}))
    }
  } finally { db.close() }
  for (const i of [1,0,1]) {
    const {messages,memo} = ctx.agy.agyRead({id:'agy:'+ids[i]})
    assert.deepEqual(messages,[{role:'user',content:'AB'[i]},{role:'assistant',content:'回复'+i}])
    assert.equal(memo,'备忘'+i)
  }
  const result = await copy(ctx, {id:'agy:'+ids[1],projectId:'target',expectedTitle:'同名',expectedSource:'agy',includeMemo:true})
  const [header,...entries] = fs.readFileSync(result.file,'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(header.forgeOrigin.id,'agy:'+ids[1])
  assert.deepEqual(entries.map(e => e.message.content),['Antigravity 备忘录，仅作历史背景\n\n备忘1','B',[{type:'text',text:'回复1'}]])
})
