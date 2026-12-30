'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {registerChat,authorizeContact,receiveContact} = require('./forge-chat.ts')
const {registerTopicBrief} = require('./forge-topic.ts')
const {createChat} = require('./chat.cjs')
const createBridge = require('./job-bridge.cjs')

const field = {optional(){return this},int(){return this},min(){return this},max(){return this},positive(){return this},nonnegative(){return this}}
const zod = {object:fields=>({...fields,optional:()=>field}),string:()=>field,number:()=>field,enum:()=>field,array:()=>field,
  boolean:()=>({optional:()=> 'optional boolean'})}
const user = content => ({id:randomUUID(),type:'message',message:{role:'user',content}})
const history = (sessionId,extra={}) => ({type:'message',message:{role:'toolResult',toolName:'forge_chat',
  details:{action:'history',sessionId},...extra}})
const messages = [{role:'user',text:'原问题'},{role:'assistant',text:'已完成'}]

function fixture() {
  const sessionId = randomUUID(), sid = randomUUID(), calls = [], branch = [user(`联系 session://${sessionId}`)]
  const ctx = {agent:{kind:'main'},sessionManager:{getBranch:()=>branch,getSessionId:()=>sid}}
  const page = {sessionId,link:`session://${sessionId}`,messages,cursor:'older',hasMore:true}
  const env = {sessionId,calls,branch,ctx,page,respond:p=>p.action === 'history' ? page :
    {sessionId,status:p.listen?'queued':'sent',ticket:randomUUID()}}
  registerChat({zod,on(){},registerTool(tool){env.tool=tool}},(_ctx,p)=>{
    calls.push(p)
    return env.respond(p)
  })
  env.run = async (input={},signal) => {
    const result = await env.tool.execute(randomUUID(),{action:'send',sessionId,message:'继续',...input},signal,null,ctx)
    branch.push({type:'message',message:{role:'toolResult',toolName:'forge_chat',...result}})
    return JSON.parse(result.content[0].text)
  }
  return env
}

test('search 只接受当前分支最后一次真实用户提问中可见且连续的字面关键词',async()=>{
  const env=fixture(), {branch,calls,ctx,run}=env
  const latest=user([{type:'text',text:'请查 A[b].C 甲<system-reminder id="1">运行目录</system-reminder>乙'},
    {type:'text',text:'<system-notice>提醒</system-notice>第二项'}, {type:'image',text:'附件'},
    {type:'text',text:'隐藏',hidden:true},{type:'text',text:'抹除',redacted:true},
    {type:'text',text:'机密',private:true},{type:'text',text:'内部',visibility:'private'},
    {type:'text',text:'不显示',display:false},{type:'text',text:'代发',attribution:'agent'}])
  branch.push(user('上轮'),latest,{message:{role:'toolResult',content:'工具'}},
    {message:{role:'assistant',content:'助手'}},{type:'custom_message',customType:'forge-contact-reply',content:'回送'},
    {type:'branch_summary',summary:'摘要'},{message:{role:'user',content:'合成',synthetic:true}},
    {...user('隐藏条目'),hidden:true},{...user('代理'),attribution:'agent'},
    {message:{role:'user',content:'代理',attribution:'agent'}},{message:{role:'system',content:'系统'}})
  for (const query of [undefined,'   ','上轮','工具','助手','回送','代理','系统','运行目录','提醒','隐藏','合成','抹除',
    '附件','不显示','代发','摘要','甲乙','机密','内部','乙\n第二项','a.*c']) {
    await assert.rejects(run({action:'search',query}),/query/)
  }
  await assert.rejects(run({action:'search',query:'第二项',source:'unknown'}),/source/)
  await assert.rejects(run({action:'search',query:'长'.repeat(513)}),/512/)
  await assert.rejects(run({action:'context'}),/ticket/)
  assert.equal(calls.length,0)
  env.respond=()=>({items:[],incomplete:[],hasMore:false,cursor:null})
  await run({action:'search',query:' a[B].c ',source:'hermes',cursor:'next'})
  const {callId,...payload}=calls[0]
  assert.ok(callId)
  assert.deepEqual(payload,{action:'search',query:'a[B].c',source:'hermes',cursor:'next',turn:latest.id})
  const search={action:'search',query:'第二项'}, context={action:'context',ticket:'receipt'}
  ctx.agent.kind='child'
  for (const input of [search,context]) await assert.rejects(run(input),/主会话/)
  ctx.agent.kind='main'
  for (const barrier of [{customType:'forge-contact'},{message:{customType:'forge-contact'}},{type:'reset_boundary'}]) {
    branch.push(barrier)
    for (const input of [search,context]) await assert.rejects(run(input))
    branch.pop()
  }
  branch.push(user([{type:'image'}]))
  await assert.rejects(run(search),/query/)
  assert.equal(calls.length,1)
})

