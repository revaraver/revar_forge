'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const {composerEffort,composerModel,pickChatModel} = require('../src/newChatModel.mjs')
const {effortSelectors} = require('../src/modelCatalog.mjs')
const scopes = require('./scopes.cjs')
const globalModel = {provider:'vendor',id:'group/normal'}
const projectModel = {provider:'other',id:'group/normal'}
const manual = {provider:'vendor',id:'group/manual'}
const empty = () => ({offline:true,store:{state:{},messages:[]}})

test('未连接的空对话显示生效的默认模型，未配置则交给 OMP，旧历史和运行中对话不套用新默认',()=>{
  const config={model:globalModel}, entry=empty()
  assert.equal(composerModel(entry,{}),undefined)
  assert.equal(composerModel(entry,null),undefined)
  assert.deepEqual(composerModel(entry,config),globalModel)
  entry.store.messages.push({role:'user'})
  assert.equal(composerModel(entry,config),undefined)
  entry.store.state.model=manual
  assert.deepEqual(composerModel(entry,config),manual)
  entry.offline=false
  assert.deepEqual(composerModel(entry,config),manual)
})

test('只列 OMP 目录中该路由的档位，支持 CLI 和会话目录两种形式',()=>{
  const levels=['low','medium','high','xhigh','max']
  for (const thinking of [levels,{mode:'effort',efforts:levels}]) {
    assert.deepEqual(effortSelectors({reasoning:true,thinking}),['auto','off',...levels])
  }
  assert.deepEqual(effortSelectors({reasoning:true,thinking:['high','high']}),['auto','off','high'])
  assert.deepEqual(effortSelectors({reasoning:false,thinking:levels}),[])
  assert.deepEqual(effortSelectors(null),[])
})

test('空对话显示默认强度，手选、显式自动和历史记录优先',()=>{
  const entry=empty(), config={thinkingLevel:'max'}
  assert.equal(composerEffort(entry,{}),undefined)
  assert.equal(composerEffort(entry,config),'max')
  entry.store.messages.push({role:'user'})
  assert.equal(composerEffort(entry,config),undefined)
  entry.store.state.thinkingLevel='low'
  assert.equal(composerEffort(entry,config),'low')
  entry.store.state.configuredThinkingLevel='auto'
  assert.equal(composerEffort(entry,config),'auto')
  entry.offline=false
  assert.equal(composerEffort(entry,config),'auto')
})

test('只有本会话的单条空日志才可使用新对话的默认强度',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-effort-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const file=path.join(dir,'empty.jsonl')
  fs.writeFileSync(file,JSON.stringify({type:'session',id:'one',title:'已命名'})+'\n')
  assert.equal(scopes.isEmptyJournal(file,'one'),true)
  assert.equal(scopes.isEmptyJournal(file,'two'),false)
  fs.appendFileSync(file,JSON.stringify({type:'thinking_level_change',thinkingLevel:'low'})+'\n')
  assert.equal(scopes.isEmptyJournal(file,'one'),false)
  assert.equal(scopes.isEmptyJournal(null,'one'),false)
})

test('手选仅切换当前会话，不读取或更新旧版跨会话偏好',async t=>{
  const calls=[]
  const prior=Object.getOwnPropertyDescriptor(globalThis,'localStorage')
  Object.defineProperty(globalThis,'localStorage',{configurable:true,get(){throw Error('不应访问上次手选记录')}})
  t.after(()=>{if(prior)Object.defineProperty(globalThis,'localStorage',prior);else delete globalThis.localStorage})
  await pickChatModel(async(type,args)=>{calls.push([type,args]);return manual},manual)
  assert.deepEqual(calls,[['set_model',{provider:manual.provider,modelId:manual.id}]])
  assert.deepEqual(composerModel(empty(),{model:globalModel}),globalModel)
  assert.equal(composerModel(empty(),{}),undefined)
  await assert.rejects(pickChatModel(async()=>{throw Error('模型不可用')},manual),/不可用/)
  await assert.rejects(pickChatModel(async()=>projectModel,globalModel),/不一致/)
})

