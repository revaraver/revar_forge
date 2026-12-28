'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {randomUUID,createHash}=require('node:crypto')
const roles=require('./fuse-roles.cjs')
const delivery=require('./fuse-delivery.cjs')
const {mergeFuse,fuseFields,fuseLayer}=require('./fuse-layers.mjs')
const defaults={enabled:false,strategy:'auto',captain:{model:null,level:'auto',autonomy:'execute'},worker:{model:null,level:'auto',autonomy:'implement'},roles:[],pool:[],maxCaptains:3,maxPerCaptain:4,maxWorkers:8,budget:0}
const strategies=['auto','solo','direct','single','multi']
const {selectors:levels,managedDepths,delegatedLevel}=require('./effort.mjs')
const active=g=>['starting','running','recovering'].includes(g.status)
const {working,roster,activity,cancelWorkers}=require('./fuse-workers.cjs')
const visible=m=>m&&!m.hidden&&!m.redacted&&m.display!==false
function appendReport(g,m,seen){
  if(!seen||!visible(m)||m.stopReason==='toolUse'||!Array.isArray(m.content))return
  const text=m.content.filter(b=>visible(b)&&b.type==='text'&&typeof b.text==='string').map(b=>b.text).join('').trim()
  if(!text)return
  const digest=createHash('sha256').update(text).digest('base64')
  if(seen.has(digest))return
  seen.add(digest)
  g.summary=!g.summary||text.startsWith(g.summary)?text:g.summary+'\n\n'+text
}
const route=m=>m?`${m.provider}/${m.id}`:''
function model(m){
  if(m==null)return null
  if(![m.provider,m.id].every(s=>typeof s==='string'&&/^[^\s\x00-\x1f]{1,512}$/.test(s)))throw Error('无效的 Fuse 模型')
  return {provider:m.provider,id:m.id}
}
function validate(c){
  const opts=v=>{if(v?.level!=='delegate'&&!levels.includes(v?.level))throw Error('无效的思考强度');return {model:model(v.model),level:v.level}}
  if(!c||typeof c.enabled!=='boolean'||!strategies.includes(c.strategy)||!Array.isArray(c.pool)||c.pool.length>256||!Number.isFinite(c.budget)||c.budget<0)throw Error('无效的 Fuse 设置')
  const {enabled,strategy,maxCaptains,maxWorkers,maxPerCaptain,budget}=c
  if(![maxCaptains,maxWorkers,maxPerCaptain].every(n=>Number.isInteger(n)&&n>=1&&n<=64))throw Error('并发数需要在 1 到 64 之间')
  const layer=key=>{
    const tier=c[key]?.tier
    if(tier!=null&&!['high','low'].includes(tier))throw Error('无效的全局模型档位')
    return {...opts(c[key]),autonomy:roles.ceiling(c,key),...(tier&&{tier})}
  }
  return {enabled,strategy,maxCaptains,maxWorkers,maxPerCaptain,budget,captain:layer('captain'),worker:layer('worker'),roles:roles.presets(c.roles),pool:c.pool.map(model).filter(Boolean)}
}
function resolveModels(c,tiers){
  const layer=key=>{
    const value=c[key]
    return value.tier?{...value,model:tiers[value.tier]??null}:value
  }
  const pool=new Map(c.pool.map(m=>[route(m),m]))
  if(c.captain.tier||c.worker.tier)for(const m of Object.values(tiers))if(m)pool.set(route(m),m)
  return {...c,tiers:c.captain.tier||c.worker.tier?tiers:{},captain:layer('captain'),worker:layer('worker'),pool:[...pool.values()]}
}
function thinking(choice,requested){
  if(choice.level==='delegate'){
    if(requested!==undefined&&!levels.includes(requested))throw Error('无效的思考强度')
    // Old orders may explicitly say auto. Keep an omitted choice distinct from
    // a user-locked auto setting, including for deduplication and resume.
    return requested==='auto'?undefined:requested
  }
  if(requested!==undefined&&requested!==choice.level)throw Error(`该层思考强度已锁定为 ${choice.level}，请省略 level`)
  return choice.level
}
function choose(c,role,selector){
  const choice=c[role]
  if(selector==='high'||selector==='low'){
    if(!c.tiers?.[selector])throw Error('此层未授权该全局档位，请检查高智和低智配置')
    return c.tiers[selector]
  }
  if(!selector||selector===route(choice.model))return choice.model
  const picked=c.pool.find(m=>route(m)===selector)
  if(!picked)throw Error('该模型不在 Fuse 授权模型池')
  return picked
}
function tierOf(c,model){
  // If both labels refer to one route, the narrower grant always wins.
  return model&&['low','high'].find(key=>route(c.tiers?.[key])===route(model))
}
function selection(c,role,input,legacy){
  if(input.tier!==undefined&&!['low','high'].includes(input.tier))throw Error('模型档位仅支持 high 或 low')
  if(input.tier && legacy)throw Error('请只选一个模型档位或完整路径')
  const picked=choose(c,role,input.tier??legacy)
  const tier=tierOf(c,picked)
  return {...(tier&&{tier}),...(picked&&{route:route(picked)})}
}
function captainOrder(c,input,plan,cwd){
  const selected=selection(c,'captain',input,input.model)
  const profile={...roles.assignment(c,input),...selected}
  if(profile.tier==='low'&&profile.autonomy!=='execute')throw Error('低智二级只能按固定名单调度，请省略 autonomy 和 extraWorkers')
  const kind=input.delivery??'report'
  if(!['report','files','workers'].includes(kind))throw Error('交付方式无效')
  if(kind==='files'){
    profile.files=delivery.files(cwd,input.files)
    if(profile.tier!=='high'&&profile.files.length>1)throw Error('只有高智二级可在一单中交付多个文件')
  }else if(input.files!==undefined)throw Error('写入指定文件请设 delivery=files')
  const execution=plan.tasks.some(t=>t.agent!=='scout')
  if(kind==='workers'&&!execution)throw Error('由三级实现时须指定至少一名执行型三级，或改用 files 直接交付')
  if(kind!=='workers'&&(execution||profile.autonomy==='lead'&&profile.extra))throw Error('仅报告或二级直接交付时，三级只能是只读 scout；指定执行型三级请使用 workers')
  return {...profile,delivery:kind}
}
const checkText=roles.text
function workerPlan(plan,c){
  if(!plan||!Array.isArray(plan.tasks))throw Error('请明确三级名单和共同约束')
  const context=checkText(plan.context,4000),names=new Set()
  const tasks=plan.tasks.map(item=>{
    const name=checkText(item?.name,32)
    if(!/^[A-Z][A-Za-z0-9]*$/.test(name)||names.has(name))throw Error('三级名称需为不重复的英文大写开头标识')
    names.add(name)
    const task=checkText(item.task,12000)
    if(item.agent!==undefined&&!['scout','task'].includes(item.agent))throw Error('三级只能指定只读 scout 或执行 task')
    const prefix=/^(?:\[fuse-(?:model|level):[^\]\s]+\]\s*){1,2}/.exec(task)?.[0]
    const selector=/\[fuse-model:([^\]\s]+)\]/.exec(prefix||'')?.[1]
    const selected=selection(c,'worker',item,selector)
    if(selected.tier==='low'&&item.autonomy&&item.autonomy!=='strict')throw Error('低智三级仅允许 strict，请省略 autonomy')
    const profile=roles.workerProfile(c,selected.tier==='low'?{...item,autonomy:'strict'}:item)
    return {name,solutionSpace:checkText(item.solutionSpace,1000),task,agent:item.agent==='scout'?'scout':undefined,profile:{...profile,...selected}}
  })
  if(JSON.stringify(tasks).length>32000)throw Error('请拆分过长的三级工单')
  return {context,tasks}
}
function grantedWorker(g,name,c){
  const fixed=g.plan?.tasks.find(t=>t.name===name)
  const order=fixed||g.extras?.find(t=>t.name===name)
  if(!order)throw Error('该三级不在本单授权范围内')
  if(!fixed){
    const mode=roles.effective(c,g.profile)
    if(mode==='execute'||order.agent==='task'&&mode!=='lead')throw Error('当前自主程度不允许增派')
  }
  if(!roles.allowed(c,'worker').includes(order.profile?.autonomy??'implement'))throw Error('三级自主程度授权已变化，请重新派单')
  return order
}
// The manager may schedule subsets in any order and append corrections. Keep
// the original instructions, model directives and ownership intact on retries.
function authorize(g,batch,c){
  const plan=g.plan, mode=roles.effective(c,g.profile)
  const extendsText=(text,base)=>text===base||(typeof text==='string'&&text.startsWith(base+'\n'))
  const mismatch=()=>{throw Error('与一级工单不符，请保留原约束、姓名、职责和任务正文，纠正说明另起一行追加')}
  if(!Array.isArray(batch?.tasks)||!batch.tasks.length||!extendsText(batch.context,plan.context)||Object.keys(batch).some(k=>!['tasks','context'].includes(k)))mismatch()
  const names=new Set(),extras=[...(g.extras||[])]
  const tasks=batch.tasks.map(item=>{
    const name=checkText(item?.name,32)
    if(!/^[A-Z][A-Za-z0-9]*$/.test(name)||item.name!==name||names.has(name)||Object.keys(item).some(k=>!['agent','name','task','solutionSpace'].includes(k)))mismatch()
    names.add(name)
    let original=plan.tasks.find(t=>t.name===name)||extras.find(t=>t.name===name)
    if(!original){
      if(mode==='execute'||extras.length>=g.profile.extra||g.workers.some(a=>(a.assignment||a.id)===name))mismatch()
      const agent=item.agent??'task'
      if(agent!=='scout'&&!(mode==='lead'&&agent==='task'))throw Error('管理型仅可增派只读 scout')
      original={...workerPlan({context:plan.context,tasks:[item]},c).tasks[0],agent}
      extras.push(original)
    }
    if(item.solutionSpace!==original.solutionSpace||!extendsText(item.task,original.task)||(item.agent??'task')!==(original.agent??'task'))mismatch()
    const {profile}=grantedWorker({...g,extras},name,c)
    return {...item,task:roles.workerOrder(item.task,profile)}
  })
  return {names:[...names],extras,tasks}
}
function store(file,initial){
  let data=initial,problem
  try{data=JSON.parse(fs.readFileSync(file,'utf8'))}catch(e){if(e.code!=='ENOENT')problem=e}
  const save=()=>{
    if(problem)throw Error('无法读取 Fuse 记录，已保护原文件')
    fs.mkdirSync(path.dirname(file),{recursive:true})
    const tmp=file+'.'+randomUUID()
    try{fs.writeFileSync(tmp,JSON.stringify(data),{mode:0o600});fs.renameSync(tmp,file)}finally{fs.rmSync(tmp,{force:true})}
  }
  return {data,save}
}
function createFuse({dataDir,broadcast,workers,owners,connect}){
  const settings=store(path.join(dataDir,'fuse-settings.json'),{})
  const ledger=store(path.join(dataDir,'fuse-tasks.json'),{groups:[]})
  // Archive visibility belongs to a specific order. Keep the outcome, cost,
  // transcript and outbox intact, even when a captain is retired while idle.
  const archive=store(path.join(dataDir,'fuse-archive.json'),{})
  const archived=g=>archive.data[g.sid]===(g.ticket??true)
  function fuseLinks(){
    return groups.map(g=>({sid:g.sid,rootSid:g.rootSid,name:g.name,status:g.status,ticket:g.ticket,archived:archived(g)}))
  }
  async function fuseArchive({sid,ticket,archived:hide}){
    const g=group(sid)
    if(!g||typeof hide!=='boolean'||ticket!==g.ticket)throw Error('二级工单已变化，请刷新后重试')
    if(archived(g)===hide)return {name:g.name,status:g.status,archived:hide}
    if(hide){
      const w=owners.get(sid)
      if(w&&!w.closing){
        const {live,jobs,idle}=await activity(w)
        if(live.size||jobs||!idle)throw Error('仍有三级或后台任务在运行，未归档')
      }
      if(g.ticket!==ticket||active(g)||stopping.has(g.id)||owners.get(sid)!==w||w?.busy||w?.closing||g.workers.some(working))throw Error('二级仍在工作或工单已变化，未归档')
    }
    const old=archive.data[sid]
    if(hide)archive.data[sid]=ticket??true
    else delete archive.data[sid]
    try{archive.save()}catch(error){
      if(old===undefined)delete archive.data[sid]
      else archive.data[sid]=old
      throw error
    }
    broadcast({type:'fuse',id:owners.get(g.rootSid)?.id??g.rootSid})
    return {name:g.name,status:g.status,archived:hide}
  }
  const groups=ledger.data.groups, reservations=new Map(), paused=new Set(ledger.data.paused||[])
  const running=new Map(), stopping=new Map(), checks=new Map()
  for(const g of groups){
    if(active(g)){g.status='interrupted';g.error='后台已重启，请检查执行记录后恢复'}
    for(const a of g.workers)if(working(a))a.status='interrupted'
  }
  const group=sid=>groups.find(g=>g.sid===sid)
  const children=sid=>groups.filter(g=>g.rootSid===sid)
  const direct=ledger.data.direct??={}
  const total=(sid,rows)=>rows.reduce((sum,g)=>sum+(g.cost||0),direct[sid]||0)
  const project=cwd=>'project:'+path.resolve(cwd).toLowerCase()
  function editProject(target,projectId){
    const remove=target.action==='remove'
    if(!remove && (target.action!=='create' || !target.adopt))return
    const key='project:node:'+(remove?target.projectId:projectId)
    const before=settings.data[key],next=remove?undefined:settings.data[project(target.adopt.cwd)]
    if(before===next)return
    function replace(value){
      if(value===undefined)delete settings.data[key]
      else settings.data[key]=value
    }
    replace(next)
    try{settings.save()}catch(error){replace(before);throw error}
    return ()=>{replace(before);settings.save()}
  }
  function scopeKeys({scope='session',sid,id,cwd,projectId}){
    const keys=['global']
    if(scope==='global')return keys
    const chain=require('./scopes.cjs').projectChain(dataDir,{id:sid||id,projectId})
    if(chain.length)keys.push(...chain.map(node=>'project:node:'+node))
    else {
      if(!cwd||!path.isAbsolute(cwd))throw Error('请选择项目')
      keys.push(project(cwd))
    }
    if(scope==='project')return keys
    if(scope!=='session'||!(sid||id))throw Error('请选择会话')
    keys.push('session:'+(sid||id));return keys
  }
  const resolveKeys=keys=>keys.reduce((c,k)=>mergeFuse(c,settings.data[k]),defaults)
  const get=p=>resolveKeys(scopeKeys(p))
  const tiers=()=>settings.data.global?.tiers||{}
  const config=w=>resolveModels(get({sid:group(w.sid)?.rootSid||w.sid,cwd:w.cwd}),tiers())
  const outbox=require('./fuse-outbox.cjs').createOutbox({data:ledger.data,owners,children,config,paused,record})
  function ping(sid){const w=owners.get(sid);if(w)broadcast({type:'fuse',id:w.id})}
  function record(g,sid=g.rootSid){
    if(g)g.updated=Date.now()
    try{ledger.save()}catch(e){const w=owners.get(sid);w?.emit({type:'notice',level:'error',message:'Fuse 记录保存失败。'+e.message})}
    ping(sid)
  }
  const requireWorker=id=>{const w=workers.get(id);if(!w||w.closing)throw Error('请先连接会话');return w}
  function fuseSettings(p={}){
    const w=workers.get(p.id)
    const params={...p,scope:p.scope||'global',cwd:p.cwd||w?.cwd,sid:p.sid||w?.sid}
    const keys=scopeKeys(params),key=keys.at(-1)
    const {tiers:parentTiers,...parent}=resolveKeys(keys.slice(0,-1))
    if(p.save!==undefined){
      const old=settings.data[key]
      const partial=key!=='global'&&p.overrides!==undefined
      if(partial&&!Array.isArray(p.overrides))throw Error('无效的 Fuse 覆盖项')
      if(p.save===null||partial&&!p.overrides.length){
        if(key==='global'&&Object.values(settings.data).some(c=>c!==old&&(c.captain?.tier||c.worker?.tier)))throw Error('项目或会话仍在引用全局模型，请先解除引用')
        delete settings.data[key]
      }else{
        // Existing full snapshots remain explicit, including false and zero.
        // New editors submit the exact fields to keep at this level.
        const next=partial?fuseLayer(validate(p.save),p.overrides):validate(p.save)
        if(key==='global'){
          const input=p.save.tiers??tiers()
          next.tiers={high:model(input.high),low:model(input.low)}
        }
        const available=next.tiers||tiers()
        for(const row of [next,...(key==='global'?Object.values(settings.data).filter(c=>c!==old):[])]){
          for(const tier of [row.captain?.tier,row.worker?.tier])if(tier&&!available[tier])throw Error('请先配置被引用的全局模型，或解除该档位的引用')
        }
        settings.data[key]=next
      }
      try{settings.save()}catch(e){if(old)settings.data[key]=old;else delete settings.data[key];throw e}
      for(const item of workers.values()){ping(item.sid);outbox.flush(item.sid)}
    }
    const {tiers:ignored,...raw}=get(params)
    const origin=keys.findLast(k=>Object.hasOwn(settings.data[k]||{},'enabled'))
    const source=origin?.startsWith('project:node:') && origin!==keys.findLast(k=>k.startsWith('project:')) ? 'ancestor' : origin?.split(':')[0]
    return {config:raw,tiers:tiers(),overridden:!!settings.data[key],supportsRoles:true,supportsDelivery:true,source,
      ...(key!=='global'&&{parent,overrides:fuseFields(settings.data[key])})}
  }
  function fuseState({id,cwd,sid}){
    const w=!workers.has(id)&&cwd&&sid===id?{id,sid,cwd}:requireWorker(id),g=group(w.sid),rootSid=g?.rootSid||w.sid, rows=children(rootSid),c=config(w)
    return {enabled:c.enabled,strategy:c.strategy,role:g?'captain':'root',rootId:owners.get(rootSid)?.id,rootSid,groups:rows.map(row=>archived(row)?{...row,archived:true}:row),cost:total(rootSid,rows),budget:c.budget,paused:paused.has(rootSid),maxCaptains:c.strategy==='single'?1:c.maxCaptains,maxWorkers:c.maxWorkers}
  }
  const exhausted=(c,root)=>c.budget>0&&total(root,children(root))>=c.budget
  function policy(w,forSpawn){
    const c=config(w),g=group(w.sid),root=g?.rootSid||w.sid
    // Resolve the owning session at dispatch, including changes saved mid-turn.
    if(forSpawn&&!c.enabled&&!g){
      const {subagentModel='parent',subagentThinkingLevel}=require('./scopes.cjs').resolve({dataDir,id:w.sid,cwd:w.cwd})
      return {enabled:false,subagentModel,subagentThinkingLevel}
    }
    return {enabled:c.enabled,role:g?'captain':'root',strategy:c.strategy,pool:c.pool.map(route),paused:paused.has(root),
      exhausted:exhausted(c,root),maxCaptains:c.maxCaptains,maxWorkers:c.maxWorkers,maxPerCaptain:c.maxPerCaptain,
      tiers:c.captain.tier||c.worker.tier?{high:route(tiers().high),low:route(tiers().low)}:undefined,
      captainModel:route(c.captain.model),workerModel:route(c.worker.model),captainLevel:c.captain.level,workerLevel:c.worker.level,planned:!!g?.plan,
      captainOptions:roles.allowed(c,'captain'),workerOptions:roles.allowed(c,'worker'),presets:g?[]:(c.roles||[]).map(r=>r.name),
      ticket:g?.ticket,canDeliver:!!(g&&active(g)&&g.profile?.files?.length&&c.enabled&&!stopping.has(g.id)),
      profile:g?.profile&&{...g.profile,autonomy:roles.effective(c,g.profile)},extraUsed:g?.extras?.length||0}
  }
  function checkBudget(w){
    const c=config(w),root=group(w.sid)?.rootSid||w.sid
    if(paused.has(root))throw Error('已暂停新的 Fuse 派单')
    if(exhausted(c,root))throw Error('Fuse 会话已达到费用上限')
  }
  function reserve(w,request){
    const c=config(w),g=group(w.sid)
    if(!g&&!c.enabled)throw Error('Fuse 已关闭，请重新发起普通任务')
    if(g&&(!active(g)||stopping.has(g.id)||w.closing||owners.get(w.sid)!==w))throw Error('本组未在执行或正在停止')
    if(!c.enabled||c.strategy==='solo'||(g?c.strategy==='direct':['single','multi'].includes(c.strategy)))throw Error('当前 Fuse 策略不允许直接创建 Worker')
    checkBudget(w)
    const root=g?.rootSid||w.sid
    const slots=[...reservations.values()]
    if(slots.filter(s=>s.root===root).length>=c.maxWorkers||(g&&slots.filter(s=>s.sid===w.sid).length>=c.maxPerCaptain))throw Error('Worker 并发已满，请等待已有任务结束')
    let agent=request.resumeId,selector=request.model
    if(g?.plan&&!agent){
      const batch=w.fuseBatches.get(request.call)
      agent=batch?.get(request.index)
      if(!agent||slots.some(s=>s.sid===w.sid&&s.agent===agent))throw Error('三级派单超出一级授权或同名任务尚未结束')
      batch.delete(request.index)
      const assigned=grantedWorker(g,agent,c).profile
      if(assigned?.route){
        if(selector&&route(choose(c,'worker',selector))!==assigned.route)throw Error('三级模型与一级授权不符')
        selector=assigned.route
        if(assigned.tier&&route(c.tiers[assigned.tier])!==selector)throw Error('三级模型档位已变化，请重新派单')
      }
      w.fuseCancelled?.delete(agent)
    }
    const m=choose(c,'worker',selector),level=thinking(c.worker,request.level)
    const routeName=route(m)||(level==='auto'?'':request.base)
    if(!routeName&&level!=='auto')throw Error('请先设置 Worker 模型，再指定思考强度')
    const key=randomUUID()
    reservations.set(key,{root,sid:w.sid,call:request.call,index:request.index,agent,assignment:request.assignment||agent})
    return routeName?{model:routeName,level:level??'delegate'}:{}
  }
  function release(sid,agentId){for(const [k,v] of reservations)if(v.sid===sid&&(!agentId||v.agent===agentId))reservations.delete(k)}
  function rootOf(w){if(group(w.sid))throw Error('只有一级会话可以管理二级');return w}
  function eligible(w){
    rootOf(w);const c=config(w)
    if(!c.enabled||['solo','direct'].includes(c.strategy))throw Error('当前策略未启用二级调度')
    checkBudget(w)
    if(children(w.sid).filter(active).length>=(c.strategy==='single'?1:c.maxCaptains))throw Error('二级指挥官并发已满')
    return c
  }
  async function open(g){
    const existing=owners.get(g.sid)
    if(existing&&!existing.closing){await existing.started;return existing}
    await connect({id:g.id,cwd:g.cwd,sid:g.persisted?g.sid:undefined})
    return requireWorker(g.id)
  }
  function invalidate(w){
    clearTimeout(checks.get(w)?.timer)
    checks.delete(w)
  }
  function complete(g,status,error){
    if(!active(g))return
    g.status=status;g.error=error;running.delete(g.id);release(g.sid)
    for(const a of g.workers)if(working(a))a.status='interrupted'
    const w=owners.get(g.sid)
    if(w){invalidate(w);w.fuseBatches?.clear();w.fuseWaking?.clear()}
    // A disconnected session cannot certify its children. Keep its record locally.
    if(status==='interrupted'||status==='cancelled'||g.silent)record(g)
    else outbox.enqueue(g)
    if(w&&!g.silent&&status==='completed')w.emit?.({type:'forge_fuse_result',ticket:g.ticket})
  }
  async function start(root,g,text,modelSelector,requestedLevel,resuming=false,plan,profile){
    const c=eligible(root), picked=choose(c,'captain',modelSelector), level=thinking(c.captain,requestedLevel)
    const existing=owners.get(g.sid)
    if(active(g)||existing?.busy||stopping.has(g.id))throw Error('该指挥官仍在工作，请使用追加指令')
    if(existing&&!existing.closing){
      const previous=g.ticket
      const {live,jobs,idle}=await activity(existing)
      if(live.size||jobs||!idle)throw Error('原任务仍有三级、后台任务或待处理消息，请等待本组结束')
      if(previous!==g.ticket||active(g)||existing.busy||stopping.has(g.id)||owners.get(g.sid)!==existing)throw Error('任务状态已变化，请重试')
      eligible(root)
    }
    if(archived(g))throw Error('该二级已归档，需要用户先在「已归档」中取消归档')
    const ticket=randomUUID()
    if(profile?.tier && (route(picked)!==profile.route||tierOf(config(root),picked)!==profile.tier))throw Error('模型档位已变更，请重新派单')
    if(profile?.files){
      const files=new Set(delivery.files(g.cwd,profile.files).map(file=>path.resolve(g.cwd,file).toUpperCase()))
      if(groups.some(other=>active(other)&&other.profile?.files?.some(file=>files.has(path.resolve(other.cwd,file).toUpperCase()))))throw Error('其他二级正在交付同一文件，请等待完成')
    }
    // Keep the registry across tickets for transcript navigation and OMP revival.
    // Only a fresh lifecycle for this ticket can satisfy its acceptance criteria.
    Object.assign(g,{ticket,task:text,plan,profile,extras:resuming?g.extras||[]:[],status:'starting',silent:false,summary:'',error:'',delivery:undefined,model:route(picked),level,workers:g.workers||[],turnCost:0})
    g.delivered=resuming?g.delivered||[]:[]
    if(!groups.includes(g))groups.push(g)
    try{ledger.save()}catch(e){g.status='failed';throw e}
    ping(root.sid)
    const current=()=>g.ticket===ticket&&active(g)&&!stopping.has(g.id)&&!root.closing&&root.sid===g.rootSid
    try{
      const w=await open(g)
      if(!current())throw Error('会话已切换或任务已取消')
      w.fuseQuiet=false
      w.fuseManaged=true
      w.fuseBatches=new Map()
      w.fuseWaking=new Map()
      w.fuseCancelled?.clear()
      w.fuseEnd=null
      if(!g.persisted)await w.rpc({type:'set_session_name',name:`Fuse · ${g.name}`})
      if(picked)await w.rpc({type:'set_model',provider:picked.provider,modelId:picked.id})
      const applied=level??delegatedLevel((await w.send({type:'get_state'})).model)
      await w.rpc({type:'set_thinking_level',level:applied})
      const s=await w.send({type:'get_state'})
      if(!current()||w.busy||!config(root).enabled)throw Error('派单条件已变化，请核对会话')
      checkBudget(root)
      if(picked&&route(s.model)!==route(picked))throw Error('二级实际模型与本单指定模型不一致，已取消派单')
      if(s.effortError)throw Error(s.effortError)
      if(applied!=='auto' && (s.configuredThinkingLevel??s.thinkingLevel)!==applied)throw Error(`二级实际思考强度与指定的 ${applied} 不一致，已取消派单`)
      g.effectiveLevel=s.thinkingLevel
      g.model=route(s.model);g.status='running';running.set(g.id,new Set());record(g)
      const instruction=resuming?'先核对原有记录和文件，严禁重复已完成的操作，仅继续未完成部分。\n':''
      let order=''
      if(plan){
        const tasks=plan.tasks.map(({name,task,solutionSpace,agent})=>({name,task,solutionSpace,agent}))
        order=tasks.length||profile?.extra
          ? '\n一级工单如下。原约束和每人职责保持不变，补充说明在原任务后另起一行。工单的角色说明由系统附加。\n'+JSON.stringify({context:plan.context,tasks})
          : '\n本单未授权任何三级。'+plan.context
      }
      if(profile?.files)order+=`\n必须通过 fuse_deliver 逐个交付 ${JSON.stringify(profile.files)}。${resuming?'已交付 '+JSON.stringify(g.delivered.map(item=>item.path))+'，先复核，避免重复写入。':''}`
      await captainPrompt(w,{type:'prompt',message:`[Fuse · ${g.name}]\n${instruction}${text}${order}`})
      g.persisted=true;record(g)
      return {id:g.id,name:g.name,ticket,status:g.status,model:g.model,tier:profile?.tier,delivery:profile?.delivery}
    }catch(e){if(g.ticket===ticket){g.silent=true;complete(g,'failed',e.message)}throw e}
  }
  function captainPrompt(w,cmd){
    return w.rpc(cmd,undefined,'fuse')
  }
  async function control(root,p,fromModel=false){
    rootOf(root)
    const rows=children(root.sid),g=rows.find(r=>r.id===p.captainId||(!p.captainId&&p.name===r.name))
    if(p.action==='dispatch'){
      const name=checkText(p.name||`二级 ${rows.length+1}`,60),task=checkText(p.task,16000)
      const old=rows.find(x=>x.name===name)
      if(old&&archived(old))throw Error('该二级已归档，需要用户先在「已归档」中取消归档')
      const c=config(root)
      const plan=p.plan!==undefined||fromModel?workerPlan(p.plan,c):undefined
      const profile=plan?captainOrder(c,p,plan,root.cwd):undefined
      if(fromModel&&p.delivery===undefined)throw Error('请明确 delivery：只提交报告用 report，直接交付文件用 files，三级执行用 workers')
      if(old&&old.task===task&&fromModel&&old.level===thinking(c.captain,p.level)&&JSON.stringify(plan)===JSON.stringify(old.plan)&&JSON.stringify(profile)===JSON.stringify(old.profile))return {id:old.id,ticket:old.ticket,status:old.status,error:old.error,model:old.model,tier:profile.tier,delivery:profile.delivery}
      const sid=randomUUID()
      return start(root,old||{id:sid,sid,rootSid:root.sid,cwd:root.cwd,name,cost:0,persisted:false},task,profile?.route??p.model,p.level,false,plan,profile)
    }
    if(p.action==='list')return rows.map(row=>({id:row.id,name:row.name,role:row.profile?.role,status:row.status,archived:archived(row),error:row.error}))
    if(p.action==='pause'||p.action==='unpause'){
      if(p.action==='pause')paused.add(root.sid);else{paused.delete(root.sid);outbox.flush(root.sid)}
      ledger.data.paused=[...paused];record(null,root.sid);return
    }
    if(p.action==='stopAll'){
      const results=await Promise.allSettled(rows.filter(r=>active(r)||owners.has(r.sid)).map(r=>stop(r)))
      const failure=results.find(r=>r.status==='rejected')
      if(failure)throw failure.reason
      return
    }
    if(!g)throw Error('该指挥官不属于当前会话')
    if(p.action==='archive'){
      const ticket=g.ticket
      if(active(g)||stopping.has(g.id))await stop(g)
      return fuseArchive({sid:g.sid,ticket,archived:true})
    }
    if(p.action==='stop'){
      const previous=g.status
      const result=await stop(g)
      return fromModel?{name:g.name,previous,status:g.status}:result
    }
    if(p.action==='inspect'){await open(g);return {id:g.id,sid:g.sid,cwd:g.cwd}}
    if(p.action==='resume'){
      if(!['interrupted','failed','cancelled'].includes(g.status))throw Error('只能恢复中断、失败或已停止的任务')
      return start(root,g,g.task,g.profile?.route,config(root).captain.level==='delegate'?g.level:undefined,true,g.plan,g.profile)
    }
    if(p.action==='steer'){
      if(stopping.has(g.id))throw Error('正在停止本组任务')
      const message=checkText(p.message,16000)
      if(!active(g))return start(root,g,message,g.profile?.route,undefined,false,g.plan?{context:'仅处理追加指令，新的执行任务由一级下发工单',tasks:[]}:undefined,g.profile&&{...g.profile,extra:0,files:undefined,delivery:'report'})
      const w=requireWorker(g.id)
      return captainPrompt(w,{type:'prompt',message,streamingBehavior:'steer'})
    }
    throw Error('不支持的 Fuse 操作')
  }
  function stop(g,abort){
    if(stopping.has(g.id))return stopping.get(g.id)
    const operation=Promise.resolve().then(async()=>{
      const w=owners.get(g.sid)
      if(!w||w.closing){
        if(g.status==='starting'){g.silent=true;complete(g,'cancelled','已停止')}
        else if(active(g))throw Error('二级连接已断开，无法核实停止结果')
        return
      }
      if(!active(g)&&!abort&&!(await roster(w)).size)return
      invalidate(w)
      g.silent=true
      w.fuseQuiet=true
      w.emit?.({type:'forge_fuse_stop'})
      try{
        const response=abort?await abort():w.busy?await w.rpc({type:'abort'}):undefined
        const ids=await cancelWorkers(w)
        for(const a of g.workers)if(ids.includes(a.id)||working(a))a.status='aborted'
        if(active(g))complete(g,'cancelled','已停止')
        else record(g)
        return response
      }catch(error){
        w.fuseQuiet=false;g.silent=false
        g.error=error.message;record(g)
        throw error
      }
    }).finally(()=>stopping.delete(g.id))
    stopping.set(g.id,operation)
    return operation
  }
  function interrupt(w){
    outbox.discard(w.sid)
    for(const g of children(w.sid))if(active(g))g.silent=true
  }
  function workerEvent(w,g,a,progress){
    if(!a?.id)return
    const cost=a.usage?.cost?.total??a.cost?.total??a.cost
    if(progress&&!g&&!(Number.isFinite(cost)&&cost>0))return
    let slot
    for(const s of reservations.values())if(s.sid===w.sid&&s.agent===a.id){slot=s;break}
    if(!progress&&working(a)&&!slot){
      for(const s of reservations.values())if(s.sid===w.sid&&(!s.agent||a.id.startsWith(s.agent+'-'))&&(!s.call||s.call===a.parentToolCallId)){
        slot=s;s.agent=a.id;break
      }
    }
    if(!progress&&!working(a))release(w.sid,a.id)
    // Only Fuse-reserved direct tasks count. Native tasks started with Fuse off
    // can keep reporting after it has been enabled again.
    let item=slot, changed=false
    if(g){
      item=g.workers.find(x=>x.id===a.id)
      if(!item){item={id:a.id};g.workers.push(item)}
      if(slot||!g.plan&&!progress&&working(a))item.ticket=g.ticket
      if(working(a)){
        const now=Date.now()
        if(!working(item)||a.status==='started')item.startedAt=now
        item.lastEventAt=now
        if(typeof a.currentTool==='string')item.lastTool=a.currentTool
      }
      if(slot?.assignment&&slot.assignment!==a.id)item.assignment=slot.assignment
      if(slot?.assignment){
        const original=g.plan?.tasks.find(t=>t.name===slot.assignment)||g.extras?.find(t=>t.name===slot.assignment)
        item.profile=original?.profile
        item.agent=original?.agent
      }
      if(!progress&&working(a))w.fuseWaking?.delete(a.id)
      // Reused captains can receive progress without a new lifecycle start.
      // Never revive a completed task on a delayed progress packet.
      if(!progress || (a.status && (!item.status || working(item)))){
        changed=item.status!==a.status
        item.status=a.status
      }
      item.task=a.task||item.task;item.model=a.resolvedModel||a.model||item.model
      if(a.resolvedThinkingLevel)item.resolvedThinkingLevel=a.resolvedThinkingLevel
    }
    // OMP sends cumulative cost on progress, often repeating the final value.
    if(item&&Number.isFinite(cost)&&cost>(item.cost||0)){
      const delta=cost-(item.cost||0)
      item.cost=cost
      if(g)g.cost+=delta
      else direct[w.sid]=(direct[w.sid]||0)+delta
      record(g,g?.rootSid||w.sid)
    }else if(g&&(!progress||changed))record(g)
  }
  function settled(w){
    if(w.recovery.busy)return
    const g=group(w.sid)
    if(!g){release(w.sid);outbox.flush(w.sid);return}
    if(!running.has(g.id)||stopping.has(g.id))return
    invalidate(w)
    const ticket=g.ticket, m=w.fuseEnd, check={unconfirmed:new Set()}
    checks.set(w,check)
    const current=()=>checks.get(w)===check&&g.ticket===ticket&&!w.closing&&!stopping.has(g.id)
    const verify=async()=>{
      if(!current())return
      try{
        const {live,finished,jobs,idle}=await activity(w)
        if(!current())return
        for(const item of live.values()){
          const old=g.workers.find(a=>a.id===item.id)
          if(old)old.status=item.status;else g.workers.push(item)
          if(w.fuseWaking?.delete(item.id)&&old)old.ticket=ticket
          check.unconfirmed.delete(item.id)
        }
        // Progress can outlive the last lifecycle frame. Never let an old
        // terminal entry stand in for a newly requested OMP revival.
        for(const item of g.workers){
          if(!working(item)||live.has(item.id))continue
          const waking=w.fuseWaking?.get(item.id)
          if(waking){
            if(jobs||!idle||Date.now()-waking.since<30000)continue
            // A failed message may have no tool_result (e.g. a lost pipe).
            // Fail the assignment instead of accepting its old terminal row.
            w.fuseWaking.delete(item.id);release(w.sid,item.id)
            item.status='interrupted'
            continue
          }
          if(finished.has(item.id)){
            item.status=finished.get(item.id)
            release(w.sid,item.id)
          }else if(!jobs&&idle){
            // A fresh lifecycle can precede the RPC registry snapshot. Retry
            // a missing row before treating its result as unconfirmed.
            if(!check.unconfirmed.has(item.id)){check.unconfirmed.add(item.id);continue}
            item.status='interrupted';release(w.sid,item.id)
          }
        }
        if(live.size||jobs||!idle||w.compacting||w.compactQueue?.busy||w.admitting||w.dialogs?.size||w.fuseWaking?.size||g.workers.some(working)){
          const reason=live.size?`等待 ${live.size} 个三级结束`:jobs?`等待 ${jobs} 个后台任务结束`:w.fuseWaking?.size?'等待三级恢复':g.workers.some(working)?'核实三级结果':'等待二级处理完剩余消息'
          if(g.error!==reason){g.error=reason;record(g)}
        }else{
          if(m?.stopReason==='stop'||m?.stopReason==='end_turn'){
            const missing=g.plan?.tasks.filter(item=>!['completed','done','success'].includes(g.workers.findLast(a=>a.ticket===ticket&&(a.assignment||a.id)===item.name)?.status))
            if(missing?.length)complete(g,'failed','未确认指定三级已完成：'+missing.map(item=>item.name).join('、'))
            else if(g.profile?.files?.some(file=>!g.delivered?.some(d=>d.path===file)))complete(g,'failed','缺少指定文件的交付回执：'+g.profile.files.filter(file=>!g.delivered?.some(d=>d.path===file)).join('、'))
            else if(!g.summary.trim())complete(g,'failed','未收到最终汇报')
            else complete(g,'completed')
          }else complete(g,m?.stopReason==='aborted'?'cancelled':'failed',m?.errorMessage||`回复未完整结束 (${m?.stopReason||'未知'})`)
          return
        }
      }catch(e){
        if(!current())return
        g.error='无法核实三级和后台任务，等待重试。'+e.message;record(g)
      }
      check.timer=setTimeout(verify,2500).unref()
    }
    void verify()
  }
  function observe(w,f){
    const g=group(w.sid)
    if(f.type==='subagent_lifecycle'){
      const a=f.payload||f,id=a.id??a.subagentId
      if(g&&a.status==='failed'&&w.fuseCancelled?.has(id))a.status='aborted'
      workerEvent(w,g,{...a,id},false)
    }
    if(f.type==='subagent_progress')workerEvent(w,g,(f.payload||f).progress,true)
    if(g){
      if(f.type==='subagent_lifecycle'){
        const a=f.payload||f
        if(a.status==='started')w.fuseCancelled?.delete(a.id)
        if(checks.has(w))settled(w)
      }
      if(f.type==='agent_start'){
        invalidate(w);w.fuseEnd=null
        if(!stopping.has(g.id))w.fuseQuiet=false
        w.fuseManaged=active(g)
        if(active(g)){g.error='';g.status=w.recovery.busy?'recovering':'running';record(g)}
      }
      if(f.type==='message_end'&&f.message?.role==='assistant'){
        const m=w.fuseEnd=f.message
        const cost=m.usage?.cost?.total
        if(Number.isFinite(cost)&&cost>0)g.cost+=cost
        if(active(g)){
          appendReport(g,m,running.get(g.id))
          if(m.stopReason==='error')g.status='recovering'
          record(g)
        }
      }
    }
    if(f.type==='session_settled')settled(w)
  }
  function attach(w){
    w.noFallback=!!group(w.sid)
    w.onRecoveryEnd=()=>settled(w)
    w.onFuseJobsChanged=()=>{if(checks.has(w))settled(w)}
    setImmediate(()=>{if(!w.closing&&owners.get(w.sid)===w)outbox.flush(w.sid)})
    w.fuseRequest=async p=>{
      if(p.action==='policy')return policy(w,p.forSpawn)
      if(p.action==='deliver'){
        const g=group(w.sid)
        function current(){
          if(!g||!active(g)||p.ticket!==g.ticket||stopping.has(g.id)||owners.get(g.sid)!==w||w.closing||!g.profile?.files?.length||g.profile.delivery!=='files')throw Error('当前工单没有直接交付权限或已结束')
          const c=config(w)
          if(!c.enabled||['solo','direct'].includes(c.strategy)||g.profile.tier&&route(c.tiers[g.profile.tier])!==g.model)throw Error('本单模型或授权已变化，请重新派单')
        }
        current()
        const check=/\.[cm]?js$/i.test(p.path)?'node':undefined
        const result=await delivery.deliver(g.cwd,g.profile.files,{path:p.path,content:p.content,check},{beforeCommit:current})
        g.delivered=g.delivered.filter(d=>d.path!==result.path).concat(result)
        record(g)
        return result
      }
      if(p.action==='authorizeBatch'){
        const g=group(w.sid)
        if(!g?.plan||!active(g)||stopping.has(g.id)||!p.call||owners.get(g.sid)!==w||!w.fuseBatches||w.fuseBatches.has(p.call))throw Error('本单没有待派的三级批次或请求已处理')
        checkBudget(w)
        const c=config(w),{names,extras,tasks}=authorize(g,p.batch,c)
        const slots=[...reservations.values()]
        if(slots.filter(s=>s.root===g.rootSid).length+names.length>c.maxWorkers||slots.filter(s=>s.sid===w.sid).length+names.length>c.maxPerCaptain)throw Error('并发已满，请分批派发或等待空位')
        if(names.some(id=>slots.some(s=>s.sid===w.sid&&s.assignment===id)||g.workers.some(a=>(a.assignment||a.id)===id&&working(a))))throw Error('同名三级仍在执行，请先引导或停止')
        if(extras.length!==g.extras.length){g.extras=extras;record(g)}
        w.fuseBatches.set(p.call,new Map(names.entries()))
        return {tasks}
      }
      if(p.action==='reserve')return reserve(w,{call:p.call,index:p.index,base:p.base,level:p.level,model:p.model})
      if(p.action==='releaseSpawn'){
        for(const [key,slot] of reservations)if(slot.sid===w.sid&&slot.call===p.call&&slot.index===p.index)reservations.delete(key)
        return true
      }
      if(p.action==='reuseWorker'){
        const g=group(w.sid),id=p.subagentId
        const item=g?.workers.find(a=>a.id===id)
        if(!item||working(item)||!active(g)||stopping.has(g.id)||owners.get(g.sid)!==w)throw Error('只能续办已结束的本组三级')
        const name=item.assignment||id
        if(g.workers.some(a=>a!==item&&(a.assignment||a.id)===name&&working(a)))throw Error('同一职责仍有三级在执行')
        const c=config(w)
        const plan=g.plan?grantedWorker(g,name,c):undefined
        const model=route(choose(c,'worker',plan?.profile?.route))
        if(plan?.profile?.tier&&route(c.tiers[plan.profile.tier])!==model)throw Error('原三级模型档位已变化，请重新派单')
        if(plan?.agent==='scout'||item.agent==='scout')throw Error('只读核查请按原职责重新派发，避免恢复时改变工具范围')
        if(item.profile&&!roles.allowed(c,'worker').includes(item.profile.autonomy))throw Error('三级自主程度授权已变化，请重新派单')
        if(!roles.sameWorker(plan?.profile,item.profile))throw Error('三级角色已变化，请按新工单重新派发')
        if(g.workers.findLast(a=>(a.assignment||a.id)===name)!==item)throw Error('请续办该职责最近一次执行的三级')
        const expected=model+(['auto','delegate',...managedDepths].includes(c.worker.level)?'':':'+c.worker.level)
        if(item.resolvedThinkingLevel && !['auto','delegate',item.resolvedThinkingLevel].includes(c.worker.level))throw Error('原三级思考强度已变化，请按原工单重新派发')
        const matches=typeof item.model==='string'&&(item.model===model||item.model.startsWith(model+':'))
        if((w.fuseTaskModel||'')!==(model?expected:'')||model&&item.model&&!matches)throw Error('原三级和当前恢复模型不一致，请按原工单重新派发')
        reserve(w,{call:p.call,resumeId:id,assignment:name,base:item.model,model})
        w.fuseCancelled?.delete(id)
        w.fuseWaking.set(id,{status:item.status,call:p.call,since:Date.now()})
        item.status='pending';record(g)
        return true
      }
      if(p.action==='reuseFailed'){
        const g=group(w.sid),pending=w.fuseWaking?.get(p.subagentId)
        if(!g||!pending||pending.call!==p.call)return
        w.fuseWaking.delete(p.subagentId)
        release(w.sid,p.subagentId)
        const row=g.workers.find(a=>a.id===p.subagentId)
        if(row)row.status=pending.status
        if(checks.has(w))settled(w)
        record(g)
        return
      }
      if(['cancelWorker','steerWorker','workerStatus'].includes(p.action)){
        const g=group(w.sid)
        if(!g||!active(g)||w.closing||owners.get(w.sid)!==w||stopping.has(g.id))throw Error('只能由所属二级管理本组三级')
        const ticket=g.ticket
        if(p.action==='workerStatus'){
          const {live,jobs}=await activity(w)
          const now=Date.now()
          return {running:[...live.keys()],backgroundJobs:jobs,workers:g.workers.map(a=>({
            id:a.id,status:live.get(a.id)?.status||a.status,assignment:a.assignment,current:a.ticket===g.ticket,
            ...(live.has(a.id)?{lastTool:a.lastTool,elapsedMs:a.startedAt&&now-a.startedAt,sinceEventMs:a.lastEventAt&&now-a.lastEventAt}:{})
          }))}
        }
        const id=checkText(p.subagentId,256)
        if(p.action==='steerWorker'){
          if(!(await roster(w)).has(id)||ticket!==g.ticket||stopping.has(g.id))throw Error('本组没有该运行中的三级任务')
          return w.send({type:'steer_subagent',subagentId:id,message:checkText(p.message,16000)})
        }
        await cancelWorkers(w,id)
        if(ticket===g.ticket){
          release(w.sid,id)
          const row=g.workers.find(a=>a.id===id)
          w.fuseWaking?.delete(id)
          if(row&&working(row))row.status='aborted'
          record(g)
        }
        return {subagentId:id,cancelled:true}
      }
      if(!['dispatch','steer','stop','list','resume','archive'].includes(p.action)||(!config(w).enabled&&!['stop','archive'].includes(p.action)))throw Error('此 Fuse 操作不可用')
      return control(w,p,true)
    }
  }
  function closed(w){invalidate(w);release(w.sid);outbox.detach(w.sid);const g=group(w.sid);if(g)complete(g,'interrupted','二级会话连接中断，需核对执行结果')}
  function abortCaptain(w,abort){
    const g=group(w.sid)
    return g&&!stopping.has(g.id)?stop(g,abort):abort()
  }
  return {attach,observe,interrupt,closed,group,config,abortCaptain,editProject,api:{fuseState,fuseSettings,fuseLinks,fuseArchive,fuseControl:({id,...p})=>control(requireWorker(id),p)}}
}
module.exports={createFuse,validate,defaults,choose}
