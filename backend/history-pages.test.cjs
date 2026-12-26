'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createHistoryPages } = require('./history-pages.cjs')

async function journal(t, compact = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-history-'))
  t.after(() => fs.rm(root, {recursive:true, force:true}))
  const file = path.join(root, 'project', 'session.jsonl')
  await fs.mkdir(path.dirname(file))
  const sid = 'session', time = 1700000000000
  const entries = [{type:'title', title:'历史'}, {type:'session', id:sid}]
  const messages = []
  for (let i = 0; i < 317; i++) {
    const timestamp = time + i, id = `m${i}`
    if (compact && i === 250) {
      const marker = {type:'compaction', id, timestamp:new Date(timestamp).toISOString(), summary:'已压缩'}
      entries.push(marker)
      messages.push({...marker, role:'compactionSummary', timestamp})
      continue
    }
    const message = {role:i % 10 ? 'assistant' : 'user', timestamp, content:`消息 ${i}`}
    if (i === 0) message.content = [{type:'text', text:'长问题'.repeat(100)}]
    if (i === 1) message.content = [{type:'toolCall', name:'task', id:'child'}, {type:'toolCall', name:'read', id:'read'}]
    if (i === 2) Object.assign(message, {role:'toolResult', toolName:'task', toolCallId:'child', details:{status:'done'}})
    if (i === 221) Object.assign(message, {role:'user', attribution:'agent'})
    if (i === 121) Object.assign(message, {role:'user', hidden:true})
    messages.push(message)
    const entry = {type:'message', id, message}
    if (i === 55) {
      // A discarded branch crosses the scanner's chunk boundary inside a UTF-8 string.
      entries.push({type:'message', id:'discarded', message:{role:'assistant', timestamp, content:'旧'.repeat(360000)}})
      entry.parentId = 'm54'
    }
    entries.push(entry)
  }
  entries.push({type:'model_change', id:'active'},
    {type:'message', id:'sibling', parentId:'m54', message:{role:'user', timestamp:time+317, content:'另一分支'}})
  await fs.writeFile(file, '\uFEFF' + entries.map(entry => JSON.stringify(entry)).join('\r\n'))
  const live = {role:'assistant', timestamp:time+318, content:'未落盘'}
  const snapshot = () => ({sid, state:{sessionFile:file}, messages:[...messages.slice(compact ? 250 : 0), live]})
  const latest = async since => {
    assert.equal(since, 'sibling')
    return {leafId:'active', entries:[]}
  }
  return {pages:createHistoryPages(root), snapshot, latest, messages, live, file}
}

test('延迟记账保留原活动叶，离线分页与分支使用同一条路径',async t=>{
  const {pages,file}=await journal(t)
  const read=async()=>(await pages.offline('window',{file,sid:'session'})).messages
  const append=entry=>fs.appendFile(file,'\n'+JSON.stringify(entry))
  await append({type:'model_usage',id:'usage',parentId:'sibling',activeLeafId:'active'})
  assert.equal((await read()).at(-1).content,'消息 316')
  await append({type:'model_usage',id:'empty',parentId:'usage',activeLeafId:null})
  assert.deepEqual(await read(),[])
})

test('离线模型保留当前分支原选择，忽略自动回退和其他角色，兼容旧日志',async t=>{
  const {pages,file}=await journal(t)
  const entries=[
    {type:'session',version:3,id:'session'},
    {type:'model_change',id:'one',model:'vendor/group/old'},
    {type:'model_change',id:'other',model:'vendor/sibling',resolvedModelIsFallback:false},
    {type:'model_change',id:'temp',parentId:'one',model:'vendor/retry',resolvedModelIsFallback:true},
    {type:'message',id:'answer',message:{role:'assistant',provider:'vendor',model:'retry',content:'ok'}},
    {type:'model_change',id:'child',role:'task',model:'vendor/child'}
  ]
  await fs.writeFile(file,entries.map(e=>JSON.stringify(e)).join('\n'))
  const read=async()=>(await pages.offline('window',{file,sid:'session'})).state.model
  assert.deepEqual(await read(),{provider:'vendor',id:'group/old'})
  await fs.appendFile(file,'\n'+JSON.stringify({type:'model_change',id:'manual',model:'vendor/new',resolvedModelIsFallback:false}))
  assert.deepEqual(await read(),{provider:'vendor',id:'new'})
})