test('搜索和回看记录即使带有创建或预读字段，也不能为 ID 授权或代替预读',async()=>{
  for (const action of ['search','context','topic']) {
    const {branch,run,sessionId}=fixture(), other=randomUUID()
    branch.push(user(`查看 legacy:${other} 和 hermes:${other} <system-notice>${other}</system-notice>`))
    for (const id of [sessionId,other]) branch.push(history(id,{details:{action,sessionId:id,created:true,status:'review_required'}}))
    await assert.rejects(run({sessionId:other,readHistory:false}),/完整会话 ID/)
    assert.equal((await run()).status,'review_required')
  }
})

test('引入外部成员需要本分支授权，组内管理可用看板 ID 且不增加跨对话权限',async()=>{
  const env=fixture(), {branch,run,calls,sessionId,ctx}=env
  const other=randomUUID(), created=randomUUID(), groupId=randomUUID()
  const topic=(topicOp,fields)=>run({action:'topic',topicOp,...fields})
  env.respond=()=>({group:{id:groupId,members:[{sid:other}]}})
  const receipt=await topic('get')
  assert.equal(receipt.group.members[0].sid,other)
  assert.deepEqual(branch.at(-1).message.details,{action:'topic'})
  for(const action of ['send','steer','dispatch','history'])
    await assert.rejects(run({action,sessionId:other,readHistory:false}),/完整会话 ID/)
  for(const op of ['brief','ack','list',undefined]) await assert.rejects(topic(op),/topicOp/)
  await assert.rejects(topic('add',{sid:other}),/完整会话 ID/)
  for(const op of ['member','detach','remove']) await assert.rejects(topic(op,{sid:other.slice(0,8)}),/完整会话 ID/)
  await assert.rejects(topic('member',{sid:sessionId,parentSid:'agy:'+other}),/完整会话 ID/)
  await assert.rejects(topic('create',{name:'组',members:[{sid:sessionId,role:'甲'},{sid:other,role:'乙'}]}),/完整会话 ID/)
  await assert.rejects(topic('add',{sid:`agy:${sessionId}`}),/完整会话 ID/)
  await assert.rejects(topic('work',{sid:sessionId,text:'越权写入'}),/本人/)
  assert.equal(calls.length,1)
  const parent=randomUUID()
  env.respond=()=>({group:{id:groupId,members:[{sid:other},{sid:parent}]}})
  const {group}=await topic('get')
  await topic('member',{sid:group.members[0].sid,parentSid:group.members[1].sid})
  assert.equal(calls.at(-1).topic.parentSid,parent)
  await topic('add',{sid:sessionId,role:'甲',parentSid:other})
  assert.equal(calls.at(-1).topic.parentSid,other)
  for(const op of ['detach','remove']) {
    await topic(op,{sid:other})
    assert.equal(calls.at(-1).topic.sid,other)
  }
  await assert.rejects(run({sessionId:other,readHistory:false}),/完整会话 ID/)
  branch.push(history(created,{details:{action:'create',sessionId:created,created:true}}))
  await topic('create',{name:'组',role:'负责人',members:[{sid:`SESSION://${sessionId.toUpperCase()}`,role:'甲'},
    {sid:created,parentSid:sessionId,role:'乙'}]})
  assert.deepEqual(calls.at(-1).topic.members,[{sid:sessionId,role:'甲'},{sid:created,parentSid:sessionId,role:'乙'}])
  await topic('member',{sid:created,owner:true})
  assert.equal(calls.at(-1).topic.parentSid,null)
  await topic('detach',{sid:created,groupId,actorSid:other,op:'ack'})
  const {callId,...payload}=calls.at(-1)
  assert.ok(callId)
  assert.deepEqual(payload,{action:'topic',turn:branch[0].id,topic:{op:'detach',sid:created,groupId}})
  branch.push({type:'reset_boundary'},user('继续管理'))
  await assert.rejects(topic('add',{sid:created}),/完整会话 ID/)
  ctx.agent.kind='sub'
  await assert.rejects(topic('get'),/主会话/)
})

