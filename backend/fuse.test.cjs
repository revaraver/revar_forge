'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {createFuse,defaults}=require('./fuse.cjs')

function fixture(t){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-fuse-test-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const commands=[],reports=[]
  function boot(gate){
    const root={id:'root',sid:'root',cwd:dataDir,recovery:{busy:false},jobs:{report:items=>reports.push(items)}}
    const workers=new Map([[root.id,root]])
    const fuse=createFuse({dataDir,workers,owners:workers,broadcast(){},async connect({id}){
      if(gate)await gate
      const w={id,sid:id,cwd:dataDir,recovery:{busy:false},live:new Set(),events:[],emit:f=>w.events.push(f),
        jobs:{fuseActivity:async()=>({running:0,idle:true})},send:async cmd=>{
        if(cmd.type==='get_state')return {model:w.model,configuredThinkingLevel:w.level,thinkingLevel:w.level==='auto'?'medium':w.level}
        if(cmd.type==='get_subagents')return {subagents:[...w.live].map(id=>({id,status:'running'}))}
        if(cmd.type==='cancel_subagent'){commands.push(cmd);return {cancelled:w.live.delete(cmd.subagentId)}}
        return {}
      },rpc:async cmd=>{
        commands.push(cmd)
        if(cmd.type==='set_model')w.model={provider:cmd.provider,id:cmd.modelId}
        if(cmd.type==='set_thinking_level')w.level=cmd.level
        if(cmd.type==='prompt')w.busy=true
        if(cmd.type==='abort')w.busy=false
      }}
      workers.set(id,w);fuse.attach(w)
    }})
    fuse.attach(root)
    const control=(action,options)=>fuse.api.fuseControl({id:root.id,action,...options})
    const groups=()=>fuse.api.fuseState({id:root.id}).groups
    return {control,groups,fuse,root,workers}
  }
  const instance=boot()
  const save=config=>instance.fuse.api.fuseSettings({scope:'global',save:{...defaults,enabled:true,...config}})
  save({})
  return {...instance,boot,commands,reports,save}
}
const task={name:'check',task:'verify once',delivery:'report'}
const tick=()=>new Promise(resolve=>setImmediate(resolve))

test('普通子代理按派发会话取最新模型，显式沿用父模型可覆盖上层固定值，Fuse 独立',async t=>{
  const {root,save}=fixture(t)
  const api=require('./scopes.cjs')({dataDir:root.cwd,broadcast(){}})
  const parent=api.projectEdit({action:'create',name:'项目'}).projectId
  const child=api.projectEdit({action:'create',name:'子项目',parentId:parent}).projectId
  api.projectEdit({action:'assign',id:root.sid,projectId:child})
  const set=(scope,subagentModel)=>api.scopeUpdate({scope,id:root.sid,patch:{subagentModel}})
  const spawn=()=>root.fuseRequest({action:'policy',forSpawn:true})
  save({enabled:false})
  assert.equal((await spawn()).subagentModel,'parent')
  api.scopeUpdate({scope:'global',patch:{subagentModel:'demo/group/global',subagentThinkingLevel:'high'}})
  assert.equal((await spawn()).subagentModel,'demo/group/global')
  assert.equal((await spawn()).subagentThinkingLevel,'high')
  api.scopeUpdate({scope:'project',projectId:parent,patch:{subagentModel:'demo/group/project'}})
  assert.equal((await spawn()).subagentModel,'demo/group/project')
  assert.equal((await spawn()).subagentThinkingLevel,'high')
  api.scopeUpdate({scope:'session',id:root.sid,patch:{subagentThinkingLevel:'low'}})
  assert.equal((await spawn()).subagentThinkingLevel,'low')
  set('session','parent')
  assert.equal((await spawn()).subagentModel,'parent')
  assert.equal((await spawn()).subagentThinkingLevel,undefined)
  api.scopeUpdate({scope:'session',id:root.sid,patch:{subagentModel:null,subagentThinkingLevel:null}})
  assert.equal((await spawn()).subagentThinkingLevel,'high')
  for(const invalid of ['@default','@smol','provider/',{},'demo/invalid route'])assert.throws(()=>set('session',invalid),/subagentModel/)
  assert.equal((await spawn()).subagentModel,'demo/group/project')
  save({worker:{...defaults.worker,model:{provider:'demo',id:'fuse'}}})
  assert.equal((await spawn()).workerModel,'demo/fuse')
  assert.equal((await spawn()).subagentModel,undefined)
  assert.equal((await spawn()).subagentThinkingLevel,undefined)
})

