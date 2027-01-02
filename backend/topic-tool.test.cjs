'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {registerChat,receiveContact,receiveContactReply} = require('./forge-chat.ts')

const field = {optional(){return this},int(){return this},min(){return this},max(){return this}}
const zod = {object:fields=>({...fields,optional:()=>field}),string:()=>field,number:()=>field,
  boolean:()=>field,enum:()=>field,array:()=>field}
const user = content => ({type:'message',id:randomUUID(),message:{role:'user',content}})

function fixture() {
  const self = randomUUID(), sessionId = randomUUID(), groupId = randomUUID()
  const calls = [], branch = [user('请联系设计并核对任务')]
  const ctx = {agent:{kind:'main'},sessionManager:{getSessionId:()=>self,getBranch:()=>branch}}
  const group = {id:groupId,version:4,members:[{sid:sessionId,profile:'advisor',permissions:{history:true},overrides:{}}],
    profiles:{advisor:{history:true}},grants:[],notes:[{id:randomUUID(),version:4,text:'组内记录'}]}
  const resolved = {sessionId,groupId,canRead:true}
  const page = {sessionId,messages:[{role:'user',text:'原任务'}],cursor:'older',hasMore:true}
  const env = {sessionId,groupId,calls,branch,ctx,group,resolved,page,respond(p) {
    if (p.action === 'topic') return p.topic.op === 'resolve' ? resolved : {group}
    if (p.action === 'history') return page
    return {sessionId,status:'queued',ticket:randomUUID()}
  }}
  let tool
  registerChat({zod,on(){},registerTool(value){tool=value}},(_ctx,p)=>{
    calls.push(p)
    return env.respond(p)
  })
  env.run = async (input,signal) => {
    const result = await tool.execute(randomUUID(),input,signal,null,ctx)
    branch.push({type:'message',message:{role:'toolResult',toolName:'forge_chat',...result}})
    return JSON.parse(result.content[0].text)
  }
  env.topic = (topicOp,fields) => env.run({action:'topic',topicOp,...fields})
  return env
}

test('权限模板和定向授权通过组内成员 ID 配置，回执不抄录组内资料，改岗位不夹带提权',async()=>{
  const {topic,group,groupId,sessionId:sid,calls,branch} = fixture()
  assert.deepEqual(await topic('get'),{group})
  const receipt = {ok:true,groupId,version:group.version}
  const overrides = {history:true,write:false,review:false}
  assert.deepEqual(await topic('permissions',{sid,profile:'advisor',overrides,owner:true,actorSid:sid}),receipt)
  assert.deepEqual(calls.at(-1).topic,{op:'permissions',sid,profile:'advisor',overrides})
  await topic('permissions',{sid,profile:'executor',overrides:{}})
  assert.deepEqual(calls.at(-1).topic,{op:'permissions',sid,profile:'executor',overrides:{}})
  await topic('member',{sid,role:'负责人',profile:'commander',overrides:{command:true}})
  assert.deepEqual(calls.at(-1).topic,{op:'member',sid,role:'负责人'})
  const targetSid = randomUUID(), id = randomUUID()
  group.grants.push({sid:targetSid,targetSid:sid,id:randomUUID()},{sid,targetSid,id})
  for (const [minutes,once] of [[1,true],[1440,false]]) {
    assert.deepEqual(await topic('grant',{sid,targetSid,minutes,once,id:randomUUID()}),{...receipt,id})
    assert.deepEqual(calls.at(-1).topic,{op:'grant',sid,targetSid,minutes,once})
  }
  assert.deepEqual(await topic('revoke',{id,sid,targetSid}),receipt)
  assert.deepEqual(calls.at(-1).topic,{op:'revoke',id})
  assert.ok(calls.every(p=>p.turn === branch[0].id && p.callId))
})