test('话题写入只返回版本与记录 ID，成员和看板详情仅在主动查阅时返回',async()=>{
  const env=fixture(), {sessionId,run}=env
  const groupId=randomUUID(), id=randomUUID(), version=8
  const group={id:groupId,version,members:[{sid:sessionId,work:'当前工作'}],
    notes:[{id:randomUUID(),text:'其他成员的决定',version:7},{id,text:'已交付',version}]}
  const history={items:[{id,text:'旧版本',version:5}],before:5}
  const topic=(topicOp,fields)=>run({action:'topic',topicOp,...fields})
  env.respond=p=>p.topic.op==='history'?history:{group}
  assert.deepEqual(await topic('get'),{group})
  assert.deepEqual(await topic('history'),history)
  const receipt={ok:true,groupId,version}
  assert.deepEqual(await topic('note',{kind:'result',text:'已交付'}),{...receipt,id})
  assert.deepEqual(await topic('note',{id,kind:'result',text:'已复核'}),{...receipt,id})
  assert.deepEqual(await topic('deleteNote',{id}),receipt)
  assert.deepEqual(await topic('work',{text:'复核中'}),receipt)
  for(const op of ['create','edit','member','add','remove','detach'])
    assert.deepEqual(await topic(op,{sid:op==='create'?undefined:sessionId,role:'设计',name:'制作组'}),receipt)
  env.respond=()=>({group:null})
  assert.deepEqual(await topic('get'),{group:null})
  assert.deepEqual(await topic('remove',{sid:sessionId}),{ok:true,disbanded:true})
  assert.deepEqual(await topic('disband',{groupId}),{ok:true,groupId,disbanded:true})
})

test('来信只能查本组、写本人工作和笔记，不能据此改成员、创建或发送',async()=>{
  const env=fixture(), {branch,run,calls,sessionId}=env
  const contact={id:randomUUID(),type:'custom_message',customType:'forge-contact',details:{ticket:randomUUID()}}
  branch.push(contact)
  const group={id:randomUUID(),version:2}
  env.respond=p=>p.topic.op==='history'?{items:[]}:{group}
  for(const topicOp of ['get','work','note','deleteNote','history']) {
    await run({action:'topic',topicOp,kind:'result',text:'已完成',before:3,id:'note-1'})
    assert.equal(calls.at(-1).turn,contact.id)
  }
  assert.deepEqual(calls[2].topic,{op:'note',kind:'result',text:'已完成',id:'note-1'})
  assert.deepEqual(calls[4].topic,{op:'history',before:3})
  for(const topicOp of ['create','add','member','remove','detach','edit','disband'])
    await assert.rejects(run({action:'topic',topicOp,sid:sessionId}),/转派/)
  await assert.rejects(run({action:'topic',topicOp:'note',sid:sessionId}),/本人/)
  await assert.rejects(run({action:'create',title:'新对话',topic:{mode:'join',role:'设计'}}),/转派/)
  await assert.rejects(run({readHistory:false}),/转派/)
  assert.equal(calls.length,5)
})

test('create 按岗位组建、加入或保持独立，其他发送不能夹带建组要求',async()=>{
  const {run,calls}=fixture()
  const input={action:'create',title:'设计',sessionId:undefined,listen:false}
  for(const topic of [{mode:'join'},{mode:'new',role:'设计'},{mode:'unknown'}])
    await assert.rejects(run({...input,topic}),/topic/)
  await assert.rejects(run({readHistory:false,topic:{mode:'join',role:'设计'}}),/create/)
  assert.equal(calls.length,0)
  for(const topic of [{mode:'new',role:'设计',ownerRole:'总监',name:'美术组'},{mode:'join',role:'设计'},{mode:'independent'}]) {
    await run({...input,topic:{...topic,parentSid:randomUUID()}})
    assert.deepEqual(calls.at(-1).topic,topic)
    assert.equal(calls.at(-1).listen,false)
  }
})

test('简报限自然任务，仅在模型成功接收后确认，压缩可重取，失败与切换会话不污染上下文',async()=>{
  const hooks={}, requests=[], sid=randomUUID(), groupId=randomUUID()
  const ctx={agent:{kind:'main'},isIdle:()=>false,sessionManager:{getSessionId:()=>sid}}
  let respond=()=>({groupId,version:2,text:'进度甲'})
  registerTopicBrief({on(name,handler){hooks[name]=handler}},async (_ctx,p)=>{
    requests.push(p)
    if(p.topic.op==='brief')return respond()
  })
  const project=(...messages)=>hooks.context({messages},ctx)
  const finish=stopReason=>hooks.message_end({message:{role:'assistant',stopReason}},ctx)
  const prompt=Object.freeze({role:'user',content:'继续',timestamp:1})
  const answer={role:'assistant',stopReason:'toolUse'}
  const contact={role:'custom',customType:'forge-contact',details:{ticket:randomUUID()},content:'协作任务'}
  hooks.session_start({},ctx)
  ctx.agent.kind='sub'
  assert.equal(await project(prompt),undefined)
  ctx.agent.kind='main'
  assert.equal(await project(prompt,answer,{role:'toolResult'}),undefined)
  assert.equal(await project({role:'custom',customType:'forge-contact-reply'}),undefined)
  assert.equal(requests.length,0)
  const projected=await project(prompt)
  assert.equal(projected.messages[0].content,'进度甲')
  assert.equal(projected.messages[0].attribution,'agent')
  assert.equal(projected.messages[1],prompt)
  await finish('error')
  assert.equal(requests.length,1)
  assert.equal((await project(prompt)).messages[0].content,'进度甲')
  await finish('toolUse')
  await finish('stop')
  assert.deepEqual(requests.at(-1),{action:'topic',topic:{op:'ack',groupId,version:2}})
  assert.equal(await project(prompt,answer,{role:'toolResult'}),undefined)
  assert.equal(await project(prompt),undefined)
  assert.equal(requests.length,2)
  respond=()=>({text:''})
  assert.equal(await project(prompt,answer,{...prompt,timestamp:2}),undefined)
  await finish('stop')
  assert.equal(requests.length,3)
  respond=()=>({groupId,version:3,text:'进度乙'})
  assert.equal((await project(prompt,answer,contact)).messages.at(-2).content,'进度乙')
  await finish('stop')
  hooks.session_compact({},ctx)
  assert.equal((await project({role:'compactionSummary'},answer)).messages.at(-1).content,'进度乙')
  assert.equal(requests.at(-1).topic.reset,true)
  await finish('stop')
  respond=()=>{throw Error('旧后台')}
  assert.equal(await project({...prompt,timestamp:3}),undefined)
  const pending=Promise.withResolvers()
  respond=()=>pending.promise
  const old=project({...prompt,timestamp:4})
  hooks.session_shutdown({},ctx)
  pending.resolve({groupId,version:4,text:'其他会话'})
  assert.equal(await old,undefined)
  await finish('stop')
  assert.deepEqual(requests.at(-1).topic,{op:'brief',reset:false})
})