test('Fuse 项目和会话只覆盖指定字段，保留旧版整层设置，按实际派单配置逐级继承',async t=>{
  const {root,save,fuse,boot}=fixture(t)
  const settings=fuse.api.fuseSettings
  const project={scope:'project',cwd:root.cwd},session={scope:'session',id:root.id}
  const high={provider:'demo',id:'high'},low={provider:'demo',id:'low'}
  save({tiers:{high,low},budget:30,captain:{...defaults.captain,tier:'high',level:'high'}})
  const projectConfig={...settings(project).config,enabled:false,captain:{...defaults.captain,tier:'low'}}
  settings({...project,save:projectConfig,overrides:['enabled','captain.model']})
  assert.equal(settings(session).source,'project')
  assert.equal(settings(session).config.enabled,false)
  assert.equal(settings(session).config.captain.level,'high')
  const child={...settings(session).config,budget:0,captain:{...defaults.captain,level:'minimal'}}
  settings({...session,save:child,overrides:['budget','captain.level']})
  save({budget:40,strategy:'direct',captain:{...defaults.captain,autonomy:'manage',tier:'high'}})
  const live=boot().fuse.config(root)
  assert.equal(live.budget,0)
  assert.equal(live.enabled,false)
  assert.equal(live.strategy,'direct')
  assert.deepEqual(live.captain.model,low)
  assert.equal(live.captain.autonomy,'manage')
  assert.equal(live.captain.level,'minimal')
  assert.equal(settings(session).parent.budget,40)
  assert.deepEqual(settings(session).overrides,['budget','captain.level'])
  assert.throws(()=>settings({...session,save:child,overrides:['captain.tier']}),/未知/)
  assert.throws(()=>save({tiers:{high}}),/引用/)
  settings({...session,save:child,overrides:['captain.model']})
  assert.equal(fuse.config(root).captain.model,null)
  assert.equal(fuse.config(root).budget,40)
  settings({...session,save:child,overrides:[]})
  assert.equal(settings(session).overridden,false)
  assert.deepEqual(fuse.config(root).captain.model,low)
  settings({...project,save:{...defaults,enabled:true}})
  save({budget:99,enabled:false,strategy:'solo'})
  assert.deepEqual(boot().fuse.api.fuseSettings(session).config,{...defaults,enabled:true})
  settings({...project,save:null})
  assert.equal(settings(session).source,'global')
  assert.equal(fuse.config(root).budget,99)
})

test('全局两档模型动态解析，项目和会话只保存引用，独立配置不扩充授权',async t=>{
  const {root,save,fuse,boot}=fixture(t)
  const high={provider:'demo',id:'group/astra'},low={provider:'demo',id:'go/flash'}
  const linked={captain:{...defaults.captain,tier:'high'},worker:{...defaults.worker,tier:'low'}}
  save({...linked,tiers:{high,low}})
  const settings=fuse.api.fuseSettings
  const session={scope:'session',id:root.id}
  settings({...session,save:{...settings(session).config,tiers:{high:low},budget:10}})
  assert.equal(fuse.config(root).captain.model.id,high.id)
  assert.deepEqual(fuse.config(root).pool,[high,low])
  const next={...low,id:'go/new'}
  save({...linked,tiers:{high,low:next}})
  const policy=await root.fuseRequest({action:'policy'})
  assert.equal(policy.workerModel,'demo/go/new')
  assert.deepEqual(policy.pool,['demo/group/astra','demo/go/new'])
  assert.equal(boot().fuse.config(root).budget,10)
  assert.throws(()=>save({tiers:{high}}),/引用/)
  assert.throws(()=>settings({scope:'global',save:null}),/引用/)
  assert.throws(()=>save({worker:{...defaults.worker,tier:'unknown'}}),/档位/)
  settings({...session,save:{...defaults,enabled:true}})
  assert.deepEqual(fuse.config(root).pool,[])
  settings({...session,save:null})
  assert.deepEqual(fuse.config(root).worker.model,next)
})

test('空角色预设与固定执行权限组合下，失败不启动指挥官，按授权调整后只派一次',async t=>{
  const {root,workers,commands}=fixture(t)
  const plan={context:'local',tasks:['Reader','View'].map(name=>({name,task:'verify',solutionSpace:'one',role:'核对',rolePrompt:'仅核对',preset:'',autonomy:'implement'}))}
  const request={action:'dispatch',...task,delivery:'workers',plan}
  await assert.rejects(root.fuseRequest({...request,autonomy:'manage',extraWorkers:1,level:'二级'}),/autonomy 只允许 execute/)
  await assert.rejects(root.fuseRequest({...request,level:'二级'}),/请省略 level/)
  assert.equal(workers.size,1)
  const receipt=await root.fuseRequest(request)
  assert.equal((await root.fuseRequest(request)).ticket,receipt.ticket)
  assert.equal(commands.filter(c=>c.type==='prompt').length,1)
  assert.equal(commands.find(c=>c.type==='set_thinking_level').level,'auto')
})