test('拒绝含糊的权限变更、无效定向授权和手工调用内部解析操作',async()=>{
  const {topic,sessionId:sid,calls} = fixture()
  for (const overrides of [undefined,[],{admin:true},{write:'false'}])
    await assert.rejects(topic('permissions',{sid,profile:'advisor',overrides}),/overrides/)
  await assert.rejects(topic('permissions',{sid,profile:'负责人',overrides:{}}),/profile/)
  const fields = {sid,targetSid:randomUUID(),minutes:10,once:true}
  for (const minutes of [0,1.5,1441]) await assert.rejects(topic('grant',{...fields,minutes}),/minutes/)
  await assert.rejects(topic('grant',{...fields,once:undefined}),/once/)
  await assert.rejects(topic('grant',{...fields,targetSid:`agy:${sid}`}),/完整会话 ID/)
  await assert.rejects(topic('revoke',{id:' '}),/id/)
  await assert.rejects(topic('resolve',{sid,intent:'send'}),/topicOp/)
  assert.equal(calls.length,0)
})

test('看板建议、风险和异议可按原记录回应，不能代他人回应或省略说明',async()=>{
  const {topic,calls,group,groupId,sessionId} = fixture()
  const {id} = group.notes[0], text = '待补充数据', receipt = {ok:true,groupId,version:group.version}
  for (const kind of ['suggestion','risk','objection']) {
    assert.deepEqual(await topic('note',{kind,text}),{...receipt,id})
    assert.deepEqual(calls.at(-1).topic,{op:'note',kind,text,id:undefined})
  }
  for (const response of ['accepted','disputed','escalated']) {
    assert.deepEqual(await topic('respond',{id,response,text,actorSid:sessionId,kind:'decision'}),receipt)
    assert.deepEqual(calls.at(-1).topic,{op:'respond',id,response,text})
  }
  await assert.rejects(topic('respond',{id,response:'accepted',text:'  '}),/text/)
  await assert.rejects(topic('respond',{id,response:'done',text}),/response/)
  await assert.rejects(topic('respond',{id,response:'accepted',text,sid:sessionId}),/本人/)
})

test('组内目标只允许一个，不能混入普通地址、归档或其他操作，工具摘要仅组内显式读取',async()=>{
  const {run,sessionId,calls} = fixture()
  for (const fields of [{targetRole:' '},{topicTarget:sessionId.slice(0,8)},{topicTarget:`agy:${sessionId}`},
    {sessionId,targetRole:'设计'},{sessionId,topicTarget:sessionId},{targetRole:'设计',topicTarget:sessionId},
    {action:'create',targetRole:'设计',title:'派发'},{action:'topic',topicOp:'get',topicTarget:sessionId},
    {action:'send',targetRole:'设计',evidence:true},{sessionId,evidence:true}])
    await assert.rejects(run({action:'history',message:'核对',...fields}),/targetRole|完整会话 ID|evidence/)
  assert.equal(calls.length,0)
})

test('每次按精确岗位或 UUID 解析目标，预读隔离正文和引用，复核只限同组同目标同轮',async()=>{
  for (const action of ['send','steer','dispatch']) {
    const {run,branch,calls,groupId,sessionId,resolved} = fixture()
    const input = {action,message:'核对设计',title:'设计复核',citations:[{turn:0}]}
    const review = await run({...input,targetRole:' 设计 ',cursor:'stale',topicGroupId:randomUUID(),preflight:false})
    assert.equal(review.status,'review_required')
    assert.equal(review.sent,false)
    const [resolve,preflight] = calls
    assert.deepEqual(resolve,{action:'topic',topic:{op:'resolve',role:'设计',intent:action},turn:branch[0].id,callId:preflight.callId,
      ...(action !== 'dispatch' && {requestedMember:{role:'设计'}})})
    assert.deepEqual(preflight,{action:'history',sessionId,topicGroupId:groupId,preflight:true,ompOnly:true,
      turn:branch[0].id,callId:resolve.callId,readHistory:true,listen:true})
    assert.equal((await run({...input,topicTarget:sessionId.toUpperCase()})).status,'queued')
    assert.deepEqual(calls[2].topic,{op:'resolve',sid:sessionId,intent:action})
    const delivery = calls[3]
    assert.equal(delivery.action,action)
    assert.equal(delivery.sessionId,sessionId)
    assert.equal(delivery.topicGroupId,groupId)
    assert.equal(delivery.preflight,undefined)
    assert.equal(delivery.callId,calls[2].callId)
    assert.equal(delivery.refs[0].text,branch[0].message.content)
    const retry = ()=>run({...input,targetRole:'设计'})
    resolved.groupId = randomUUID()
    assert.equal((await retry()).status,'review_required')
    branch.push(user('继续核对'))
    assert.equal((await retry()).status,'review_required')
    resolved.sessionId = randomUUID()
    await assert.rejects(retry(),/未能核对/)
    assert.equal(calls.filter(p=>p.action===action).length,1)
  }
})