test('模型不可用时按落盘分支分页，校验会话编号，拒绝断链和损坏的日志',async t=>{
  const {pages,file,messages}=await journal(t,true)
  const read=()=>pages.offline('window',{file,sid:'session'})
  await assert.rejects(pages.offline('window',{file,sid:'other'}),/标识不匹配/)
  const sibling=await read()
  assert.equal(sibling.messages.at(-1).content,'另一分支')
  assert.equal(sibling.messages.length,56)
  await fs.appendFile(file,'\n'+JSON.stringify({type:'custom',id:'last',parentId:'active'}))
  const snapshot=await read()
  const {token,before}=snapshot.historyPage
  assert.equal(before,220)
  assert.deepEqual(snapshot.messages.slice(before),messages.slice(before))
  assert.ok(snapshot.messages[0].deferred)
  const earlier=await pages.page('window',{token,before})
  assert.deepEqual(earlier.messages,messages.slice(earlier.from,before))
  pages.release('window',token)
  await assert.rejects(pages.page('window',{token,before}),/失效/)
  await fs.appendFile(file,'\n'+JSON.stringify({type:'custom',id:'broken',parentId:'missing'}))
  await assert.rejects(read(),/当前分支/)
  await fs.appendFile(file,'\n{')
  await assert.rejects(read(),/JSON/)
  const legacy=[{type:'session',id:'session',version:1},{type:'message',message:{role:'user',content:'早期消息'}}]
  await fs.writeFile(file,legacy.map(item=>JSON.stringify(item)).join('\n'))
  assert.equal((await read()).messages[0].content,'早期消息')
})

test('重载活动对话时只还原当前页图片，早期附件翻页后再读取，保留离线和纯文本模式',async t=>{
  const {pages,file,snapshot,latest}=await journal(t,true)
  const root=path.dirname(path.dirname(file))
  t.mock.property(process,'env',{...process.env,FORGE_CONFIG_ROOT:'',FORGE_SQL_PRIMARY:'0',PI_CODING_AGENT_DIR:root,OMP_PROFILE:'',PI_PROFILE:''})
  const bytes=Buffer.from('attachment'), hash=require('node:crypto').createHash('sha256').update(bytes).digest('hex')
  const image={type:'image',mimeType:'image/webp',data:'blob:sha256:'+hash}
  const entries=(await fs.readFile(file,'utf8')).replace(/^\uFEFF/,'').split('\n').map(line=>JSON.parse(line))
  for(const row of entries)if(['m150','m310'].includes(row.id)) row.message.content=[image]
  await fs.writeFile(file,entries.map(row=>JSON.stringify(row)).join('\n'))
  await fs.mkdir(path.join(root,'blobs'))
  await fs.writeFile(path.join(root,'blobs',hash),bytes)
  const state=snapshot(), encoded=bytes.toString('base64')
  state.messages.push({role:'toolResult',toolCallId:'preview',content:[{...image,data:'data:image/webp;base64,'+image.data}],timestamp:1700000000319})
  state.messages.push({role:'fileMention',files:[{image:{data:image.data}}],timestamp:1700000000320})
  assert(await pages.prepare('w',state,latest))
  assert.equal(state.messages[310].content[0].data,encoded)
  assert.equal(state.messages.at(-1).files[0].image.data,encoded)
  assert.equal(state.messages.at(-2).content[0].data,encoded)
  assert(state.messages[150].deferred)
  const older=await pages.page('w',state.historyPage)
  assert.equal(older.messages[150-older.from].content[0].data,encoded)
  await fs.appendFile(file,'\n'+JSON.stringify({type:'custom',id:'last',parentId:'active'}))
  for (const textOnly of [true,false]) {
    const offline=await pages.offline('r',{file,sid:'session'},textOnly)
    assert.equal(offline.messages[310].content[0].data,textOnly?image.data:encoded)
  }
})

test('压缩会话按选中分支回溯，跨页保留完整轮次、工具摘要及未落盘尾部', async t => {
  const {pages, snapshot, latest, messages, live} = await journal(t, true)
  const state = snapshot()
  assert.equal(await pages.prepare('window', state, latest), true)
  const {token, before} = state.historyPage
  assert.equal(before, 220)
  assert.deepEqual(state.messages.slice(before), [...messages.slice(before), live])
  assert.ok(state.messages.slice(0, before).every(m => m.hidden && m.deferred))
  assert.equal(state.messages[0].turn, true)
  assert.ok(messages[0].content[0].text.startsWith(state.messages[0].content))
  assert.ok(state.messages[0].content.length > 0 && state.messages[0].content.length < messages[0].content[0].text.length)
  assert.deepEqual(state.messages[1].calls, [messages[1].content[0]])
  assert.deepEqual(state.messages[2].details, messages[2].details)
  let end = before
  for (const start of [120, 20, 0]) {
    const page = await pages.page('window', {token, before:end})
    assert.equal(page.from, start)
    assert.deepEqual(page.messages, messages.slice(start, end))
    end = page.from
  }
})

