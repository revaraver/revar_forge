'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {randomUUID} = require('node:crypto')
const {EventEmitter, once} = require('node:events')

const legacy = 'omp-legacy', sources = ['omp', legacy], text = '微信'
const forgeMessages = [
  {role:'user', text:'桌面端做过什么？'},
  {role:'assistant', text:'已接入微信通知。'},
  {role:'user', text:'保留桌面提醒。'}
]
const oldMessages = [
  {role:'user', text:'移动端做过什么？'},
  {role:'assistant', text:'修复了微信登录。\n扫码后返回首页。'},
  {role:'user', text:'后续检查扫码回调。'}
]

async function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-conversation-search-')))
  const dataDir = path.join(root,'data'), config = path.join(root,'home','.omp')
  const agent = path.join(config,'agent'), legacyAgent = path.join(root,'original','.omp','agent')
  const sessionDir = path.join(dataDir,'runtime','sessions'), legacyDir = path.join(agent,'sessions')
  // Worker threads inherit the native environment. Replacing process.env would isolate only this thread.
  const env = {FORGE_PRIVATE_ROOT:root, FORGE_CONFIG_ROOT:config, FORGE_DATA:dataDir, FORGE_SQL_PRIMARY:'1',
    PI_CODING_AGENT_DIR:agent, FORGE_LEGACY_OMP_AGENT:legacyAgent, FORGE_AGY_ARCHIVE:path.join(root,'agy'),
    HERMES_HOME:path.join(root,'hermes')}
  const previous = new Map(Object.keys(env).map(key=>[key,process.env[key]]))
  let storage, service
  t.after(async()=>{
    try {
      try { await service?.close() } finally { await storage?.close() }
    } finally {
      for (const [key,value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      fs.rmSync(root,{recursive:true,force:true,maxRetries:5})
    }
  })
  Object.assign(process.env,env)

  const id = randomUUID()
  function journal(dir,title,messages) {
    const file = path.join(dir,'project',id+'.jsonl')
    fs.mkdirSync(path.dirname(file),{recursive:true})
    const rows = [{type:'session',version:3,id,title,cwd:root,timestamp:'2020-01-01T00:00:00Z'}]
    for (const [i,{role,text}] of messages.entries()) {
      rows.push({type:'message',id:`m${i}`,parentId:i ? `m${i-1}` : null,
        message:{role,content:text,timestamp:1577836800000+i}})
    }
    const bytes = Buffer.from(rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
    fs.writeFileSync(file,bytes)
    const mtime = fs.statSync(file).mtimeMs
    return ()=>{
      assert.deepEqual(fs.readFileSync(file),bytes)
      assert.equal(fs.statSync(file).mtimeMs,mtime)
    }
  }
  // Only Forge's own journal is migrated to the primary DB. The other installation stays read-only.
  journal(legacyDir,'桌面通知',forgeMessages)
  const unchanged = journal(path.join(legacyAgent,'sessions'),'移动端登录',[
    ...oldMessages, ...Array.from({length:6},(_,i)=>({role:i%2 ? 'user' : 'assistant',text:`无关的后续消息 ${i}`}))
  ])
  storage = require('./conversation-sync.cjs')({dataDir,sessionDir,legacyDir})
  await storage.ready
  assert.equal(storage.status().mode,'sqlite',storage.status().error)
  const history = require('./history.cjs')({storage})
  const events = new EventEmitter()
  function broadcast({type,source,phase}) {
    if (type === 'searchIndex' && source === legacy && phase !== 'running') events.emit('finished',phase)
  }
  service = require('./conversation-search.cjs').createConversationSearch({dataDir,legacyAgent,storage,history,broadcast})
  await service.configure({sources})
  async function operate(action,expected) {
    const [[phase]] = await Promise.all([
      once(events,'finished',{signal:AbortSignal.timeout(10000)}),
      service.searchIndex({action,source:legacy})
    ])
    assert.equal(phase,expected)
  }
  return {service,storage,id,operate,unchanged}
}

test('同 UUID 的旧 OMP 原件无需归档即可与 Forge 分来源搜微信，forge_chat 按票据读取命中附近的原文',async t=>{
  const {service,storage,id,operate,unchanged} = await fixture(t)
  await operate('build','ready')
  const {groups,incomplete} = await service.archiveSearch({sources,text})
  assert.deepEqual(incomplete,[])
  assert.equal(groups.length,2)
  for (const [source,key,messages] of [['omp',id,forgeMessages],[legacy,`legacy:${id}`,oldMessages]]) {
    const hit = groups.find(group=>group.source === source)
    assert.equal(hit?.id,key)
    assert.equal(hit.role,'assistant')
    assert.equal(hit.count,1)
    assert.ok(hit.snippet.includes(messages[1].text.split('\n')[0]))
  }
  assert.deepEqual(storage.catalog().map(({row})=>row.id),[id])
  assert.deepEqual(await storage.matches('扫码后返回首页'),[])
  unchanged()

  const worker = {sid:randomUUID(),turn:1}, owners = new Map([[worker.sid,worker]])
  const chat = require('./chat.cjs').createChat({owners,workers:owners,conversationSearch:service,
    group:()=>false,isShuttingDown:()=>false})
  const request = params=>chat.request(worker,{...params,callId:randomUUID(),turn:worker.turn},worker.sid)
  const result = await request({action:'search',query:text})
  assert.deepEqual(result.incomplete,[])
  assert.equal(result.hasMore,false)
  assert.deepEqual(result.items.map(item=>item.id).sort(),[id,`legacy:${id}`])
  const hit = result.items.find(item=>item.source === legacy)
  const context = await request({action:'context',ticket:hit.ticket})
  assert.equal(context.id,`legacy:${id}`)
  assert.equal(context.source,legacy)
  assert.deepEqual(context.messages.slice(0,3),oldMessages)
  assert.ok(!context.messages.some(message=>message.text === '无关的后续消息 5'))

  // The agent keeps the user's misspelling as its only query. Only the server
  // can choose the corrected span and bind it to a context ticket.
  for (const [source,query,actual] of [[legacy,'修复了维信登录','修复了微信登录'],['omp','已接入微信通告','已接入微信通知']]) {
    const near=await request({action:'search',query,source})
    const matched=near.items[0]
    assert.equal(matched.matchedText,actual)
    assert.equal(matched.distance,1)
    assert.ok(matched.snippet.includes(actual))
    const nearby=await request({action:'context',ticket:matched.ticket,matchedText:'强行指定原文'})
    assert.equal(nearby.messages[1].text,source===legacy?oldMessages[1].text:forgeMessages[1].text)
  }
  const byTitle=await request({action:'search',query:'移劝端登录',source:legacy})
  assert.equal(byTitle.items[0].matchedText,'移动端登录')
  assert.equal((await request({action:'context',ticket:byTitle.items[0].ticket})).messages.at(-1).text,'无关的后续消息 5')

  const scoped = await request({action:'search',query:text,source:legacy})
  assert.deepEqual(scoped.items.map(item=>item.id),[`legacy:${id}`])
  await service.configure({sources:['omp']})
  const visible = await request({action:'search',query:text})
  assert.deepEqual(visible.items.map(item=>item.id),[id])
  await assert.rejects(request({action:'context',ticket:scoped.items[0].ticket}))
  const current = await request({action:'context',ticket:visible.items[0].ticket})
  assert.deepEqual(current.messages,forgeMessages)
  await service.configure({sources:['omp'],hidden:[id]})
  assert.deepEqual((await request({action:'search',query:text})).items,[])
  await assert.rejects(request({action:'context',ticket:visible.items[0].ticket}),/停用/)
  assert.equal((await service.archiveSearch({sources:['omp'],text})).groups[0].id,id)
})

test('清理外部正文索引后命中失效，旧日志原件和 Forge 主库仍保留',async t=>{
  const {service,id,operate,unchanged} = await fixture(t)
  const search = ()=>service.search({text,sources,offset:0,limit:8,exclude:()=>false})
  await operate('build','ready')
  const hit = (await search()).items.find(item=>item.source === legacy)
  assert.equal(hit?.id,`legacy:${id}`)
  assert.deepEqual((await service.context(hit,text)).messages.slice(0,3),oldMessages)
  const title=await service.search({text:'移动端登录',sources:[legacy],exclude:()=>false})
  assert.equal(title.items[0].snippet,undefined)
  const tail=await service.context(title.items[0],'移动端登录')
  assert.deepEqual(tail.messages.at(-1),{role:'user',text:'无关的后续消息 5'})
  await operate('clear','idle')
  unchanged()
  const status = await service.searchIndex({action:'status'})
  assert.equal(status.sources.find(item=>item.source === legacy)?.enabled,false)
  const result = await search()
  assert.deepEqual(result.items.map(item=>item.id),[id])
  assert.deepEqual(result.incomplete,[legacy])
  await assert.rejects(service.context(hit,text))
  assert.deepEqual((await service.context(result.items[0],text)).messages,forgeMessages)
})

test('未同步的活动日志能找到新内容，回退后旧命中不能再读取',async t=>{
  const {service,storage,id}=await fixture(t)
  await storage.checkout(id)
  const file=storage.catalog().find(record=>record.row.id===id).row.file
  const entry={type:'message',parentId:'m2',id:'m3',message:{role:'assistant',stopReason:'stop',content:'前文'.repeat(4500)+'增量目标'+'后文'.repeat(4500)}}
  fs.appendFileSync(file,JSON.stringify(entry)+'\n')
  const query='增量目标',params={text:query,sources:['omp'],exclude:()=>false}
  const hit=(await service.search(params)).items[0]
  assert.equal(hit.eid,'m3')
  const {messages}=await service.context(hit,query)
  assert.ok(messages.reduce((n,m)=>n+m.text.length,0)<=6000)
  assert.ok(messages.at(-1).text.includes(query))
  fs.appendFileSync(file,JSON.stringify({...entry,id:'m4',message:{role:'user',content:'改走另一条分支'}})+'\n')
  await assert.rejects(service.context(hit,query),/已变化/)
  assert.deepEqual((await service.search(params)).items,[])
})