test('角色按单生成，预设只应用于选中成员，恢复沿用原指令并遵守当前上限',async t=>{
  const {root,workers,groups,save,control}=fixture(t)
  const captain={...defaults.captain,autonomy:'lead'},worker={...defaults.worker,autonomy:'own'}
  const roles=[{name:'审查',prompt:'只读检查'}]
  assert.throws(()=>save({roles:[...roles,...roles]}),/重复/)
  assert.throws(()=>save({roles:[{name:'A',prompt:' '}]}),/有效/)
  assert.throws(()=>save({captain:{...captain,autonomy:'unlimited'}}),/自主程度/)
  save({captain,worker,roles})
  const policy=await root.fuseRequest({action:'policy'})
  assert.deepEqual(policy.presets,['审查']);assert(!JSON.stringify(policy).includes('只读检查'))
  const leaf={name:'Check',task:'verify',solutionSpace:'one'}
  const input={action:'dispatch',...task,delivery:'workers',preset:'审查',role:'质量主管',rolePrompt:'核实两项证据',autonomy:'manage',extraWorkers:1,
    plan:{context:'local',tasks:[{...leaf,role:'校对',rolePrompt:'检查边界',autonomy:'strict'}]}}
  await assert.rejects(root.fuseRequest({...input,preset:'未知'}),/不存在/)
  const receipt=await root.fuseRequest(input),w=workers.get(receipt.id)
  const [owner]=await root.fuseRequest({action:'list'})
  assert.equal(owner.role,'质量主管')
  assert(!JSON.stringify(owner).includes('核实两项证据'))
  const result=await w.fuseRequest({action:'authorizeBatch',call:'test',batch:{context:'local',tasks:[leaf]}})
  assert.match(result.tasks[0].task,/校对\n检查边界\n严格执行/)
  assert(!result.tasks[0].task.includes('只读检查'))
  assert.equal((await w.fuseRequest({action:'policy'})).profile.prompt,'只读检查\n核实两项证据')
  await control('stopAll');save({roles:[]});await control('resume',{captainId:receipt.id})
  const updated=await w.fuseRequest({action:'policy'})
  assert.equal(updated.profile.autonomy,'execute');assert.equal(updated.profile.role,'质量主管')
  assert.equal(groups()[0].profile.prompt,'只读检查\n核实两项证据')
  await assert.rejects(root.fuseRequest({...input,preset:undefined,name:'New'}),/自主程度/)
})

test('二级增派需要逐单授权，管理型仅限 scout，负责型可用 task，额度按名字累计',async t=>{
  const {root,workers,save,groups}=fixture(t)
  save({captain:{...defaults.captain,autonomy:'lead'}})
  const dispatch=(name,autonomy,extraWorkers)=>root.fuseRequest({action:'dispatch',...task,delivery:'workers',name,autonomy,extraWorkers,plan:{context:'C',tasks:[{name:'Fixed',task:'file A',solutionSpace:'one'}]}})
  const member=(name,agent='task')=>({name,task:'read A',solutionSpace:'one',agent})
  const send=(id,call,item)=>workers.get(id).fuseRequest({action:'authorizeBatch',call,batch:{context:'C',tasks:[item]}})
  await assert.rejects(dispatch('A','execute',1),/增派/)
  const a=await dispatch('A','manage',1),b=await dispatch('B','lead',1),c=await dispatch('C','lead',0)
  await assert.rejects(send(c.id,'empty',member('Else')),/不符/)
  await assert.rejects(send(a.id,'wrong',member('Fix')),/只读/)
  await send(a.id,'first',member('Check','scout'))
  await assert.rejects(send(a.id,'more',member('Second','scout')),/不符/)
  await assert.rejects(send(a.id,'swap',member('Check')),/不符/)
  await send(b.id,'fix',member('Fix'))
  assert.equal(groups()[1].extras[0].agent,'task')
  save({})
  await assert.rejects(send(b.id,'again',member('Fix')),/不允许/)
})

test('三级启动和复用均复核最新权限，指定只读人员不允许改为执行人员',async t=>{
  const {root,workers,save,fuse,control}=fixture(t)
  save({worker:{...defaults.worker,autonomy:'own'}})
  const member={name:'Dev',task:'only A',solutionSpace:'one'}
  const scout={...member,name:'Audit',agent:'scout'}
  const plan={context:'C',tasks:[{...member,autonomy:'own'},scout]}
  const w=workers.get((await root.fuseRequest({action:'dispatch',...task,delivery:'workers',plan})).id)
  const batch=(call,...tasks)=>w.fuseRequest({action:'authorizeBatch',call,batch:{context:'C',tasks}})
  await assert.rejects(batch('changed',{...scout,agent:'task'}),/不符/)
  await batch('one',member,scout)
  await w.fuseRequest({action:'reserve',call:'one',index:0})
  fuse.observe(w,{type:'subagent_lifecycle',id:'Dev',status:'completed'})
  await batch('two',member)
  save({})
  await assert.rejects(w.fuseRequest({action:'reserve',call:'two',index:0}),/自主程度/)
  await assert.rejects(w.fuseRequest({action:'reuseWorker',subagentId:'Dev',call:'again'}),/自主程度/)
  const manual=workers.get((await control('dispatch',{...task,name:'Manual'})).id)
  assert.equal((await manual.fuseRequest({action:'policy'})).profile,undefined)
})

test('一级模型明确职责，拒绝替换任务、额外代理、重放与超额派单',async t=>{
  const {root,workers,fuse,groups}=fixture(t)
  const dispatch=plan=>root.fuseRequest({action:'dispatch',...task,delivery:'workers',plan})
  const item={name:'Fix',task:'only file A',solutionSpace:'one fix'}
  const plan={context:'no tests',tasks:[item]}
  await assert.rejects(dispatch(),/明确/)
  await assert.rejects(dispatch({...plan,tasks:[item,item]}),/重复/)
  const w=workers.get((await dispatch(plan)).id)
  const authorize=batch=>w.fuseRequest({action:'authorizeBatch',batch,call:'x'})
  await assert.rejects(authorize({...plan,tasks:[{...item,task:'all files'}]}),/不符/)
  await assert.rejects(authorize({...plan,tasks:[{...item,agent:'extra'}]}),/不符/)
  await authorize({...plan,tasks:[{...item,agent:'task'}]})
  await assert.rejects(authorize(plan),/待派/)
  const reserve=index=>w.fuseRequest({action:'reserve',index,call:'x'})
  await assert.rejects(reserve(1),/授权/)
  await reserve(0);await assert.rejects(reserve(0),/授权/)
  await finish(fuse,w,'已处理')
  assert.equal(groups()[0].status,'failed')
  assert.match(groups()[0].error,/Fix/)
})

