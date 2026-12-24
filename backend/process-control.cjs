'use strict'
const {execFile}=require('node:child_process')
const {promisify}=require('node:util')
const execute=promisify(execFile)

// Use the broker that owns the child process. Never stop a process by PID or
// remove a lock file. This also works with already-running protocol 2 brokers.
module.exports=function processControl({call,send,ompPath}){
  const operations=new Map()
  const changed=()=>Error('会话进程或任务已变化，请刷新状态后重试')
  async function current({id,sid,pid}){
    const worker=(await call('workers')).find(w=>w.id===id)
    if(!worker||!sid||!Number.isInteger(pid)||worker.pid!==pid||worker.sid!==sid)throw changed()
    return worker
  }
  async function verifyUnlocked(sid){
    const {stdout}=await execute(ompPath,['session','lease','--json','--',sid],{env:require('./engine.cjs').engineEnv(),windowsHide:true,timeout:12000})
    const {held,unknown}=JSON.parse(stdout)
    if(!Array.isArray(unknown)||!Array.isArray(held)||unknown.includes(sid))throw Error('进程已退出，无法确认会话锁状态')
    if(held.includes(sid))throw Error('本地进程已退出，但会话已被其他进程占用')
  }
  function observe(event){
    if(event.type!=='worker')return
    const op=operations.get(event.id)
    if(op&&event.pid===op.pid&&!event.busy)op.settled.resolve()
  }
  async function run({id,sid,pid,action,interrupt=false}){
    if(!['stop','close','restart'].includes(action))throw Error('未知会话操作')
    if(operations.has(id))throw Error('正在处理这个会话，请稍候')
    const expected={id,sid,pid},settled=Promise.withResolvers()
    operations.set(id,{pid,settled})
    let queue,closed=false,timer
    try{
      const worker=await current(expected)
      if((await call('nativeModes')).some(mode=>mode.id===id||mode.sid===sid))throw Error('请从 OMP 原生终端退出此会话')
      const fresh=await current(expected)
      if(fresh.busy&&!interrupt)throw changed()
      if(action!=='stop')send({type:'workerDraining',id,sid})
      if(fresh.busy){
        // An outstanding approval can stall an RPC indefinitely. Only a user
        // who confirmed process shutdown may proceed to a guarded release.
        const abort=call('rpc',{id,expected,cmd:{type:'abort_and_restore_queue'}})
        const deadline=new Promise(resolve=>{timer=setTimeout(()=>resolve(null),8000)})
        queue=await Promise.race([abort,deadline])
        clearTimeout(timer)
        if(!queue){
          if(action==='stop')throw Error('停止请求尚未得到确认，请检查任务状态')
          queue={truncated:true}
        }else if((await current(expected)).busy){
          await Promise.race([settled.promise,new Promise(resolve=>{timer=setTimeout(resolve,6000)})])
        }
      }
      const latest=await current(expected)
      if(action==='stop'){
        if(latest.busy)throw Error('已请求停止，进程仍有活动任务。可检查任务状态或选择关闭并解锁。')
        return {queue}
      }
      if(latest.busy&&!interrupt)throw changed()
      await call('release',{id,expected,interrupt:!!queue&&latest.busy})
      closed=true
      if(action==='close'){
        send({type:'workerDetached',id,sid})
        await verifyUnlocked(sid)
        return {queue}
      }
      // A never-written conversation has no journal to --resume. In that case
      // start a fresh worker with its original UUID, preserving the draft key.
      const hasJournal=(await call('history')).some(row=>row.id===sid)
      if(!hasJournal&&id!==sid)throw Error('未找到分支记录，已保留原会话')
      await call('connect',{id,sid:hasJournal?sid:undefined,cwd:worker.cwd})
      const next=(await call('workers')).find(w=>w.id===id&&w.sid===sid)
      if(!next?.pid)throw Error('未能确认新进程已连接')
      send({type:'reload',id,sid})
      return {queue,pid:next.pid}
    }catch(e){
      if(closed&&action==='restart')send({type:'workerDetached',id,sid})
      else if(!closed&&action!=='stop')send({type:'workerDrainCancelled',id,sid})
      return {queue,error:e.message}
    }finally{
      clearTimeout(timer);operations.delete(id)
      send({type:'reloadList'})
    }
  }
  return {run,observe,has:id=>operations.has(id),get busy(){return operations.size>0}}
}
