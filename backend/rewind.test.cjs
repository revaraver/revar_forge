'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')

const sid = 'origin', target = { role:'user', timestamp:10, text:'A\nB' }
const edit = { type:'forge_rewind', action:'edit', sid, target }
const entry = (id, timestamp, content, role='user') => ({ type:'message', id, message:{ role, timestamp, content } })
const overflow = 'RPC response exceeded the transport limit'

// As in broker-shutdown.test, isolate the transport without altering the module cache.
// The journal and worker-thread index are real, and each test owns its profile.
async function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rewind-'))
  const agent = path.join(base,'.omp','agent'), dataDir = path.join(base,'data')
  const file = path.join(agent,'sessions','project','origin.jsonl')
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.mkdirSync(dataDir)
  for (const [name,value] of Object.entries({HOME:base,USERPROFILE:base,PI_CODING_AGENT_DIR:agent,FORGE_DATA:dataDir,
    FORGE_CONFIG_ROOT:'',FORGE_SQL_PRIMARY:'',PI_CONFIG_DIR:'.omp',OMP_PROFILE:'default'})) {
    const old = process.env[name]
    process.env[name] = value
    t.after(()=>{if(old===undefined)delete process.env[name];else process.env[name]=old})
  }
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}))
  const records = [
    {type:'title',title:'会话'}, {type:'session',id:sid,cwd:base},
    entry('first',1,'first'), {type:'compaction',id:'summary',timestamp:new Date(2).toISOString()},
    entry('question',10,[{type:'text',text:'A'},{type:'image',data:'x'.repeat(1024*1024)},{type:'text',text:'B'}]),
    entry('reply',11,'answer','assistant'), entry('latest',12,'last'),
    {...entry('sibling',13,'other'),parentId:'first'}
  ]
  const save = () => fs.writeFileSync(file,'\uFEFF'+records.map(v=>JSON.stringify(v)).join('\r\n'))
  save()
  const child = Object.assign(new EventEmitter(),{pid:333,stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()})
  const frame = f => child.stdout.write(JSON.stringify(f)+'\n')
  child.stdin.on('finish',()=>child.emit('close',0))
  const state = {sessionId:sid,sessionFile:file,isSettled:true}, latest = {entries:[],leafId:'latest'}
  const methods = {
    get_state:()=>state, get_entries:()=>latest, get_messages_page:()=>({messages:[]}),
    navigate_tree:()=>({editorText:'A\nB',cancelled:false})
  }
  const requests = []
  child.stdin.on('data',async data=>{
    const cmd = JSON.parse(data)
    requests.push(cmd)
    const response = {type:'response',id:cmd.id,command:cmd.type}
    try { frame({...response,success:true,data:await methods[cmd.type]?.(cmd)}) }
    catch(error){ frame({...response,success:false,error:error.message,code:error.code}) }
  })
  const dependencies = {
    'node:child_process':{
      execFile(...args){args.at(-1)(null,{stdout:'{"held":[],"unknown":[]}'})},
      spawn(){queueMicrotask(()=>frame({type:'ready',supportedProtocolVersions:[2]}));return child}
    },
    './scopes.cjs':{resolve:()=>({}),args:()=>[]},
    './plugins.cjs':{workerOptions:()=>({args:[],env:{}})},
    './job-bridge.cjs':()=>({close(){}})
  }
  const filename = require.resolve('./omp.cjs'), instance = new Module(filename,module)
  instance.require = name=>Object.hasOwn(dependencies,name) ? dependencies[name] : require(name)
  instance.load(filename)
  const id = 'window', api = instance.exports({broadcast(){},dataDir,modes:new Map()})
  await api.connect({id,sid,cwd:base})
  t.after(()=>api.release({id}))
  requests.length = 0
  return {rpc:(cmd,expected)=>api.rpc({id,cmd,expected}),connect:()=>api.connect({id,sid,cwd:base}),state,frame,requests,records,methods,latest,save}
}

test('按真实叶节点回溯，跨压缩和图片匹配完整文字，拒绝非活跃分支与并发写入',async t=>{
  const {rpc,requests,latest,records,save} = await fixture(t)
  records.at(-1).message = records[4].message
  save()
  const pending = rpc(edit)
  await assert.rejects(rpc(edit),/正在切换/)
  await assert.rejects(rpc({type:'prompt',message:'late'}),/正在切换/)
  const result = await pending
  assert.equal(result.sessionId,sid)
  assert.equal(result.editorText,target.text)
  assert.deepEqual(requests.map(({id,...cmd})=>cmd),[
    {type:'get_state'}, {type:'get_entries',since:'sibling'}, {type:'navigate_tree',entryId:'question'}, {type:'get_state'}
  ])
  latest.leafId='summary'
  await assert.rejects(rpc(edit),/当前分支/)
  const old = await rpc({...edit,target:{role:'user',timestamp:1,text:'first'}})
  assert.equal(old.sessionId,sid)
  assert.equal(requests.findLast(r=>r.type==='navigate_tree').entryId,'first')
})

