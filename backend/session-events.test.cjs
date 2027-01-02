'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { once } = require('node:events')
const net = require('node:net')
const { createInterface } = require('node:readline')

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(),'forge-events-'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('重连只补回当前分支的显示历史，保留实时尾段且不改变压缩上下文', () => {
  const {displayHistory} = require('./history.cjs')
  const question = {role:'user',timestamp:100,content:'之前的提问'}
  const kept = {role:'assistant',timestamp:200,content:'已保存'}
  const live = {role:'assistant',timestamp:400,content:'流式更新'}
  const context = [{role:'compactionSummary',timestamp:300},kept,live]
  const tree = {leafId:'compact',entries:[
    {type:'message',id:'q',message:question},
    {type:'message',id:'a',parentId:'q',message:kept},
    {type:'compaction',id:'compact',parentId:'a',timestamp:new Date(300).toISOString()},
    {type:'message',id:'sibling',parentId:'q',message:{role:'user',timestamp:500,content:'其他分支'}}
  ]}
  const full = displayHistory(context,tree)
  assert.deepEqual(full.map(m=>m.timestamp),[100,200,300,400])
  assert.deepEqual(context.map(m=>m.timestamp),[300,200,400])
  assert.equal(displayHistory(context,{...tree,leafId:'sibling'}),context)
})
test('压缩保留原位置、阶段和终态，迟到的进度不会在重连时产生重复记录',async t => {
  const dataDir = temporary(t), events = []
  const open = () => require('./compactions.cjs')({dataDir,broadcast:event => events.push(event)})
  const api = open(), target = {id:'view',sid:'session'}
  api.remember(target.id,{sid:target.sid,state:{},messages:[{timestamp:42},{timestamp:91}]})
  const send = (type,fields) => api.observe({type:'rpc',id:target.id,frame:{type,...fields}})
  const read = async () => (await api.compactions(target)).rows
  send('auto_compaction_start',{reason:'threshold'})
  assert.equal(events.at(-1).record.percent,undefined)
  send('compaction_progress',{stage:'summarizing',tokensBefore:245000,progress:{current:1,total:4}})
  const [live] = await read()
  assert.deepEqual([live.at,live.anchor,live.status,live.stage,live.percent],[2,91,'running','summarizing',25])
  send('auto_compaction_end',{result:{summary:'保留工作目录',tokensAfter:41800,durationMs:5400}})
  send('compaction_progress',{stage:'saving'})
  send('manual_compaction_start')
  send('manual_compaction_end',{aborted:true})
  send('manual_compaction_start')
  send('manual_compaction_end',{errorMessage:'未能压缩'})
  send('manual_compaction_start')
  api.observe({type:'worker',id:target.id,closed:true})
  await read()
  const {rows} = await open().compactions(target)
  assert.deepEqual(rows.map(r=>r.status),['done','cancelled','failed','failed'])
  const done = rows[0]
  assert.deepEqual([done.at,done.summary,done.tokensBefore,done.tokensAfter,done.durationMs],[2,'保留工作目录',245000,41800,5400])
  assert.equal(rows[2].error,'未能压缩')
  assert.match(rows[3].error,/中断/)
  assert.deepEqual((await api.compactions({id:'other',sid:'other'})).rows,[])
})

test('独立管道早到和晚到均绑定同一次压缩，旧会话和相邻保留边界不能覆盖',async t=>{
  const dataDir=temporary(t),events=[]
  const api=require('./compactions.cjs')({dataDir,broadcast:e=>events.push(e)})
  const id='view',sid='this-session'
  api.remember(id,{sid,state:{},messages:[]})
  const start=()=>api.observe({type:'rpc',id,frame:{type:'manual_compaction_start'}})
  const finish=firstKeptEntryId=>api.observe({type:'rpc',id,frame:{type:'manual_compaction_end',result:{summary:'相同摘要',firstKeptEntryId,tokensAfter:123}}})
  const attach=(entryId,firstKeptEntryId,session=sid)=>api.recordContext(id,{type:'compactionIdentity',sid:session,entryId,firstKeptEntryId})
  attach('early','before');start();finish('before')
  start();attach('one','left');finish('left')
  start();finish('right');attach('wrong','right','old');attach('one','left');attach('two','right')
  await api.compactions({sid,id,readonly:true})
  const {rows}=await require('./compactions.cjs')({dataDir,broadcast(){}}).compactions({sid,id,readonly:true})
  assert.deepEqual(rows.map(r=>[r.firstKeptEntryId,r.nativeEntryId]),[['before','early'],['left','one'],['right','two']])
  assert.equal(events.at(-1).record.id,rows[2].id)
})

test('压缩开始前的标识不串到其他保留边界或取消后的下一次压缩',async t=>{
  const api=require('./compactions.cjs')({dataDir:temporary(t),broadcast(){}})
  const id='view',sid='early-session'
  api.observe({type:'worker',id,sid})
  const attach=entryId=>api.recordContext(id,{type:'compactionIdentity',sid,entryId,firstKeptEntryId:'early'})
  const finish=firstKeptEntryId=>{
    api.observe({type:'rpc',id,frame:{type:'auto_compaction_start'}})
    const result=firstKeptEntryId && {firstKeptEntryId,tokensAfter:50}
    api.observe({type:'rpc',id,frame:{type:'auto_compaction_end',result,aborted:!result}})
  }
  attach('mismatch');finish('other')
  attach('cancelled');finish();finish('early')
  const {rows}=await api.compactions({id,sid,readonly:true})
  assert.deepEqual(rows.map(r=>[r.status,r.nativeEntryId]),[['done',undefined],['cancelled',undefined],['done',undefined]])
})

test('工作区只接受本会话确认的项目内文件和允许的面板，返回值不含文件内容',async t => {
  const cwd = temporary(t), worker = {id:'view',sid:'session',cwd}
  const file = join(cwd,'example.txt')
  writeFileSync(file,'private project data')
  const panels = []
  const api = await require('./job-bridge.cjs')(worker,event=>{
    if(event.type!=='workspacePanel') return
    panels.push(event.tab)
    assert.equal(api.panelResult({...event,sid:'other'}),false)
    assert.equal(api.panelResult(event),true)
  })
  const socket = net.connect(api.pipe)
  t.after(()=>{socket.destroy();api.close()})
  await once(socket,'connect')
  const lines = createInterface({input:socket})[Symbol.asyncIterator]()
  let request = 0
  async function send(params){
    socket.write(JSON.stringify({type:'panel',sid:worker.sid,request:++request,...params})+'\n')
    return JSON.parse((await lines.next()).value)
  }
  for(const params of [{panel:'terminal'},{panel:'browser'},{panel:'file',path:'../example.txt'},{panel:'file',path:'https://example.com'},{panel:'monitor',view:'free'},{panel:'files',sid:'other'}])assert.ok((await send(params)).error)
  assert.equal(panels.length,0)
  assert.deepEqual(await send({panel:'file',path:'example.txt'}),{type:'panelResult',sid:worker.sid,request})
  assert.equal(panels[0].path,file)
  assert.equal((await send({panel:'monitor',view:'gallery'})).error,undefined)
  assert.equal(panels[1].view,'gallery')
})