test('二级分批、引导、停止、同名纠偏和继续派发，一级停止后可恢复原会话',async t=>{
  const {root,save,workers,fuse,groups,reports}=fixture(t)
  save({maxPerCaptain:1})
  const one={name:'Fix',task:'file A',solutionSpace:'one'},two={...one,name:'Check',task:'verify A'}
  const plan={context:'project',tasks:[one,two]}
  const first=await root.fuseRequest({action:'dispatch',...task,delivery:'workers',plan}),w=workers.get(first.id)
  const authorize=(call,...tasks)=>w.fuseRequest({action:'authorizeBatch',call,batch:{context:plan.context,tasks}})
  const spawn=call=>w.fuseRequest({action:'reserve',index:0,call})
  const status=(id,status)=>fuse.observe(w,{type:'subagent_lifecycle',subagentId:id,status})
  await assert.rejects(authorize('tooMany',one,two),/分批/)
  await authorize('a',one);await spawn('a');w.live.add('Fix');status('Fix','running')
  await assert.rejects(authorize('dup',one),/并发|同名/)
  assert.deepEqual((await w.fuseRequest({action:'workerStatus'})).running,['Fix'])
  await assert.rejects(w.fuseRequest({action:'steerWorker',subagentId:'Else',message:'no'}),/本组没有/)
  await w.fuseRequest({action:'steerWorker',subagentId:'Fix',message:'fix typo'})
  await w.fuseRequest({action:'cancelWorker',subagentId:'Fix'})
  assert.equal(groups()[0].workers[0].status,'aborted')
  await authorize('b',{...one,task:one.task+'\nfix typo'});await spawn('b')
  status('Fix','running');status('Fix','completed')
  await authorize('c',two);await spawn('c');status('Check','completed')
  await finish(fuse,w);assert.equal(reports[0][0].status,'completed')
  assert.equal(groups()[0].workers.length,2)
  const again=await root.fuseRequest({action:'dispatch',...task,delivery:'workers',task:'another',plan})
  await root.fuseRequest({action:'stop',name:task.name})
  const resumed=await root.fuseRequest({action:'resume',name:task.name})
  assert.equal(first.id,resumed.id);assert.notEqual(again.ticket,resumed.ticket)
  assert.equal(groups().length,1);assert.equal(reports.length,1)
  assert.equal(groups()[0].workers.length,2)
  await finish(fuse,w,'没有新结果')
  assert.equal(reports.at(-1)[0].status,'failed','上轮成功不能充当新票据的交付')
})

test('续办失败释放名额，唤醒前的空窗不交卷，旧模型配置失效时拒绝续办',async t=>{
  const {root,save,workers,fuse,groups,reports}=fixture(t)
  const plan={context:'project',tasks:[{name:'Fix',task:'only A',solutionSpace:'one'}]}
  const w=workers.get((await root.fuseRequest({action:'dispatch',...task,delivery:'workers',plan})).id)
  const status=status=>fuse.observe(w,{type:'subagent_lifecycle',id:'Fix',status})
  status('aborted')
  const resume={action:'reuseWorker',subagentId:'Fix',call:'retry'}
  await assert.rejects(w.fuseRequest({...resume,subagentId:'Other'}),/本组/)
  save({worker:{model:{provider:'local',id:'new'},level:'auto'}})
  await assert.rejects(w.fuseRequest(resume),/模型/)
  save({maxPerCaptain:1});await w.fuseRequest(resume)
  await w.fuseRequest({...resume,action:'reuseFailed'})
  assert.equal(groups()[0].workers[0].status,'aborted')
  await w.fuseRequest({...resume,call:'retryAgain'})
  await finish(fuse,w,'等待');assert.equal(reports.length,0)
  status('started');w.live.add('Fix');await tick();assert.equal(reports.length,0)
  fuse.observe(w,{type:'agent_start'});w.live.clear();status('completed')
  await finish(fuse,w,'完成');assert.equal(reports[0][0].status,'completed')
})

async function finish(fuse,w,text='完整报告'){
  w.busy=false
  fuse.observe(w,{type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text}]}})
  fuse.observe(w,{type:'session_settled'})
  await tick();await tick()
}

function withTiers(t){
  const f=fixture(t)
  const tiers={high:{provider:'local',id:'astra'},low:{provider:'local',id:'flash'}}
  const config={tiers,captain:{...defaults.captain,tier:'high',autonomy:'lead'},worker:{...defaults.worker,tier:'high',autonomy:'own'}}
  f.save(config)
  const dispatch=options=>f.root.fuseRequest({action:'dispatch',...task,plan:{context:'limited',tasks:[]},...options})
  return {...f,config,dispatch}
}

