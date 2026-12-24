'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const promptTimes = require('./prompt-times.cjs')

function journal(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'forge-prompt-times-'))
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}))
  return (id, entries, suffix = '\n') => {
    const file = join(dir, id + '.jsonl')
    const lines = [{type:'session', id, version:3}, ...entries].map(row => JSON.stringify(row))
    fs.writeFileSync(file, lines.join('\r\n') + suffix)
    const {size, mtimeMs} = fs.statSync(file)
    return {id, file, size, updated:mtimeMs}
  }
}

const user = (id, parentId, timestamp, fields) => ({
  type:'message', id, parentId, timestamp:'2026-01-01T00:00:00Z',
  message:{role:'user', content:'提问', timestamp, ...fields}
})

test('从坏尾行之前的叶节点穿过压缩和超长消息，跳过其他分支', async t => {
  const write = journal(t)
  const big = '跨块'.repeat(50000)
  const row = write('fork', [
    user('root', null, 100), user('q', 'root', 200, {content:big}),
    {type:'message', id:'a', parentId:'q', message:{role:'assistant', content:big, timestamp:300}},
    user('other', 'a', 400),
    {type:'compaction', id:'c', parentId:'a', summary:big, firstKeptEntryId:'a'},
    {type:'title_change', id:'leaf', parentId:'c', title:'改名'}
  ], '\n{"type":"message","message":{"role":"user","timestamp":500')
  assert.deepEqual(await promptTimes([row], ['fork']), {fork:200})
})

test('只采用可见的用户消息，保留图片提问并忽略代理和隐藏内容', async t => {
  const row = journal(t)('image', [
    user('one', null, 100), user('image', 'one', 200, {content:[{type:'image', data:'blob'}]}),
    user('hidden', 'image', 300, {hidden:true}), user('agent', 'hidden', 400, {attribution:'agent'}),
    user('off', 'agent', 500, {display:false}), {...user('silent', 'off', 600), hidden:true},
    user('blocks', 'silent', 700, {content:[{type:'text', hidden:true, text:'隐藏'}]})
  ], '')
  assert.deepEqual(await promptTimes([row], ['image']), {image:200})
})

test('线性旧记录回退到消息行时间，未申请、缺失和无提问的会话均省略', async t => {
  const write = journal(t)
  const linear = write('old', [user(undefined, undefined, undefined), {type:'message', message:{role:'assistant', timestamp:900}}])
  const empty = write('empty', [user('other', null, 100), {type:'compaction', id:'c', parentId:null}])
  const missing = write('missing', [user('one', null, 300)])
  fs.unlinkSync(missing.file)
  const rows = [linear, empty, missing, write('extra', [user('q', null, 400)])]
  assert.deepEqual(await promptTimes(rows, ['empty', 'missing', 'old', 'old', 'unknown']),
    {old:Date.parse('2026-01-01T00:00:00Z')})
  assert.deepEqual(await promptTimes(rows, []), {})
})

test('并发查询独立返回，追加与等长重写分别使缓存失效', async t => {
  const write = journal(t)
  const first = write('one', [user('a', null, 100)])
  const second = write('two', [user('b', null, 200)])
  const rows = [first, second]
  assert.deepEqual(await Promise.all([promptTimes(rows, ['one']), promptTimes(rows, ['two', 'one'])]),
    [{one:100}, {one:100, two:200}])
  const grown = write('one', [user('a', null, 100), user('c', 'a', 300)])
  const rewritten = write('two', [user('b', null, 400)])
  grown.updated = first.updated
  rewritten.updated = second.updated + 1
  assert.deepEqual(await promptTimes([grown, rewritten], ['one', 'two']), {one:300, two:400})
})