test('search 与 context 等待期间切换会话、切换用户轮次或中止都不返回结果',async()=>{
  for (const input of [{action:'search',query:'联系'},{action:'context',ticket:'hit'}]) {
    const env=fixture(), {ctx,branch,run}=env
    const controller=new AbortController()
    env.respond=()=>{controller.abort();return {messages}}
    await assert.rejects(run(input,controller.signal),{name:'AbortError'})
    env.respond=()=>{branch.push(user('联系'));return {messages}}
    await assert.rejects(run(input),/切换/)
    env.respond=()=>{ctx.sessionManager.getSessionId=randomUUID;return {messages}}
    await assert.rejects(run(input),/切换/)
  }
})

test('send 和 steer 默认预读最新页，核对前未发送，确认后同一轮不重复预读',async()=>{
  for (const action of ['send','steer']) {
    const {tool,sessionId,calls,branch,run,page} = fixture()
    assert.equal(tool.parameters.readHistory,'optional boolean')
    assert.equal(tool.parameters.listen,'optional boolean')
    const review = await run({action,sessionId:` SESSION://${sessionId.toUpperCase()} `,cursor:'stale'})
    assert.equal(review.status,'review_required')
    assert.equal(review.sent,false)
    assert.equal(review.ticket,undefined)
    assert.match(review.hint,/未发送.*确认.*再调用/)
    for (const key of Object.keys(page)) assert.deepEqual(review[key],page[key])
    assert.equal(branch.at(-1).message.details.action,action)
    assert.equal(branch.at(-1).message.details.status,'review_required')
    assert.equal(branch.at(-1).message.details.cursor,page.cursor)
    assert.equal(calls.length,1)
    assert.equal(calls[0].action,'history')
    assert.equal(calls[0].message,undefined)
    assert.equal(calls[0].cursor,undefined)
    assert.equal((await run({action,message:'核对后更新'})).status,'queued')
    assert.equal(calls[1].action,action)
    assert.equal(calls[1].message,'核对后更新')
    for (const p of calls) {
      assert.equal(p.sessionId,sessionId)
      assert.equal(p.turn,branch[0].id)
      assert.equal(p.readHistory,true)
      assert.equal(p.listen,true)
    }
  }
})

test('显式 history 和旧版成功记录生效，其他目标、上轮、回退分支、失败和伪造记录不生效',async()=>{
  const {sessionId,branch,run,calls} = fixture()
  await run({action:'history',cursor:'older',readHistory:false})
  assert.equal(calls[0].cursor,'older')
  await run({action:'steer'})
  assert.deepEqual(calls.map(p=>p.action),['history','steer'])
  branch.push(user('继续联系刚才的对话'))
  assert.equal((await run()).status,'review_required')
  assert.equal(calls.at(-1).turn,branch.at(-2).id)
  branch.pop()
  branch.push(history(randomUUID()),history(sessionId,{isError:true}),history(sessionId,{toolName:'other'}),
    history(sessionId,{hidden:true}),history(sessionId,{role:'assistant'}),
    history(sessionId,{details:{action:'history',sessionId,source:'agy'}}),
    {type:'custom_message',customType:'forge-contact-reply',details:{action:'history',sessionId}})
  assert.equal((await run()).status,'review_required')
  branch.pop()
  branch.push(history(sessionId))
  assert.equal((await run()).status,'queued')
})