test('档位按单选择，同名改档不复用旧票，停止后恢复实际模型，禁止绕过低智限制',async t=>{
  const {dispatch,control,groups,root,fuse}=withTiers(t)
  await assert.rejects(dispatch({tier:'invalid'}),/档位/)
  await assert.rejects(dispatch({tier:'low',model:'local/astra'}),/只选/)
  await assert.rejects(dispatch({model:'local/flash',autonomy:'lead',extraWorkers:1}),/低智/)
  await assert.rejects(dispatch({delivery:undefined}),/delivery/)
  await assert.rejects(dispatch({delivery:'workers'}),/执行型三级/)
  await assert.rejects(dispatch({delivery:'report',plan:{context:'only report',tasks:[{name:'Dev',task:'write',solutionSpace:'one'}]}}),/只读 scout/)
  await assert.rejects(dispatch({tier:'low',delivery:'files',files:['a','b']}),/多个文件/)
  assert.equal(groups().length,0)
  const one=await dispatch({tier:'low'})
  assert.equal(one.model,'local/flash')
  await control('stop',{captainId:one.id})
  const resume=await control('resume',{captainId:one.id})
  assert.equal(resume.model,'local/flash')
  await control('stop',{captainId:one.id})
  const next=await dispatch({tier:'high'})
  assert.equal(next.id,one.id);assert.notEqual(next.ticket,resume.ticket)
  assert.equal(next.model,'local/astra')
  const state=fuse.api.fuseState({id:root.id})
  assert.equal(state.maxCaptains,3);assert.equal(state.maxWorkers,8)
})

test('一级指定低智三级时覆盖高智默认，二级不可篡改，低智使用严格执行',async t=>{
  const {dispatch,workers,groups}=withTiers(t)
  const item={name:'Leaf',task:'inspect',solutionSpace:'one'}
  const plan={context:'limited',tasks:[{...item,tier:'low'}]}
  const g=await dispatch({delivery:'workers',plan}),w=workers.get(g.id)
  const enqueue=call=>w.fuseRequest({action:'authorizeBatch',call,batch:{context:plan.context,tasks:[item]}})
  assert.match((await enqueue('a')).tasks[0].task,/严格执行/)
  assert.equal(groups()[0].plan.tasks[0].profile.tier,'low')
  await assert.rejects(w.fuseRequest({action:'reserve',index:0,call:'a',model:'high'}),/与一级授权不符/)
  await enqueue('b')
  assert.equal((await w.fuseRequest({action:'reserve',index:0,call:'b'})).model,'local/flash')
})

test('指定文件交付核对工单、并发、语法与回执，恢复保留已交付项，追加不继承写权限',async t=>{
  const {dispatch,root,workers,groups,control,fuse}=withTiers(t)
  const order=await dispatch({tier:'high',delivery:'files',files:['room.js','view.txt']})
  const w=workers.get(order.id),file=path.join(root.cwd,'room.js')
  const write=(ticket,content,path='room.js')=>w.fuseRequest({action:'deliver',ticket,path,content})
  await assert.rejects(dispatch({name:'Other',delivery:'files',files:['ROOM.js']}),/同一文件/)
  await assert.rejects(write('fake','ok'),/权限/)
  await assert.rejects(write(order.ticket,'bad = ;'),/语法/)
  assert(!fs.existsSync(file))
  assert.equal((await write(order.ticket,'export const a=1')).checked,'node')
  await control('stop',{captainId:order.id})
  const again=await control('resume',{captainId:order.id})
  await assert.rejects(write(order.ticket,'oops'),/权限/)
  await write(again.ticket,'checked','view.txt')
  await finish(fuse,w)
  assert.equal(groups()[0].status,'completed')
  const follow=await control('steer',{captainId:order.id,message:'核查'})
  await assert.rejects(write(follow.ticket,'oops'),/权限/)
  assert.equal(fs.readFileSync(file,'utf8'),'export const a=1')
  const missing=await dispatch({name:'Second',tier:'low',delivery:'files',files:['room.js']})
  await finish(fuse,workers.get(missing.id))
  assert.equal(groups()[1].status,'failed');assert.match(groups()[1].error,/room.js/)
})

test('二级回复后未结束的三级仍被跟踪，最后补充不覆盖原报告',async t=>{
  const {fuse,workers,groups,control,reports}=fixture(t)
  const w=workers.get((await control('dispatch',task)).id)
  w.live.add('Child')
  await finish(fuse,w)
  assert.equal(groups()[0].status,'running');assert.equal(reports.length,0)
  assert.equal(groups()[0].workers[0].id,'Child')
  fuse.observe(w,{type:'agent_start'});w.live.clear()
  fuse.observe(w,{type:'subagent_lifecycle',id:'Child',status:'completed'})
  fuse.observe(w,{type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'补充完毕'}]}})
  await finish(fuse,w,'补充完毕')
  assert.equal(reports[0][0].summary,'完整报告\n\n补充完毕')
  assert.equal(w.events.filter(f=>f.type==='forge_fuse_result').length,1)
})

