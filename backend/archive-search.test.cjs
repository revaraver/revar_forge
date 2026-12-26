'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter, once } = require('node:events')
const { archiveSource } = require('./archive-search.cjs')

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-archive-search-')))
  const legacyAgent = path.join(root,'agent'), dir = path.join(root,'index')
  const sessions = path.join(legacyAgent,'sessions'), bucket = path.join(sessions,'project')
  const source = 'omp-legacy', events = new EventEmitter()
  let index
  t.after(async () => {
    try { await index?.close() }
    finally { fs.rmSync(root,{recursive:true,force:true,maxRetries:5}) }
  })
  fs.mkdirSync(bucket,{recursive:true})
  function save(id,content) {
    const file = path.join(bucket,id+'.jsonl')
    const header = {type:'session',version:3,id,cwd:root,title:'会话 '+id}
    const entry = {type:'message',id:'m1',parentId:null,message:{role:'user',content}}
    fs.writeFileSync(file,JSON.stringify(header)+'\n'+JSON.stringify(entry)+'\n')
    return file
  }
  function broadcast(event) {
    if (event.type === 'searchIndex' && event.source === source) {
      events.emit(event.phase === 'running' ? 'progress' : 'finished',event.phase)
    }
  }
  function open() {
    index = archiveSource({source,dir,legacyAgent,broadcast})
    return index
  }
  async function finished(expected = 'ready') {
    const [phase] = await once(events,'finished',{signal:t.signal})
    const state = index.status()
    assert.equal(phase,expected,state.error || undefined)
    assert.equal(state.phase,expected)
    return state
  }
  async function hits(text,...ids) {
    const result = await index.search(text,true)
    assert.equal(result.incomplete,false,text)
    assert.deepEqual(result.groups.map(group=>group.id).sort(),ids.map(id=>'legacy:'+id).sort(),text)
  }
  return {save,open,finished,hits,events,sessions,dir}
}

test('旧 OMP 未建索引时只列标题，构建中取消后可补齐全部正文', {timeout:10000}, async t => {
  const {save,open,finished,hits,events,dir} = fixture(t)
  const ids = Array.from({length:24},(_,i)=>`item${i}`)
  for (const id of ids) save(id,'待补齐的正文 '+id)
  const index = open()
  assert.equal(index.status().enabled,false)
  const initial = await index.search('待补齐',true)
  assert.equal(initial.incomplete,true)
  assert.deepEqual(initial.groups,[])
  assert.ok(initial.rows.some(row=>row.id === 'legacy:item0' && row.title === '会话 item0'))
  assert.equal(fs.existsSync(dir),false)

  function cancelAfterFirstRecord() {
    if (!index.status().done) return
    events.off('progress',cancelAfterFirstRecord)
    index.operate('cancel')
  }
  events.on('progress',cancelAfterFirstRecord)
  index.operate('build')
  assert.equal(index.status().phase,'running')
  const partial = await finished('cancelled')
  assert.ok(partial.done > 0 && partial.done < ids.length)
  const interrupted = await index.search('待补齐',true)
  assert.equal(interrupted.incomplete,true)
  assert.equal(interrupted.groups.length,partial.done)

  index.operate('build')
  const ready = await finished()
  assert.equal(ready.enabled,true)
  assert.equal(ready.done,ids.length)
  assert.equal(ready.messages,ids.length)
  await hits('待补齐',...ids)
})

test('旧 OMP 自动跟踪覆盖和删除，重建后重开追补离线变更，源目录缺失时拒绝旧命中', {timeout:15000}, async t => {
  const {save,open,finished,hits,sessions} = fixture(t)
  const file = save('one','原始正文')
  save('two','保留正文')
  let index = open()
  index.operate('build')
  await finished()
  await hits('原始正文','one')

  save('one','覆盖后的新内容')
  await finished()
  await hits('覆盖后的新内容','one')
  await hits('原始正文')
  fs.unlinkSync(file)
  await finished()
  await hits('覆盖后的新内容')
  await hits('保留正文','two')

  index.operate('rebuild')
  const rebuilt = await finished()
  assert.equal(rebuilt.messages,1)
  await hits('保留正文','two')
  await index.close()

  save('two','离线期间的替换内容')
  index = open()
  await finished()
  await hits('离线期间','two')
  await hits('保留正文')
  await index.close()

  fs.rmSync(sessions,{recursive:true})
  index = open()
  await finished('error')
  await assert.rejects(index.search('离线期间',true),/ENOENT/)
})