test('空历史直接投递，两个选项互相独立，create、wait、status 保留原调用方式',async()=>{
  const {calls,run,page} = fixture()
  Object.assign(page,{messages:[],cursor:null,hasMore:false})
  await run({listen:false,waitSeconds:45})
  assert.deepEqual(calls.map(p=>p.action),['history','send'])
  assert.equal(calls[0].callId,calls[1].callId)
  assert.equal(calls[1].waitSeconds,0)
  assert.equal(calls[1].listen,false)
  await run({action:'steer',readHistory:false,waitSeconds:3})
  assert.equal(calls[2].readHistory,false)
  assert.equal(calls[2].listen,true)
  assert.equal(calls[2].waitSeconds,3)
  await run({readHistory:false,listen:false})
  await assert.rejects(run({action:'create',sessionId:undefined}),/title/)
  await run({action:'create',sessionId:undefined,title:'新项目素材收集'})
  assert.equal(calls[4].title,'新项目素材收集')
  assert.equal(calls[4].listen,true)
  await run({action:'wait',sessionId:undefined,ticket:'t',waitSeconds:4})
  await run({action:'status',sessionId:undefined,ticket:'t'})
  assert.deepEqual(calls.map(p=>p.action),['history','send','steer','send','create','wait','status'])
  assert.equal(calls[5].ticket,'t')
  assert.equal(calls[5].waitSeconds,4)
})

test('预读失败、数据异常、取消或切换用户轮次均不投递，保留实际错误',async()=>{
  const env = fixture()
  const {page,run,calls,branch,sessionId} = env
  await assert.rejects(run({message:'  '}),/非空/)
  assert.equal(calls.length,0)
  env.respond = async()=>{throw Error('目标读取失败')}
  await assert.rejects(run(),/目标读取失败/)
  env.respond = ()=>({...page,error:'后台错误',messages:[]})
  await assert.rejects(run(),/后台错误/)
  env.respond = ()=>({...page,messages:null})
  await assert.rejects(run(),/未发送/)
  env.respond = ()=>({...page,source:'agy',messages:[]})
  await assert.rejects(run(),/未发送/)
  const controller = new AbortController()
  env.respond = ()=>{controller.abort();return {...page,messages:[]}}
  await assert.rejects(run({},controller.signal),{name:'AbortError'})
  env.respond = ()=>{branch.push(user(sessionId));return {...page,messages:[]}}
  await assert.rejects(run(),/切换/)
  assert.ok(calls.every(p=>p.action==='history'))
  env.respond = ()=>({sessionId,status:'failed',error:'投递失败'})
  assert.equal((await run({readHistory:false})).error,'投递失败')
})

test('只接受完整授权地址，跳过预读不绕过权限，来信禁止转派，回送不提供地址',async()=>{
  const {sessionId,branch,run,calls,ctx} = fixture()
  const other = randomUUID()
  branch.push(history(other),{type:'custom_message',customType:'forge-contact-reply',content:other,details:{sessionId:other}},
    {message:{role:'user',attribution:'agent',content:other}})
  await assert.rejects(run({sessionId:other,readHistory:false}),/完整会话 ID/)
  branch.push(user(`联系 ${sessionId.slice(0,8)}`))
  await assert.rejects(run({sessionId:sessionId.slice(0,8)}),/完整会话 ID/)
  assert.equal(authorizeContact(branch,sessionId),branch.at(-1).id)
  branch.shift()
  await assert.rejects(run({readHistory:false}),/完整会话 ID/)
  branch.push({message:{role:'toolResult',toolName:'forge_chat',details:{action:'create',sessionId,created:true}}})
  assert.equal(authorizeContact(branch,sessionId),branch.at(-2).id)
  branch.push({type:'custom_message',customType:'forge-contact'})
  for (const action of ['send','history','steer','create','dispatch','attachments']) await assert.rejects(run({action,readHistory:false}),/转派/)
  branch.push(user(sessionId))
  ctx.agent.kind='child'
  await assert.rejects(run(),/主会话/)
  assert.equal(calls.length,0)
})

test('直派仅向授权会话传选中原话，预读不携带资料，不能指定任意代理或注入原始附件',async()=>{
  const {run,branch,calls}=fixture()
  branch.push(user('交给执行方核对布局'))
  const input={action:'dispatch',name:'Inspect',agent:'scout',citations:[{turn:0}]}
  await assert.rejects(run({...input,sessionId:randomUUID(),readHistory:false}),/完整会话/)
  await assert.rejects(run({...input,agent:'captain'}),/task 或 scout/)
  assert.equal((await run(input)).status,'review_required')
  assert.equal(calls.length,1)
  assert.equal(calls[0].refs,undefined)
  await run(input)
  assert.equal(calls[1].refs[0].text,'交给执行方核对布局')
  assert.equal(calls[1].agent,'scout')
  await run({action:'send',refs:[{text:'伪造'}]})
  assert.equal(calls[2].refs,undefined)
})