test('按组核实后台作业、排队与三级，通道异常和过期查询均不得提前上报',async t=>{
  const {fuse,workers,groups,control,reports}=fixture(t)
  const w=workers.get((await control('dispatch',task)).id)
  let state={running:1,idle:true}
  w.jobs.fuseActivity=async()=>state
  await finish(fuse,w)
  assert.match(groups()[0].error,/后台任务/)
  const b=workers.get((await control('dispatch',{...task,name:'Other'})).id)
  await finish(fuse,b)
  assert.deepEqual(reports.flat().map(r=>r.name),['Other'])
  for(state of [null,{running:0,idle:false}]){
    w.onFuseJobsChanged();await tick();assert.equal(reports.length,1)
  }
  const late=Promise.withResolvers()
  state=late.promise;w.onFuseJobsChanged()
  fuse.observe(w,{type:'agent_start'});late.resolve({running:0,idle:true});await tick()
  assert.equal(reports.length,1)
  state={running:0,idle:true};await finish(fuse,w,'已确认')
  assert.equal(reports.length,2);assert.equal(reports[1][0].summary,'完整报告\n\n已确认')
  state={running:1,idle:true};await assert.rejects(control('dispatch',task),/后台任务/)
})

test('长报告及长补充原文送达，过滤整条隐藏消息、非相邻重放和累计正文',async t=>{
  const {fuse,workers,control,reports,groups}=fixture(t)
  const w=workers.get((await control('dispatch',task)).id)
  const send=(text,flags={})=>fuse.observe(w,{type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text}],...flags}})
  const first='完整'.repeat(25000),second='证据'.repeat(30000)
  send(first);send(first+'末尾');send(second);send('附录');send(second)
  for(const flags of [{hidden:true},{redacted:true},{display:false},{stopReason:'toolUse'}])send('忽略',flags)
  await finish(fuse,w,'结论')
  const expected=[first+'末尾',second,'附录','结论'].join('\n\n')
  assert.equal(groups()[0].summary.length,expected.length)
  assert.equal(reports[0][0].summary,expected)
  await control('dispatch',task);await finish(fuse,w,'附录')
  assert.equal(reports[1][0].summary,'附录')
})

test('无法核实作业的断开只标中断，不把半成品投递给一级',async t=>{
  const {fuse,workers,control,reports,groups}=fixture(t)
  const w=workers.get((await control('dispatch',task)).id)
  w.live.add('Child');await finish(fuse,w);fuse.closed(w);await tick()
  assert.equal(groups()[0].status,'interrupted');assert.equal(reports.length,0)
})

test('模型停止时区分已完成和本次取消，同名续派保留原会话',async t=>{
  const {fuse,root,workers,control,groups}=fixture(t)
  const {id}=await control('dispatch',task)
  await finish(fuse,workers.get(id))
  const stop=()=>root.fuseRequest({action:'stop',name:task.name})
  assert.deepEqual(await stop(),{name:task.name,previous:'completed',status:'completed'})
  const next=await control('dispatch',{...task,task:'next stage'})
  assert.equal(next.id,id)
  assert.deepEqual(await stop(),{name:task.name,previous:'running',status:'cancelled'})
  assert.equal(groups().length,1)
})

test('旧二级已完成仍可归档，退出后保留历史，取消归档才可同名复用',async t=>{
  const {root,workers,control,fuse,boot}=fixture(t)
  const {id,ticket}=await control('dispatch',task)
  await finish(fuse,workers.get(id),'保留的报告')
  const retire=()=>root.fuseRequest({action:'archive',name:task.name})
  assert.equal(fuse.api.fuseLinks()[0].archived,false)
  assert.deepEqual(await retire(),{name:task.name,status:'completed',archived:true})
  assert.equal((await retire()).archived,true)
  const next=boot()
  assert.equal(next.groups()[0].summary,'保留的报告')
  assert.equal(next.fuse.api.fuseLinks()[0].archived,true)
  assert.equal((await next.root.fuseRequest({action:'list'}))[0].archived,true)
  await assert.rejects(next.control('dispatch',{...task,task:'new'}),/已归档/)
  await assert.rejects(next.control('steer',{name:task.name,message:'new'}),/已归档/)
  await next.fuse.api.fuseArchive({sid:id,ticket,archived:false})
  assert.equal((await next.control('dispatch',{...task,task:'next'})).id,id)
  await assert.rejects(next.fuse.api.fuseArchive({sid:id,ticket,archived:true}),/工单已变化/)
  assert.equal(next.fuse.api.fuseLinks()[0].archived,false)
})

test('杀掉指定二级仅停止本组，保留其他运行任务，普通停止仍可续办',async t=>{
  const {root,workers,control,fuse}=fixture(t)
  const one=await control('dispatch',task),two=await control('dispatch',{...task,name:'B'})
  const first=workers.get(one.id),second=workers.get(two.id)
  first.live.add('First');second.live.add('Second')
  await assert.rejects(first.fuseRequest({action:'archive',name:'B'}),/只有一级/)
  await assert.rejects(fuse.api.fuseArchive({sid:one.id,ticket:one.ticket,archived:true}),/仍有三级/)
  assert.deepEqual(await root.fuseRequest({action:'archive',name:task.name}),{name:task.name,status:'cancelled',archived:true})
  assert.equal(first.live.size,0);assert(second.live.has('Second'))
  await assert.rejects(control('resume',{name:task.name}),/已归档/)
  assert.deepEqual(fuse.api.fuseLinks().map(g=>[g.status,g.archived]),[['cancelled',true],['running',false]])
  await control('stop',{name:'B'})
  assert.equal(fuse.api.fuseLinks()[1].archived,false)
  assert.equal((await control('resume',{name:'B'})).id,two.id)
})