test('回到回复节点本身，跨过随后的压缩，忽略同文兄弟节点且不重发',async t=>{
  const {rpc,requests,records,latest,save}=await fixture(t)
  const cmd={...edit,action:'after',target:{role:'assistant',timestamp:11,text:'answer'}}
  records[5].message.stopReason='end_turn'
  records[5].message.content=[{type:'text',text:'answer'},{type:'text',text:'hidden',hidden:true}]
  records.at(-1).message=records[5].message
  records.splice(6,0,{type:'compaction',id:'later',timestamp:new Date(12).toISOString()})
  latest.leafId='later'
  save()
  const result=await rpc(cmd)
  assert.equal(result.sessionId,sid)
  assert.equal(result.editorText,undefined)
  assert.deepEqual(requests.map(({id,...cmd})=>cmd),[
    {type:'get_state'}, {type:'get_entries',since:'sibling'}, {type:'navigate_tree',entryId:'reply'}, {type:'get_state'}
  ])
})

test('回复回退禁止文件、重发、未结束回复及同轮中间节点',async t=>{
  const {rpc,records,requests,save}=await fixture(t)
  const cmd={...edit,action:'after',target:{role:'assistant',timestamp:11,text:'answer'}}
  for (const change of [{files:{}},{type:'forge_rewind_plan'},{action:'retry'},{images:[]},{target}]) {
    await assert.rejects(rpc({...cmd,...change}),/无效/)
  }
  await assert.rejects(rpc(cmd),/唯一定位/)
  records[5].message.stopReason='stop'
  records.splice(6,0,entry('more',12,'continued','assistant'))
  save()
  await assert.rejects(rpc(cmd),/中间回复/)
  assert.ok(requests.every(r=>r.type.startsWith('get_')))
})

test('重新生成将定位、切换和原文图片的单次提交锁在同一工作进程',async t=>{
  const {rpc,requests,methods,frame} = await fixture(t)
  const images=[{type:'image',mimeType:'image/png',data:'abc'}]
  const retry={...edit,action:'retry',images}
  const started=Promise.withResolvers(),ack=Promise.withResolvers()
  methods.prompt=()=>{started.resolve();return ack.promise}
  const pending=rpc(retry)
  await Promise.race([started.promise,pending.then(()=>assert.fail('缺少原提问'))])
  try {
    await assert.rejects(rpc(retry),/正在切换/)
    await assert.rejects(rpc({type:'prompt',message:'late'}),/正在切换/)
  } finally { ack.resolve({agentInvoked:true}) }
  assert.equal((await pending).resubmitted,true)
  assert.deepEqual(requests.map(r=>r.type),['get_state','get_entries','navigate_tree','get_state','prompt'])
  const {id,...prompt}=requests.at(-1)
  assert.deepEqual(prompt,{type:'prompt',message:target.text,images})
  frame({type:'session_settled'})
})

test('定位取消、附件缺失或导航后有新工作均不发出请求，拒收后不自动重发',async t=>{
  const {rpc,requests,methods,state}=await fixture(t)
  const retry={...edit,action:'retry'}
  await assert.rejects(rpc({...retry,images:[{type:'image'}]}),/图片/)
  assert.equal(requests.length,0)
  methods.navigate_tree=()=>({cancelled:true})
  assert.equal((await rpc(retry)).cancelled,true)
  methods.navigate_tree=()=>{state.queuedMessageCount=1;return {editorText:target.text}}
  assert.match((await rpc(retry)).retryError,/排队/)
  assert.equal(requests.some(r=>r.type==='prompt'),false)
  state.queuedMessageCount=0
  methods.navigate_tree=()=>({editorText:'原始提问'})
  methods.prompt=()=>{throw Error('模拟拒收')}
  const result=await rpc(retry)
  assert.equal(result.retryError,'模拟拒收')
  assert.equal(result.editorText,'原始提问')
  assert.deepEqual(requests.filter(r=>r.type==='prompt').map(r=>r.message),['原始提问'])
})

test('恢复文件期间先不重发，其他窗口换过分支后拒绝迟到的旧提问', async t=>{
  const {rpc,requests}=await fixture(t)
  const files={entryId:'question',leafId:'latest'}
  const {expected}=await rpc({...edit,action:'retry',files})
  assert.equal(expected.sid,sid)
  await rpc(edit)
  await assert.rejects(rpc({type:'prompt',message:target.text},expected),/任务已变化/)
  assert.equal(requests.some(r=>r.type==='prompt'),false)
})