test('索引期间新增条目、分支上下文或压缩标记不符时保持原快照', async t => {
  const {pages, snapshot, latest, messages} = await journal(t, true)
  const changed = snapshot()
  changed.messages[0] = {...changed.messages[0], timestamp:messages[250].timestamp + 1}
  const divergent = snapshot()
  divergent.messages = [...messages]
  divergent.messages[250] = {role:'assistant', timestamp:0}
  for (const [state, getEntries] of [
    [snapshot(), async () => ({leafId:'active', entries:[{id:'new'}]})],
    [changed, latest], [divergent, latest]
  ]) {
    const original = structuredClone(state)
    assert.equal(await pages.prepare('window', state, getEntries), false)
    assert.deepEqual(state, original)
  }
})

test('未压缩会话按窗口隔离令牌，支持单独释放与窗口回收，拒绝越界和已截断的日志', async t => {
  const {pages, snapshot, latest, messages, live, file} = await journal(t)
  async function open(owner) {
    const state = snapshot()
    assert.equal(await pages.prepare(owner, state, latest), true)
    assert.deepEqual(state.messages.slice(state.historyPage.before), [...messages.slice(state.historyPage.before), live])
    return state.historyPage
  }
  const [a, other, b] = await Promise.all([open('a'), open('a'), open('b')])
  const invalid = request => assert.rejects(pages.page('a', request), /失效/)
  await invalid(b)
  await invalid({...a, token:'unknown'})
  for (const before of [0, -1, 1.5, messages.length + 1]) await invalid({...a, before})
  pages.release('a', b.token)
  pages.release('a', a.token)
  await invalid(a)
  assert.deepEqual((await pages.page('a', other)).messages, messages.slice(120, 220))
  pages.release('a')
  await invalid(other)
  assert.deepEqual((await pages.page('b', b)).messages, messages.slice(120, 220))
  await fs.truncate(file, 0)
  await assert.rejects(pages.page('b', b), /历史文件已变化/)
})

test('正文搜索只查窗口所属分支，索引外的新增文字按需补读，不把摘要、隐藏消息及工具结果当正文', async t=>{
  const {file,latest,snapshot}=await journal(t,true)
  const calls=[]
  const pages=createHistoryPages(path.dirname(path.dirname(file)),{searchBody:async query=>{
    calls.push(query)
    return {ready:true,indexedBytes:1024,hits:[{eid:'m0',count:100},{eid:'discarded',count:9}]}
  }})
  const state=snapshot()
  assert(await pages.prepare('w',state,latest))
  const {token,before}=state.historyPage
  assert.equal(state.bodyIds.m0,0)
  assert.equal(state.bodyIds.m121,undefined)
  const find=(owner,text,since=0)=>pages.find(owner,{token,before,text,since})
  await assert.rejects(find('other','长问题'),/失效/)
  assert.deepEqual(await find('w','长问题'),[{index:0,count:100}])
  assert.equal(calls[0].id,'session')
  const plain=createHistoryPages(path.dirname(path.dirname(file)))
  const copy=snapshot()
  await plain.prepare('w',copy,latest)
  const lookup=(text,since=0)=>plain.find('w',{...copy.historyPage,before:300,text,since})
  assert.deepEqual(await lookup('消息 219'),[{index:219,count:1}])
  for(const text of ['消息 121','消息 221','消息 2未显示','已压缩','另一分支','旧旧'])assert.deepEqual(await lookup(text),[])
  assert.deepEqual(await lookup('消息 219',1700000000220),[])
  assert.deepEqual(await lookup('长问题'),[{index:0,count:100}])
  pages.release('w',token)
  await assert.rejects(find('w','长问题'),/失效/)
})