test('默认路由采用 OMP 的 default 角色，与 Fuse 的 task 角色共存，不强制改写恢复模型',t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-model-overlay-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const args=scopes.args({model:globalModel,fuseTaskModel:'other/group/worker',task:{maxConcurrency:2}},dataDir)
  assert(!args.includes('--model'))
  assert(args.includes('--config'))
  const overlay=JSON.parse(fs.readFileSync(args[args.indexOf('--config')+1],'utf8'))
  assert.deepEqual(overlay.modelRoles,{default:'vendor/group/normal',task:'other/group/worker'})
  assert.deepEqual(overlay.task,{maxConcurrency:2})
  assert(!scopes.args({},dataDir).includes('--config'))
})

test('固定压缩模型仅改变本地摘要策略，跟随、继承和原生模型角色彼此独立',t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-summary-model-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const api=scopes({dataDir,broadcast(){}}),id='one'
  const config=()=>scopes.resolve({id,cwd:dataDir,dataDir})
  const set=compactionModel=>api.scopeUpdate({scope:'session',id,patch:{compactionModel}})
  api.scopeUpdate({scope:'global',patch:{compactionModel:'vendor/group/summary',subagentModel:'other/worker',compaction:{thresholdTokens:24000}}})
  const overlay=()=>{
    const args=scopes.args(config(),dataDir)
    return JSON.parse(fs.readFileSync(args[args.indexOf('--config')+1],'utf8'))
  }
  assert.deepEqual(overlay(),{compaction:{thresholdTokens:24000,methodOrder:['soft']}})
  set('parent')
  assert.deepEqual(overlay(),{compaction:{thresholdTokens:24000}})
  for(const bad of ['@smol','vendor/','vendor/invalid id',{}])assert.throws(()=>set(bad),/compactionModel/)
  assert.equal(config().compactionModel,'parent')
  set(null)
  assert.equal(config().compactionModel,'vendor/group/summary')
  assert.equal(config().subagentModel,'other/worker')
})
test('各辅助模型只在固定路由上应用独立强度，继承上层或沿用父模型不污染主会话',t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-route-effort-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const api=scopes({dataDir,broadcast(){}}),target={id:'one',cwd:dataDir}
  const save=(scope,patch)=>api.scopeUpdate({...target,scope,patch})
  const levels=()=>{
    const config=scopes.resolve({...target,dataDir})
    return [config.thinkingLevel,config.subagentThinkingLevel,config.compactionThinkingLevel]
  }
  save('global',{thinkingLevel:'high',subagentModel:'a/child',subagentThinkingLevel:'low',compactionModel:'b/summary',compactionThinkingLevel:'off'})
  save('project',{compactionThinkingLevel:'medium',subagentModel:'parent'})
  assert.deepEqual(levels(),['high',undefined,'medium'])
  save('session',{compactionModel:'parent',subagentModel:'a/child',subagentThinkingLevel:'auto'})
  assert.deepEqual(levels(),['high','auto',undefined])
  for(const key of ['subagentThinkingLevel','compactionThinkingLevel'])assert.throws(()=>save('session',{[key]:'invalid'}),/配置值无效/)
  save('session',{compactionModel:null,subagentThinkingLevel:null,subagentModel:null})
  save('project',{compactionThinkingLevel:null,subagentModel:null})
  assert.deepEqual(levels(),['high','low','off'])
})
test('全局、父项目、子项目和会话默认路由逐层覆盖，可重新打开和恢复继承',t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-default-model-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const api=scopes({dataDir,broadcast(){}})
  const parent=api.projectEdit({action:'create',name:'父项目'}).projectId
  const child=api.projectEdit({action:'create',parentId:parent,name:'子项目'}).projectId
  const target={id:'one',cwd:dataDir}
  api.projectEdit({action:'assign',projectId:child,id:target.id})
  const read=()=>scopes.resolve({...target,dataDir}).model
  const save=(scope,model,projectId)=>api.scopeUpdate({...target,scope,projectId,patch:{model}})
  save('global',globalModel)
  assert.deepEqual(read(),globalModel)
  save('project',projectModel,parent)
  assert.deepEqual(read(),projectModel)
  save('project',manual,child)
  assert.deepEqual(read(),manual)
  save('session',globalModel)
  assert.deepEqual(read(),globalModel)
  save('session',null)
  assert.deepEqual(read(),manual)
  save('project',null,child)
  assert.deepEqual(read(),projectModel)
  save('project',null,parent)
  assert.deepEqual(read(),globalModel)
  save('global',null)
  assert.equal(read(),undefined)
})