test('文件回退仅选择当前路径的用户轮次，重新核验预览，拒绝同时间的兄弟分支',async t=>{
  const {rpc,requests,latest,records,save} = await fixture(t)
  const plan = {type:'forge_rewind_plan',sid,target:{role:'user',timestamp:10}}
  const {turns,...files} = await rpc(plan)
  assert.deepEqual(turns,['12','10'])
  latest.leafId = 'reply'
  await assert.rejects(rpc({...edit,files}),/重新预览/)
  records.at(-1).message.timestamp = 10
  save()
  await assert.rejects(rpc(plan),/时间相同/)
  assert(!requests.some(r=>r.type==='navigate_tree'))
})

test('错误会话、忙碌、历史失效、目标歧义及损坏的父链均不允许切换',async t=>{
  const {rpc,state,frame,requests,records,latest,save} = await fixture(t)
  await assert.rejects(rpc({...edit,sid:'old'}),/会话已变化/)
  await assert.rejects(rpc({...edit,target:{...target,text:undefined}}),/无效/)
  frame({type:'agent_start'})
  await assert.rejects(rpc(edit),/任务结束/)
  frame({type:'session_settled'})
  state.queuedMessageCount=1
  await assert.rejects(rpc(edit),/排队/)
  state.queuedMessageCount=0
  latest.entries=[{id:'unpersisted'}]
  await assert.rejects(rpc(edit),/记录已变化/)
  latest.entries=[]
  latest.leafId='unknown'
  await assert.rejects(rpc(edit),/无法确认/)
  latest.leafId='latest'
  records[6].message=records[4].message
  save()
  await assert.rejects(rpc(edit),/唯一定位/)
  records[3].parentId='latest'
  save()
  await assert.rejects(rpc(edit),/无法确认/)
  records[1].id='different'
  save()
  await assert.rejects(rpc(edit),/标识不匹配/)
  assert(requests.every(cmd=>cmd.type==='get_state'||(cmd.type==='get_entries'&&cmd.since)))
})

test('旧窗口不能通过回退协议切走原进程',async t=>{
  const {rpc,requests}=await fixture(t)
  await assert.rejects(rpc({...edit,action:'fork'}),/独立分支/)
  for(const type of ['fork','branch'])await assert.rejects(rpc({type,entryId:'reply'}),/独立分支/)
  assert.deepEqual(requests,[])
})

test('压缩后仅余少量含大附件的记录也可从日志补齐，避免退回整棵树',async t=>{
  const {state,latest} = await fixture(t)
  const {createHistoryPages} = require('./history-pages.cjs')
  const pages=createHistoryPages(path.dirname(path.dirname(state.sessionFile)))
  const snapshot={sid,state,messages:[{role:'compactionSummary',timestamp:2},{role:'user',timestamp:12},{role:'assistant',timestamp:14}]}
  assert.equal(await pages.prepare('window',snapshot,async since=>{
    assert.equal(since,'sibling')
    return latest
  }),true)
  assert.deepEqual(snapshot.messages.map(m=>m.timestamp),[1,2,10,11,12,14])
  assert(!snapshot.historyPage)
})

test('重新发送后正在生成，分页不可用且实时快照过大时，重载已确认分支且保留图片',async t=>{
  const {connect,methods,requests} = await fixture(t)
  methods.get_messages_page=()=>{throw Object.assign(Error('busy'),{code:'session_busy'})}
  methods.get_messages=()=>{throw Error(overflow)}
  const {messages}=await connect()
  assert.deepEqual(messages.filter(m=>m.role==='user').map(m=>m.timestamp),[1,10,12])
  assert.equal(messages.find(m=>m.timestamp===10).content[1].data.length,1024*1024)
  assert.equal(requests.find(r=>r.type==='get_entries').since,'sibling')
})


test('传输错误不重放写操作，取消后释放切换锁，分页仅缩小失败页并丢弃失效游标',async t=>{
  const {rpc,methods,requests} = await fixture(t)
  methods.navigate_tree=()=>{throw Error(overflow)}
  await assert.rejects(rpc(edit),/transport limit/)
  assert.equal(requests.filter(c=>c.entryId).length,1)
  methods.navigate_tree=()=>({cancelled:true})
  assert.equal((await rpc(edit)).cancelled,true)
  let stale = true
  methods.get_messages_page=({cursor,limit})=>{
    if (!cursor) return {messages:[stale?'old':'first'],nextCursor:'second'}
    if (stale) {stale=false;throw Object.assign(Error('expired'),{code:'stale_cursor'})}
    if (limit>64) throw Error(overflow)
    return {messages:[cursor]}
  }
  assert.deepEqual((await rpc({type:'get_messages'})).messages,['first','second'])
  assert(!requests.some(r=>r.type==='get_messages'))
})