test('二级仍有后台作业或归档保存失败时保留在普通列表',async t=>{
  const {root,workers,control,fuse}=fixture(t)
  const {id}=await control('dispatch',task),w=workers.get(id)
  await finish(fuse,w)
  const archive=()=>root.fuseRequest({action:'archive',name:task.name})
  w.jobs.fuseActivity=async()=>({idle:true,running:1})
  await assert.rejects(archive(),/后台任务/)
  assert.equal(fuse.api.fuseLinks()[0].archived,false)
  w.jobs.fuseActivity=async()=>({idle:true,running:0})
  fs.mkdirSync(path.join(root.cwd,'fuse-archive.json'))
  await assert.rejects(archive(),error=>!!error.code)
  assert.equal(fuse.api.fuseLinks()[0].archived,false)
})

test('二级只能取消本组实时三级，整组停止可收回已结束二级残留的三级',async t=>{
  const {fuse,root,workers,control,reports,commands,groups}=fixture(t)
  const w=workers.get((await control('dispatch',task)).id)
  const other=workers.get((await control('dispatch',{...task,name:'B'})).id)
  w.live.add('Child');other.live.add('Other')
  const stop=subagentId=>({action:'cancelWorker',subagentId})
  await assert.rejects(root.fuseRequest(stop('Child')),/所属二级/)
  await assert.rejects(w.fuseRequest(stop('Other')),/本组没有/)
  assert.equal((await w.fuseRequest(stop('Child'))).cancelled,true)
  assert.equal(other.live.size,1)
  await finish(fuse,w)
  w.live.add('Old');await control('stopAll')
  assert.equal(other.live.size+w.live.size,0)
  assert.equal(groups()[1].status,'cancelled');assert.equal(reports.length,1)
  assert.deepEqual(commands.filter(c=>c.subagentId).map(c=>c.subagentId).sort(),['Child','Old','Other'])
})

test('停止等 OMP 实时注销，忽略同时来的完成消息与迟到上报',async t=>{
  const {fuse,control,groups,workers,reports}=fixture(t)
  const w=workers.get((await control('dispatch',task)).id)
  w.live.add('Child')
  const send=w.send
  let acknowledged=false
  w.send=async cmd=>{
    if(cmd.type!=='cancel_subagent')return send(cmd)
    acknowledged=true
    setImmediate(()=>w.live.clear())
    return {cancelled:true}
  }
  const done=control('stop',{name:task.name})
  await tick();assert(acknowledged);assert(w.fuseQuiet)
  await finish(fuse,w);await done
  assert.equal(w.live.size,0);assert.equal(groups()[0].status,'cancelled');assert.equal(reports.length,0)
})

test('上报失败后重试，重启重派仍保留旧票据，确认过的报告不重发',async t=>{
  const {fuse,control,groups,root,workers,boot,reports}=fixture(t)
  const first=await control('dispatch',task),w=workers.get(first.id)
  root.jobs.report=async()=>{throw Error('offline')}
  await finish(fuse,w)
  assert.equal(groups()[0].delivery,'failed')
  const second=await control('dispatch',{...task,task:'new'})
  await finish(fuse,w,'第二份')
  fuse.closed(root);root.closing=true
  const after=boot();await tick();await tick()
  assert.deepEqual(reports.flat().map(r=>r.ticket),[first.ticket,second.ticket])
  assert.equal(after.groups()[0].delivery,'accepted')
  boot();await tick();await tick();assert.equal(reports.flat().length,2)
})

test('根会话通道暂不可用后自动恢复，未进入历史前不会标记已送达',async t=>{
  const {fuse,control,root,workers,groups}=fixture(t)
  const w=workers.get((await control('dispatch',task)).id)
  let attempts=0
  const sent=Promise.withResolvers()
  root.jobs.report=async()=>{if(++attempts===1)return {pending:true};sent.resolve();return {pending:false}}
  await finish(fuse,w);assert.equal(groups()[0].delivery,'queued')
  const timer=setTimeout(()=>sent.reject(Error('timeout')),3000)
  try{await sent.promise;await tick();assert.equal(groups()[0].delivery,'accepted')}finally{clearTimeout(timer)}
})

test('有其他二级和一级工作时仍单次上报，后到的上报不会遗失',async t=>{
  const {control,workers,root,groups,fuse}=fixture(t)
  root.busy=true
  const pending=Promise.withResolvers(), delivered=[]
  root.jobs.report=items=>{delivered.push(items.map(item=>item.name));return pending.promise}
  for(const name of ['A','B'])await control('dispatch',{...task,name})
  for(const g of groups()){
    const worker=workers.get(g.sid)
    fuse.observe(worker,{type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'done'}]}})
    fuse.observe(worker,{type:'session_settled'})
    await tick();await tick()
    assert.deepEqual(delivered,[['A']])
  }
  pending.resolve(true);await tick();await tick()
  assert.deepEqual(delivered,[['A'],['B']]);assert(groups().every(g=>g.delivery==='accepted'))
  root.busy=false;fuse.observe(root,{type:'session_settled'});await tick()
  assert.equal(delivered.length,2)
})

