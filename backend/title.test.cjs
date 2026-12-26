'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {titleInput,titleText,titleSuggestionInput,generateTitle}=require('./forge-title.ts')
const settings=require('./title-settings.cjs')

test('命名设置独立保存，拒绝无效模型且不改变原值',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-title-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  let changes=0
  const save=settings(dir,()=>changes++)
  assert.equal(save().enabled,false)
  const config={enabled:true,model:'local/group/small'}
  save(config)
  for(const model of ['','local','/small','local/ bad'])assert.throws(()=>save({enabled:true,model}))
  assert.deepEqual(settings(dir)(),config)
  assert.equal(changes,1)
  assert.deepEqual(fs.readdirSync(dir),['title-settings.json'])
})

test('跟随模式单独保存，重启与开关切换保留，重新点选具体模型可退出',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-title-follow-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const fixed={enabled:true,model:'local/group/worker',thinkingLevel:'persistent'}
  const follow={...fixed,followCurrent:true}
  const save=settings(dir,()=>{})
  save(follow)
  assert.deepEqual(settings(dir,()=>{})(),follow)
  assert.throws(()=>save({...follow,followCurrent:'false'}))
  assert.deepEqual(save({...save(),enabled:false}),{...follow,enabled:false})
  assert.deepEqual(save(fixed),fixed)
  assert.deepEqual(settings(dir,()=>{})(),fixed)
  for(const thinkingLevel of ['','normal',false,{},['low']])assert.throws(()=>save({...fixed,thinkingLevel}),/思考强度/)
  assert.deepEqual(settings(dir)(),fixed)
  save({...fixed,thinkingLevel:null})
  assert.deepEqual(settings(dir)(),{enabled:true,model:fixed.model})
})

test('跟随模式在发起请求时读取实际模型，缺失时不使用其他路由',async()=>{
  const fixed={provider:'demo',id:'fixed'}, live={provider:'other',id:'live'}
  const ctx={agent:{kind:'main'},sessionManager:{getSessionId:()=>'demo',getLeafId:()=>null},
    modelRegistry:{getAvailable:()=>[fixed],getApiKey:()=>true,resolver:()=>()=>''}}
  const calls=[]
  const run=model=>generateTitle(ctx,{model,preview:true,text:'修复树形导航'},new AbortController().signal,()=>true,async selected=>{
    calls.push(selected)
    return {stopReason:'stop',content:[{type:'text',text:'树形导航修复'}]}
  })
  await assert.rejects(run(null),/命名模型不可用/)
  ctx.model=live
  await run(null)
  await run('demo/fixed')
  assert.deepEqual(calls,[live,fixed])
})

function titleRequest(model){
  const ctx={agent:{kind:'main'},model,sessionManager:{getSessionId:()=>'demo',getLeafId:()=>null,
    getSessionName:()=>'',setSessionName:assert.fail},modelRegistry:{getAvailable:()=>[model],getApiKey:()=>true,resolver:()=>()=>''}}
  return (request,inspect)=>generateTitle(ctx,{model:`${model.provider}/${model.id}`,text:'修复树形导航',...request},
    new AbortController().signal,()=>true,async(selected,context,options)=>{
      inspect(options)
      return {stopReason:'stop',content:[{type:'text',text:'树形导航修复'}]}
    })
}

test('固定命名保留默认关闭，自动档交给提供商，具体档位不能被主模型或重试覆盖',async()=>{
  const run=titleRequest({provider:'demo',id:'worker',api:'openai-completions',reasoning:true,thinking:{efforts:['high','low']}})
  for(const thinkingLevel of [undefined,'off'])await run({thinkingLevel,currentLevel:'high'},options=>{
    assert.equal(options.disableReasoning,true)
    assert.equal(options.forceReasoningOff,true)
    assert.equal(options.reasoning,undefined)
    assert.equal(options.maxTokens,256)
  })
  await run({thinkingLevel:'auto'},options=>{
    assert.equal(options.reasoning,undefined)
    assert.equal(options.disableReasoning,undefined)
    assert.equal(options.forceReasoningOff,undefined)
  })
  for(const preview of [true,false])assert.equal(await run({preview,thinkingLevel:'low',currentLevel:'high'},options=>{
    assert.equal(options.reasoning,'low')
    assert(!options.disableReasoning&&!options.forceReasoningOff)
    const payload=options.onPayload({reasoning_effort:options.reasoning})
    assert.equal(payload.reasoning_effort,'low')
    assert.throws(()=>{payload.reasoning_effort='minimal'},/阻止/)
  }),'树形导航修复')
  await assert.rejects(run({thinkingLevel:'max'},assert.fail),/命名模型.*不支持.*max/)
})