test('组内工具摘要不算预读，组内历史不能授权普通 UUID 或跳过其预读',async()=>{
  const {run,branch,calls,groupId,sessionId,page} = fixture()
  const send = {action:'send',message:'复核'}
  await run({action:'history',topicTarget:sessionId,evidence:true,cursor:'old'})
  assert.deepEqual(calls[0].topic,{op:'resolve',sid:sessionId,intent:'evidence'})
  assert.equal(calls[1].topicGroupId,groupId)
  assert.equal(calls[1].evidence,true)
  assert.equal(calls[1].cursor,'old')
  assert.equal(calls[1].preflight,undefined)
  assert.equal((await run({...send,targetRole:'设计'})).status,'review_required')
  branch.push(user('读取并核对'))
  assert.deepEqual(await run({action:'history',targetRole:'设计'}),page)
  assert.deepEqual(calls.at(-2).topic,{op:'resolve',role:'设计',intent:'history'})
  assert.equal(calls.at(-1).ompOnly,true)
  await assert.rejects(run({...send,sessionId,readHistory:false}),/完整会话 ID/)
  assert.equal((await run({...send,topicTarget:sessionId})).status,'queued')
  branch.push(user(sessionId))
  await run({action:'history',topicTarget:sessionId})
  assert.equal((await run({...send,sessionId})).status,'review_required')
  assert.equal(calls.at(-1).topicGroupId,undefined)
})

test('无历史权限或明确关闭预读时只解析和发送，有权限且历史为空才在预读后直接发送',async()=>{
  for (const [canRead,readHistory] of [[false,true],[true,false],[true,true]]) {
    const {resolved,page,run,calls,groupId} = fixture()
    resolved.canRead = canRead
    page.messages = []
    await run({action:'send',targetRole:'设计',readHistory,message:'复核'})
    assert.deepEqual(calls.map(p=>p.action),canRead && readHistory ? ['topic','history','send'] : ['topic','send'])
    assert.equal(calls.at(-1).readHistory,canRead && readHistory)
    assert.equal(calls.at(-1).topicGroupId,groupId)
    assert.ok(calls.every(p=>p.callId===calls[0].callId && p.turn===calls[0].turn))
  }
})

test('来信不能解析组内目标、配置、授权、撤销或回应，仍能写本人意见',async()=>{
  const {branch,run,topic,calls,sessionId,group} = fixture()
  const contact = {id:randomUUID(),type:'custom_message',customType:'forge-contact'}
  branch.push(contact)
  for (const action of ['send','steer','dispatch','history'])
    await assert.rejects(run({action,topicTarget:sessionId,message:'转派',readHistory:false}),/转派/)
  for (const op of ['permissions','grant','revoke','respond'])
    await assert.rejects(topic(op,{id:randomUUID(),sid:sessionId}),/转派/)
  assert.equal(calls.length,0)
  assert.equal((await topic('note',{kind:'risk',text:'存在依赖'})).id,group.notes[0].id)
  assert.equal(calls[0].turn,contact.id)
})