test('重派后无 started 事件的三级按实时进度计入，不重复计数或复活已完成项',async t=>{
  const {control,groups,workers,fuse}=fixture(t)
  const {counts,mergeWorkers}=await import('../src/agentStatus.mjs')
  const receipt=await control('dispatch',task), w=workers.get(receipt.id)
  const progress=()=>fuse.observe(w,{type:'subagent_progress',payload:{progress:{id:'old',status:'running'}}})
  progress();progress();assert.equal(counts(groups()).workers,1)
  fuse.observe(w,{type:'subagent_lifecycle',payload:{id:'old',status:'completed'}});progress()
  assert.equal(counts(groups()).workers,0)
  const history=Array.from({length:13},(_,i)=>({id:String(i),status:i<3?'started':i<5?undefined:'completed'}))
  const live=Array.from({length:5},(_,i)=>({id:String(i),status:'running'}))
  assert.equal(counts([{workers:history}]).workers,3)
  assert.deepEqual(counts([{workers:mergeWorkers(history,live)}]),{workers:5,total:13,captains:0,errors:0})
  assert.equal(counts([{workers:mergeWorkers(history,[])}]).workers,0)
})

test('Fuse 启动中停止不发 prompt，运行中停止只中止一次，迟到消息不唤醒一级',async t=>{
  const {boot,commands,reports}=fixture(t)
  const gate=Promise.withResolvers()
  const {control,groups,workers,fuse}=boot(gate.promise)
  const pending=control('dispatch',task)
  await control('stopAll')
  gate.resolve()
  await assert.rejects(pending,/取消/)
  assert.equal(commands.length,0)
  const [g]=groups()
  await control('resume',{captainId:g.id})
  await control('stopAll');await control('stopAll')
  const w=workers.get(g.sid)
  fuse.observe(w,{type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'late'}]}})
  fuse.observe(w,{type:'session_settled'})
  await tick()
  assert.equal(g.status,'cancelled')
  assert.equal(commands.filter(c=>c.type==='abort').length,1)
  assert.equal(reports.length,0)
})

test('Fuse 从持久化记录重新创建时只标记中断，重复派单只返回票据，显式恢复保留原任务',async t=>{
  const {control,boot,commands,workers,fuse}=fixture(t)
  const receipt=await control('dispatch',{...task,plan:{context:'test',tasks:[]}})
  fuse.observe(workers.get(receipt.id),{type:'subagent_lifecycle',id:'child',status:'running'})
  const after=boot()
  const [g]=after.groups()
  assert.equal(g.status,'interrupted');assert.equal(g.workers[0].status,'interrupted')
  const cached=await after.root.fuseRequest({action:'dispatch',...task,plan:{context:'test',tasks:[]}})
  assert.equal(cached.ticket,receipt.ticket)
  assert.equal(commands.filter(c=>c.type==='prompt').length,1)
  await after.control('resume',{captainId:g.id})
  assert.equal(g.task,task.task)
  assert.match(commands.at(-1).message,/先核对/)
  assert.notEqual(g.ticket,receipt.ticket)
  const w=after.workers.get(g.sid)
  await after.control('pause')
  after.fuse.observe(w,{type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'done'},{type:'text',hidden:true,text:'private'}]}})
  after.fuse.observe(w,{type:'session_settled'})
  assert.equal(g.summary,'done')
  await assert.rejects(after.control('resume',{captainId:g.id}),/只能恢复/)
  await assert.rejects(after.control('dispatch',{...task,name:'another'}),/暂停/)
  await after.control('unpause');await tick()
})

test('Fuse 临时思考强度按层授权，不能越过固定值或污染下次默认设置',async t=>{
  const {save,control,workers,commands}=fixture(t)
  await assert.rejects(control('dispatch',{...task,level:'high'}),/锁定/)
  save({captain:{model:null,level:'delegate'}})
  await assert.rejects(control('dispatch',{...task,level:'bogus'}),/无效/)
  const receipt=await control('dispatch',{...task,level:'high'})
  assert.equal(commands.find(c=>c.type==='set_thinking_level').level,'high')
  const reserve=level=>workers.get(receipt.id).fuseRequest({action:'reserve',base:'local/test',level})
  await assert.rejects(reserve('medium'),/锁定/)
  save({worker:{model:null,level:'delegate'}})
  assert.deepEqual(await reserve('medium'),{model:'local/test',level:'medium'})
  assert.deepEqual(await reserve(),{model:'local/test',level:'delegate'})
  assert.deepEqual(await reserve('auto'),{model:'local/test',level:'delegate'})
})

test('上级漏填或旧工单指定 auto 时使用固定档，重复派单与恢复不重新判断',async t=>{
  const {root,save,commands,control,groups}=fixture(t)
  save({captain:{model:null,level:'delegate'}})
  const order={action:'dispatch',...task,plan:{context:'check',tasks:[]}}
  const receipt=await root.fuseRequest(order)
  assert.equal((await root.fuseRequest({...order,level:'auto'})).ticket,receipt.ticket)
  await control('stop',{captainId:receipt.id})
  groups()[0].level='auto'
  await control('resume',{captainId:receipt.id})
  assert.deepEqual(commands.filter(c=>c.type==='set_thinking_level').map(c=>c.level),['off','off'])
})