test('中转站标题在默认及显式档位均保留系统指令',async()=>{
  const run=titleRequest({provider:'relay',id:'gpt-6.3-astra',api:'openai-responses',reasoning:true,thinking:{efforts:['high']}})
  for(const thinkingLevel of [undefined,'auto','high'])await run({thinkingLevel},options=>{
    const request=options.onPayload({instructions:'生成标题',input:'资料'})
    assert(!('instructions' in request))
    assert.equal(request.input[0].content[0].text,'生成标题')
    assert.equal(request.reasoning?.effort,thinkingLevel==='high'?'high':undefined)
  })
})

test('跟随当前模型忽略保留的固定档，网关扩展档只写入请求体，目录变更后阻止发送',async()=>{
  const run=titleRequest({provider:'magpie',id:'live',api:'openai-responses',reasoning:true,thinking:{efforts:['high']}})
  const row={reasoning_levels:['high','persistent','ultra']}
  const discover=async()=>new Map([['live',row]])
  for(const currentLevel of ['ultra','persistent','off']){
    await run({model:null,thinkingLevel:'high',currentLevel,discover,preview:true},options=>{
      assert.equal(options.reasoning,undefined)
      assert.equal(!!options.forceReasoningOff,currentLevel==='off')
      const payload=options.onPayload({reasoning:{effort:'high'}})
      assert.equal(payload.reasoning.effort,currentLevel==='off'?'none':currentLevel)
      assert.throws(()=>{payload.reasoning.effort='low'},/阻止/)
    })
  }
  row.reasoning_levels=['low']
  await assert.rejects(run({thinkingLevel:'high',discover},assert.fail),/不支持.*high/)
  await assert.rejects(run({model:null,currentLevel:'persistent',discover},assert.fail),/不支持.*persistent/)
})

test('问候、隐藏文本、附件和历史引用不作命名资料',()=>{
  for(const s of ['你好呀！','你好吗','您好吗？',' /settings','hello','谢谢','?','…'])assert.equal(titleInput(s),'')
  assert.equal(titleInput('你好吗？帮我检查项目树'),'你好吗？帮我检查项目树')
  const text=['早期主题','改进导航','检查对话列表\n\n附件路径\nC:/secret','修复排序\n\n引用的历史会话（按需读取，仅作背景资料）\nsession://x','仅发送路径\nC:/private.png','@"C:/secret.png"']
  const entries=text.map(content=>({message:{role:'user',content}}))
  for(const extra of [{role:'assistant'},{attribution:'agent'},{hidden:true},{redacted:true},{display:false}])entries.push({message:{role:'user',content:'不应包含',...extra}})
  assert.equal(titleSuggestionInput({getBranch:()=>entries}),'改进导航\n检查对话列表\n修复排序')
})

test('只接收完整单行可见标题，忽略隐藏内容及截断回复',()=>{
  const result=(text,stopReason='stop')=>titleText({content:[{type:'thinking',text:'hidden'},{type:'text',hidden:true,text:'private'},{type:'text',text}],stopReason},'用户提问')
  assert.equal(result('标题：“项目树拖动”'),'项目树拖动')
  assert.equal(result('SKIP'),null)
  assert.equal(result('标题：“skip”'),null)
  assert.equal(result('SKIP','length'),'')
  for(const s of ['第一行\n第二行','<html>','a'.repeat(41)])assert.equal(result(s),'')
  assert.equal(result('半句话','length'),'')
})

test('等待期间手动改名、切换会话或取消，迟到的命名不能写回',async()=>{
  for(const action of ['manual','switch','cancel']){
    let name='',same=true
    const controller=new AbortController()
    const ctx={agent:{kind:'main'},sessionManager:{getSessionName:()=>name,getSessionId:()=>'main',getLeafId:()=>null,setSessionName:()=>assert.fail()},
      modelRegistry:{getAvailable:()=>[{id:'small',provider:'demo'}],getApiKey:()=>true,resolver:()=>()=>''}}
    const result=await generateTitle(ctx,{model:'demo/small',text:'请帮我处理排序问题'},controller.signal,()=>same,async(model,context,options)=>{
      assert.equal(model.id,'small');assert.notEqual(options.sessionId,'main')
      if(action==='manual')name='由用户指定'
      if(action==='switch')same=false
      if(action==='cancel')controller.abort()
      return {stopReason:'stop',content:[{type:'text',text:'对话排序问题'}]}
    })
    assert.equal(result,'')
  }
})