test('解析或预读期间切换会话、切换用户轮次、收到来信或中止，均不交付或返回组内历史',async()=>{
  for (const stage of ['resolve','preflight','history']) {
    for (const change of ['session','turn','contact','abort']) {
      const env = fixture(), {branch,ctx,calls,run,respond} = env
      env.page.messages = []
      const controller = new AbortController()
      env.respond = p=>{
        if (stage === (p.topic?.op ?? (p.preflight ? 'preflight' : p.action))) {
          if (change === 'session') ctx.sessionManager.getSessionId = randomUUID
          if (change === 'turn') branch.push(user('改任务'))
          if (change === 'contact') branch.push({customType:'forge-contact'})
          if (change === 'abort') controller.abort()
        }
        return respond(p)
      }
      const action = stage==='history' ? 'history' : 'send'
      await assert.rejects(run({action,targetRole:'设计',message:'复核'},controller.signal),/切换|转派|AbortError/)
      assert.deepEqual(calls.map(p=>p.action),stage==='resolve' ? ['topic'] : ['topic','history'])
    }
  }
})

test('显式汇报收件人覆盖 listen，仅给自己回送才等待，预读不传收件人，时间线用后台解析结果',async()=>{
  for (const action of ['send','steer','dispatch']) {
    const env = fixture(), {ctx,branch,calls,run,respond} = env
    const self = ctx.sessionManager.getSessionId(), owner = randomUUID()
    const input = {action,targetRole:'设计',message:'请复核',listen:false,waitSeconds:12}
    const reportTo = ['owner','parent','主策',owner,'owner']
    env.respond = p=>p.action===action && p.reportTo ? {...respond(p),reportTo:p.reportTo.length ? [owner] : []} : respond(p)
    assert.equal((await run({...input,reportTo})).status,'review_required')
    assert.ok(calls.every(p=>!('reportTo' in p)))
    assert.equal('reportTo' in branch.at(-1).message.details,false)
    await run({...input,reportTo})
    assert.deepEqual(calls.at(-1).reportTo,reportTo)
    assert.equal(calls.at(-1).listen,true)
    assert.equal(calls.at(-1).waitSeconds,0)
    assert.deepEqual(branch.at(-1).message.details.reportTo,[owner])
    for (const recipient of ['self',self]) {
      await run({...input,reportTo:['owner',recipient]})
      assert.equal(calls.at(-1).listen,true)
      assert.equal(calls.at(-1).waitSeconds,12)
    }
    await run({...input,listen:true,reportTo:[]})
    assert.equal(calls.at(-1).listen,false)
    assert.equal(calls.at(-1).waitSeconds,0)
    assert.deepEqual(branch.at(-1).message.details.reportTo,[])
    await run(input)
    assert.equal('reportTo' in calls.at(-1),false)
    assert.equal('reportTo' in branch.at(-1).message.details,false)
  }
})

test('仅入组新建或联系现有目标可指定汇报去向，收件人不能代替联系人授权',async()=>{
  const {run,sessionId,branch,calls} = fixture()
  const input = {action:'create',title:'复核设计',message:'核对设计',reportTo:['owner']}
  for (const topic of [undefined,{mode:'independent'},{mode:'new',name:'组',role:'设计'}])
    await assert.rejects(run({...input,topic}),/reportTo/)
  for (const action of ['topic','status','wait','search','history'])
    await assert.rejects(run({action,reportTo:[]}),/reportTo/)
  for (const reportTo of ['owner',[' '],[false]])
    await assert.rejects(run({action:'send',targetRole:'设计',reportTo}),/reportTo/)
  const contact = {action:'send',sessionId,message:'复核',reportTo:['owner'],readHistory:false}
  await assert.rejects(run(contact),/完整会话 ID/)
  assert.equal(calls.length,0)
  await run({...input,topic:{mode:'join',role:'设计'}})
  assert.deepEqual(calls[0].reportTo,['owner'])
  branch.push(user(sessionId))
  await run(contact)
  assert.deepEqual(calls[1].reportTo,['owner'])
})