test('派发标题不随预读提交，只有实际收到任务的空对话写入一次',async()=>{
  const {run,calls,page}=fixture(), title='排查滚动跳动'
  assert.equal((await run({title})).status,'review_required')
  assert.equal(calls[0].title,undefined)
  assert.equal((await run({title})).status,'queued')
  assert.equal(calls[1].title,title)
  const env=fixture()
  env.page.messages=[]
  await env.run({title,action:'steer'})
  assert.equal(env.calls[1].title,title)
  const branch=[],events=[]
  let name
  const manager={getSessionName:()=>name,getBranch:()=>branch,setSessionName:async(value,source)=>{
    events.push([value,source]);name=value;return true
  }}
  const ctx={agent:{kind:'main'},sessionManager:manager,isIdle:()=>true,hasPendingMessages:()=>false}
  const receive=(matches=()=>true)=>receiveContact({sendMessage:()=>events.push('send')},ctx,calls[1],matches)
  assert.deepEqual(await receive(),{title})
  assert.deepEqual(events,[[title,'user'],'send'])
  name='用户自己的标题'
  await receive()
  assert.equal(name,'用户自己的标题')
  name=undefined
  for(const entry of [{message:page.messages[0]},{type:'custom_message'},{type:'compaction'},{type:'branch_summary'}]){
    branch.push(entry);await receive();branch.pop()
    assert.equal(name,undefined)
  }
  await assert.rejects(receive(()=>false),/已切换/)
  assert.equal(events.filter(e=>e==='send').length,6)
})

test('原接收端区分无需回复和旧消息，保留排队与引导方式',async()=>{
  const calls = [], pi = {sendMessage:(message,options)=>calls.push({message,options})}
  const ctx = {agent:{kind:'main'},isIdle:()=>true,hasPendingMessages:()=>false}
  const item = {ticket:randomUUID(),sourceId:randomUUID(),message:'内容'}
  await receiveContact(pi,ctx,item)
  assert.match(calls[0].message.content,/直接回复/)
  assert.deepEqual(calls[0].options,{deliverAs:'followUp',triggerTurn:true})
  ctx.hasPendingMessages=()=>true
  await receiveContact(pi,ctx,{...item,listen:false,steer:true})
  assert.equal(calls[1].message.details.listen,false)
  assert.match(calls[1].message.content,/无需.*回复/)
  assert.doesNotMatch(calls[1].message.content,/直接回复/)
  assert.deepEqual(calls[1].options,{deliverAs:'steer',triggerTurn:false})
})