test('远处命中只载入目标页，填补缺口、连续向上补页、释放与裁剪不影响最新消息',async()=>{
  const {attachHistory}=await import('../src/historyPages.mjs')
  const placeholders=Array.from({length:500},()=>({deferred:true}))
  const store={messages:[...placeholders,'最新消息'],structure:0},ends=[]
  const history=attachHistory({store,views:[]},{call:async(method,{before})=>{
    const from=Math.max(0,before-96)
    ends.push(before)
    return {from,messages:Array.from({length:before-from},(_,i)=>'正文'+(from+i))}
  }},{token:'x',before:500})
  await Promise.all([history.reveal(100),history.reveal(99)])
  assert.deepEqual(ends,[148])
  assert.equal(store.messages[100],'正文100')
  assert.equal(store.messages[149],placeholders[149])
  assert.equal(history.before,500)
  assert.equal(history.earliest,52)
  await history.ensure()
  assert.equal(history.earliest,0)
  assert.deepEqual(history.gaps,[{from:148,to:500}])
  await history.reveal(148)
  assert.equal(store.messages[148],'正文148')
  await history.ensure(0)
  assert.deepEqual(history.gaps,[])
  assert.equal(store.messages[499],'正文499')
  history.trim()
  assert.deepEqual(store.messages,[...placeholders,'最新消息'])
  assert.equal(history.earliest,500)
})
async function renderer() {
  const {attachHistory} = await import('../src/historyPages.mjs')
  const placeholders = Array.from({length:4}, (_, i) => ({deferred:true, timestamp:i}))
  const store = {messages:[...placeholders, 'recent'], structure:0}
  const requests = [], released = [], paints = []
  const api = {call(method, params) {
    if (method === 'releaseHistory') {
      released.push(params.token)
      return Promise.resolve()
    }
    assert.equal(method, 'historyPage')
    return new Promise((resolve, reject) => requests.push({...params, resolve, reject}))
  }}
  const views = [{repaint() { paints.push(store.history.loading) }}]
  const history = attachHistory({store, views}, api, {token:'session', before:4})
  return {history, store, placeholders, requests, released, paints}
}

test('并发定位共用在途页，按需继续回溯且维持实时消息位置', async () => {
  const {history, store, requests, paints} = await renderer()
  const near = history.ensure(), far = history.ensure(0)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].token, 'session')
  assert.equal(requests[0].before, 4)
  assert.equal(history.loading, true)
  store.messages.push('live')
  requests[0].resolve({from:2, messages:['two', 'three']})
  await near
  assert.equal(history.before, 2)
  assert.equal(requests[1].before, 2)
  requests[1].resolve({from:0, messages:['zero', 'one']})
  await far
  await history.ensure()
  assert.equal(requests.length, 2)
  assert.deepEqual(store.messages, ['zero', 'one', 'two', 'three', 'recent', 'live'])
  assert.equal(store.structure, 2)
  assert.equal(history.before, 0)
  assert.equal(history.loading, false)
  assert.equal(paints.at(-1), false)
})

test('不完整页及令牌失效不覆盖占位内容，重试成功后清除错误', async () => {
  const {history, store, requests, placeholders} = await renderer()
  const first = history.ensure()
  requests[0].resolve({from:2, messages:['two']})
  await assert.rejects(first, /不完整/)
  assert.match(history.error, /不完整/)
  const retry = history.ensure()
  requests[1].reject(Error('会话历史索引已失效'))
  await assert.rejects(retry, /失效/)
  assert.match(history.error, /失效/)
  assert.equal(history.loading, false)
  assert.equal(history.before, 4)
  assert.equal(store.structure, 0)
  assert.deepEqual(store.messages, [...placeholders, 'recent'])
  const recovered = history.ensure()
  requests[2].resolve({from:3, messages:['three']})
  await recovered
  assert.equal(history.error, '')
  assert.equal(store.messages[3], 'three')
})

test('后台回收还原占位并忽略迟到页，关闭后只释放一次且不再更新视图', async () => {
  const {history, store, requests, placeholders, released, paints} = await renderer()
  const first = history.ensure()
  requests[0].resolve({from:2, messages:['two', 'three']})
  await first
  const stale = history.ensure(0)
  store.messages.push('live')
  history.trim()
  requests[1].resolve({from:0, messages:['zero', 'one']})
  await stale
  assert.equal(history.before, 4)
  assert.deepEqual(store.messages, [...placeholders, 'recent', 'live'])
  const pending = history.ensure()
  assert.equal(requests[2].before, 4)
  history.release()
  history.release()
  const count = paints.length
  requests[2].resolve({from:2, messages:['two', 'three']})
  await pending
  await history.ensure(0)
  assert.deepEqual(released, ['session'])
  assert.equal(requests.length, 3)
  assert.equal(paints.length, count)
  assert.deepEqual(store.messages, [...placeholders, 'recent', 'live'])
})

test('切出再切入时旧请求失败不影响新页',async()=>{
  const {history,store,requests}=await renderer()
  const old=history.ensure()
  history.trim()
  const current=history.ensure()
  requests[0].reject(Error('旧请求已失效'))
  await old
  assert.equal(history.loading,true)
  requests[1].resolve({from:3,messages:['three']})
  await current
  assert.equal(history.error,'');assert.equal(store.messages[3],'three')
})
