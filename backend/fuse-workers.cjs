'use strict'
const {setTimeout:delay}=require('node:timers/promises')
const working=a=>['started','starting','pending','running','recovering','in_progress'].includes(a.status)

// Only the daemon supplies the owner. The model can select a child id, never
// another session, a process, a command or an arbitrary background job.
async function registry(w){
  const result=await w.send({type:'get_subagents'})
  const list=Array.isArray(result)?result:result?.subagents
  if(!Array.isArray(list))throw Error('OMP 未返回有效的三级任务名单')
  const live=new Map(),finished=new Map()
  for(const row of list){
    const id=row.subagentId??row.id,status=row.status??row.progress?.status
    if(!id||!status)throw Error('OMP 三级任务缺少标识或状态')
    if(working({status}))live.set(id,{id,status})
    else finished.set(id,status)
  }
  return {live,finished}
}
async function roster(w){return (await registry(w)).live}
async function activity(w){
  const [agents,state]=await Promise.all([registry(w),w.jobs.fuseActivity()])
  if(!Number.isSafeInteger(state?.running)||state.running<0||typeof state.idle!=='boolean')throw Error('无法核实 OMP 后台任务状态')
  return {...agents,jobs:state.running,idle:state.idle}
}
async function cancelWorkers(w,only){
  const live=await roster(w)
  if(only!==undefined&&!live.has(only))throw Error('本组没有该运行中的三级任务')
  const ids=only===undefined?[...live.keys()]:[only]
  const cancelled=w.fuseCancelled??=new Set()
  const errors=[]
  await Promise.all(ids.map(async subagentId=>{
    cancelled.add(subagentId)
    try{
      const result=await w.send({type:'cancel_subagent',subagentId})
      if(!result?.cancelled)cancelled.delete(subagentId)
    }catch(error){cancelled.delete(subagentId);errors.push(error.message)}
  }))
  // OMP acknowledges the request before publishing the terminal lifecycle.
  let remaining=[]
  for(const ms of [0,50,100,200,400,800,1200,1600]){
    if(ms)await delay(ms)
    const next=await roster(w)
    remaining=only===undefined?[...next.keys()]:ids.filter(id=>next.has(id))
    if(!remaining.length)return ids
  }
  for(const id of remaining)cancelled.delete(id)
  throw Error('三级任务尚未确认停止：'+remaining.join('、')+(errors.length?'。'+errors[0]:''))
}
module.exports={working,roster,activity,cancelWorkers}