// Exercise both directions of the real private pipe without a model or a live session.
test('工具经私有通道投递，异步回送去重，忙时引导，空闲唤醒，失败可重试', {timeout:7000}, async t=>{
  const source = {sid:randomUUID()}, sent = [], received = []
  const target = {sid:randomUUID(),dialogs:new Map(),compactQueue:{},recovery:{},turn:0,admitting:0,
    jobs:{chatMessage:item=>sent.push(item)}}
  const owners = new Map([[source.sid,source],[target.sid,target]])
  const savedMessages = []
  const match={id:target.sid,source:'omp',title:'处理情况',snippet:'确认完成',eid:'original'}
  const chat = createChat({owners,workers:owners,group:()=>false,isShuttingDown:()=>false,
    conversationSearch:{search:async()=>({items:[match],incomplete:[],hasMore:false}),
      context:async(item,query)=>{assert.equal(item,match);assert.equal(query,'确认');return {messages}}},
    rows:async()=>[{id:target.sid,source:'omp',file:'in-memory'}],
    historyPages:{offline:async()=>({messages:savedMessages})}})
  source.chatRequest = (payload,sid)=>chat.request(source,payload,sid)
  const connected = Promise.withResolvers(), delivered = Promise.withResolvers()
  const jobs = source.jobs = await createBridge(source,event=>{
    if (event.type==='jobs') connected.resolve()
  })
  const branch = [user(target.sid)], hooks = {}, tools = {}
  let busy = true, pending = false, fail = false
  const ctx = {agent:{kind:'main'},sessionManager:{getBranch:()=>branch,getSessionId:()=>source.sid},
    isIdle:()=>!busy,hasPendingMessages:()=>pending,getAsyncJobSnapshot:()=>({recent:[],running:[]}),
    setInterval(){},setTimeout,clearTimer:clearTimeout}
  const pi = {zod,getActiveTools:()=>['forge_chat'],setActiveTools(){},registerCommand(){},registerTool(tool){tools[tool.name]=tool},
    on(event,handler){(hooks[event]??=[]).push(handler)},
    sendMessage(message,options){
      if (fail) throw Error('回送通道异常')
      received.push({message,options})
      delivered.resolve()
    }}
  const {FORGE_JOB_PIPE,FORGE_FUSE_HOST,FORGE_FUSE_CAPTAIN,FORGE_TOPIC_ACCESS} = process.env
  t.after(async()=>{
    for (const handler of hooks.session_shutdown??[]) await handler({},ctx)
    jobs.close()
    for (const [key,value] of Object.entries({FORGE_JOB_PIPE,FORGE_FUSE_HOST,FORGE_FUSE_CAPTAIN,FORGE_TOPIC_ACCESS})) {
      if (value===undefined) delete process.env[key]
      else process.env[key]=value
    }
  })
  process.env.FORGE_JOB_PIPE=jobs.pipe
  process.env.FORGE_FUSE_HOST='1'
  delete process.env.FORGE_FUSE_CAPTAIN
  delete process.env.FORGE_TOPIC_ACCESS
  // This Node fixture exercises the actual job pipe without FOMP's embedded
  // tool registry. chat-task-smoke exercises the live, approval-wrapped task.
  const registry = require('node:module').registerHooks({resolve(specifier,context,next){
    if (specifier !== '@oh-my-pi/pi-coding-agent/tools/registry') return next(specifier,context)
    return {shortCircuit:true,url:'data:text/javascript,export const BUILTIN_TOOLS={},HIDDEN_TOOLS={}'}
  }})
  try { require('./forge-jobs.ts').default(pi) } finally { registry.deregister() }
  for (const handler of hooks.session_start) await handler({},ctx)
  await connected.promise
  const input = {action:'send',sessionId:target.sid,message:'请检查'}
  const invoke = async extra=>{
    const result = await tools.forge_chat.execute(randomUUID(),{...input,...extra},null,null,ctx)
    branch.push({type:'message',message:{role:'toolResult',toolName:'forge_chat',...result}})
    return JSON.parse(result.content[0].text)
  }
  const finish = (item,content)=>{
    target.busy=true
    chat.observe(target)
    chat.observe(target,{type:'message_end',message:{role:'custom',customType:'forge-contact',details:item}})
    chat.observe(target,{type:'message_end',message:{role:'assistant',stopReason:'stop',content}})
    chat.observe(target,{type:'session_settled'})
    target.busy=false
    chat.observe(target)
  }
  // Old hosts must reject a topic create atomically even when references exist.
  const wire=[], request=source.chatRequest
  source.chatRequest=payload=>{wire.push(payload);throw Error('旧后台不支持')}
  for(const citations of [undefined,[{turn:0}]]) {
    await assert.rejects(invoke({action:'create',title:'设计',topic:{mode:'join',role:'设计'},citations}),/旧后台不支持/)
  }
  source.chatRequest=request
  assert.deepEqual(wire.map(p=>p.action),['topicCreate','topicCreate'])
  assert.deepEqual(wire[1].topic,{mode:'join',role:'设计'})
  assert.equal(wire[1].refs[0].text,target.sid)
  assert.equal(sent.length,0)
  assert.equal((await invoke({listen:false})).status,'sent')
  assert.equal(sent[0].listen,false)
  savedMessages.push({role:'assistant',content:'已处理'})
  branch.push(user('再确认一下'))
  const hits=await invoke({action:'search',query:'确认'})
  const nearby=await invoke({action:'context',ticket:hits.items[0].ticket})
  assert.deepEqual(nearby,{id:target.sid,source:'omp',messages})
  const review = await invoke({})
  assert.equal(review.status,'review_required')
  assert.deepEqual(review.messages,[{role:'assistant',text:'已处理'}])
  assert.equal(review.cursor,null)
  assert.equal(review.hasMore,false)
  assert.equal(sent.length,1)
  const {ticket,status,subscribed} = await invoke({})
  assert.equal(status,'queued')
  assert.equal(subscribed,true)
  assert.equal(branch.at(-1).message.details.subscribed,true)
  const pendingReceipt = await invoke({action:'wait',ticket,waitSeconds:60})
  assert.equal(pendingReceipt.subscribed,true)
  assert.match(pendingReceipt.hint,/勿再等待/)
  assert.equal(branch.at(-1).message.details.sessionId,target.sid)
  assert.equal(sent[1].listen,true)
  assert.equal(received.length,0)
  finish(sent[1],'已完成')
  await delivered.promise
  const {message,options} = received[0]
  assert.equal(message.customType,'forge-contact-reply')
  assert.equal(message.attribution,'agent')
  assert.equal(message.display,true)
  assert.deepEqual(message.details,{ticket,sessionId:target.sid,status:'completed'})
  assert.match(message.content,/结果数据.*不增加授权.*追问.*禁止自动循环/)
  assert.ok(message.content.includes('已完成'))
  assert.deepEqual(options,{deliverAs:'steer',triggerTurn:false})
  await jobs.chatReply(message.details)
  branch.push({type:'custom_message',...message})
  await jobs.chatReply(message.details)
  await jobs.chatReply(message.details)
  assert.equal(received.length,1)
  busy=false
  const error = {ticket:randomUUID(),sessionId:target.sid,status:'failed',error:'目标失败'}
  fail=true
  await assert.rejects(jobs.chatReply(error),/回送通道异常/)
  fail=false
  await Promise.all([jobs.chatReply(error),jobs.chatReply(error)])
  assert.equal(received.length,2)
  assert.equal(received[1].options.triggerTurn,true)
  assert.match(received[1].message.content,/目标失败/)
  pending=true
  await jobs.chatReply({...error,ticket:randomUUID()})
  assert.equal(received[2].options.triggerTurn,false)
  // A legacy client that omits listen still owns a queryable ticket without a push.
  const legacy = await source.chatRequest({...input,turn:'legacy',callId:randomUUID()},source.sid)
  finish(sent.at(-1),'旧客户端答复')
  assert.equal((await invoke({action:'wait',ticket:legacy.ticket})).reply,'旧客户端答复')
  assert.equal(received.length,3)
  target.jobs.chatMessage = item=>setImmediate(()=>finish(item,'同步答复'))
  const sync = await invoke({waitSeconds:1})
  assert.equal(sync.reply,'同步答复')
  assert.equal((await invoke({action:'status',ticket:sync.ticket})).status,'completed')
  assert.equal(received.length,3)

  busy=false
  pending=false
  target.jobs.chatTask=async()=>({status:'completed',agentId:'Inspect',reply:'已核对'})
  pi.sendUserMessage=(content,options)=>branch.push({type:'message',message:{role:'user',content,...options}})
  const emit=async(type,event)=>{
    for(const handler of hooks[type]) {
      const result=await handler({type,...event},ctx)
      if(result?.block) return result
    }
  }
  const call=(toolName,input)=>emit('tool_call',{toolName,input,toolCallId:randomUUID()})
  const startTurn=async text=>{
    const entry=user(text)
    entry.message.timestamp=branch.length
    branch.push(entry)
    await emit('message_start',{message:entry.message})
    return entry.message.timestamp
  }
  for(const checkpoint of [false,true]) await t.test(`${checkpoint?'从分支恢复':'原会话续写'}时拦截已执行的写入和派单，允许重读和新一轮调用`,async()=>{
    const timestamp=await startTurn(`写入后请 ${target.sid} 核对`)
    const write={i:'写入结果',path:'result.txt',content:'完成'}
    const dispatch={i:'派发核对任务',action:'dispatch',sessionId:target.sid,message:'核对结果',readHistory:false,
      listen:false,citations:[{turn:0,quote:true}]}
    const read={path:write.path}
    for(const [toolName,input] of [['write',write],['forge_chat',dispatch],['read',read]]) {
      const toolCallId=randomUUID()
      const block={type:'toolCall',name:toolName,id:toolCallId,arguments:input}
      branch.push({type:'message',message:{role:'assistant',stopReason:'toolUse',content:[block]}})
      const result=toolName==='forge_chat' ? await tools.forge_chat.execute(toolCallId,input,null,null,ctx)
        : {content:[{type:'text',text:'完成'}]}
      if(toolName==='forge_chat') assert.equal(result.details.status,'completed')
      const message={role:'toolResult',toolName,toolCallId,isError:false,...result}
      branch.push({type:'message',message})
      // A fresh worker only has the journal, not the previous tool_result events.
      if(!checkpoint) await emit('tool_result',{...message,input})
    }
    branch.push({type:'message',message:{role:'assistant',stopReason:'aborted',content:[{type:'text',text:'已完成核对'}]}})
    if(checkpoint) assert.equal((await jobs.recoveryCheckpoint(timestamp)).tools,true)
    await jobs.inject(`[forge-resume:v1:${randomUUID()}] 继续`)
    await emit('message_start',{message:branch.at(-1).message})
    const rewrite={content:write.content,path:write.path,i:'再次保存'}
    const resend={citations:[{quote:true,turn:0}],listen:false,readHistory:false,message:dispatch.message,
      sessionId:target.sid,action:'dispatch'}
    assert.equal((await call('write',rewrite))?.block,true)
    assert.equal((await call('forge_chat',resend))?.block,true)
    assert.equal(await call('read',read),undefined)
    assert.equal(await call('write',{...rewrite,content:'更新'}),undefined)
    assert.equal(await call('forge_chat',{...resend,message:'核对更新'}),undefined)
    await startTurn('按原参数重新执行')
    assert.equal(await call('write',rewrite),undefined)
    assert.equal(await call('forge_chat',resend),undefined)
  })
})