test('告知只能显式发给本组负责人，不读负责人历史、不等待或回送',async()=>{
  const {run,sessionId,calls} = fixture()
  const input = {action:'send',notice:true,message:'任务已交办',listen:true,waitSeconds:12}
  for (const fields of [{sessionId},{action:'steer',targetRole:'负责人'},{action:'dispatch',topicTarget:sessionId},
    {action:'create'},{targetRole:'负责人',reportTo:['self']}])
    await assert.rejects(run({...input,...fields}),/notice/)
  assert.equal(calls.length,0)
  for (const fields of [{targetRole:'负责人',reportTo:[]},{topicTarget:sessionId}]) {
    await run({...input,...fields})
    assert.equal(calls.at(-2).topic.intent,'notice')
    const delivery = calls.at(-1)
    assert.equal(delivery.action,'send')
    assert.equal(delivery.notice,true)
    assert.equal(delivery.listen,false)
    assert.equal(delivery.waitSeconds,0)
    assert.equal(delivery.readHistory,false)
    assert.deepEqual(delivery.reportTo,fields.reportTo)
  }
  assert.deepEqual(calls.map(p=>p.action),['topic','send','topic','send'])
})

test('告知保持静默，执行者获知系统回送去向，正式报告唤醒空闲接手人且不能再转派',async()=>{
  const {run,topic,sessionId,ctx,branch,calls} = fixture()
  const received = [], pi = {sendMessage:(message,options)=>received.push({message,options})}
  Object.assign(ctx,{isIdle:()=>true,hasPendingMessages:()=>false})
  const sourceId = randomUUID(), reportTo = [randomUUID(),randomUUID()]
  const item = {ticket:randomUUID(),sourceId,message:'请核对任务'}
  await receiveContact(pi,ctx,{...item,reportTo,listen:false})
  const task = received[0].message
  assert.deepEqual(task.details.reportTo,reportTo)
  for (const sid of reportTo) assert.ok(task.content.includes(sid))
  assert.match(task.content,/系统.*回送.*无需手动/)
  await receiveContact(pi,ctx,{...item,notice:true,reportTo:[]})
  const notice = received[1]
  assert.equal(notice.options.triggerTurn,false)
  assert.equal(notice.message.details.notice,true)
  assert.equal(notice.message.details.listen,false)
  assert.match(notice.message.content,/无需执行.*禁止派发/)
  assert.doesNotMatch(notice.message.content,/可在本会话权限内/)
  ctx.hasPendingMessages = ()=>true
  const result = {ticket:item.ticket,sessionId,status:'completed',reply:'已复核'}
  await receiveContactReply(pi,ctx,{...result,requestedBy:sourceId,title:'复核设计'})
  const {message,options} = received[2]
  assert.equal(options.triggerTurn,true)
  assert.equal(message.details.requestedBy,sourceId)
  assert.equal(message.details.title,'复核设计')
  assert.match(message.content,/最终汇报.*接手查看.*禁止擅自转派/)
  for (const value of [sourceId,sessionId,result.reply,'复核设计']) assert.ok(message.content.includes(value))
  branch.push(user(sessionId))
  const send = {action:'send',sessionId,message:'继续核对',readHistory:false}
  for (const entry of [{type:'custom_message',...message},{type:'message',message}]) {
    branch.push(entry)
    await assert.rejects(run(send),/转派/)
    await assert.rejects(run({action:'send',targetRole:'负责人',notice:true,message:'告知'}),/转派/)
    await assert.rejects(topic('grant',{sid:sourceId,targetSid:sessionId,minutes:1,once:true}),/转派/)
    branch.pop()
  }
  assert.equal(calls.length,0)
  await receiveContactReply(pi,ctx,result)
  assert.equal(received[3].options.triggerTurn,false)
  branch.push({type:'custom_message',...received[3].message})
  await run(send)
  branch.push({type:'custom_message',...message},user('继续核对'))
  await run(send)
  assert.deepEqual(calls.map(p=>p.action),['send','send'])
})
