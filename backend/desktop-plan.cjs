'use strict'
const {setTimeout:delay}=require('node:timers/promises')
const labels={restartAll:'重启',quitAll:'退出',update:'安装更新'}
const busy=s=>s.workers.some(w=>w.busy||w.closing)||s.terminals.length>0||s.native.length>0||s.nativeClients>0
const identity=w=>({id:w.id,sid:w.sid,pid:w.pid,...(w.turn!=null&&{turn:w.turn})})
const same=(a,b)=>a.id===b.id&&a.sid===b.sid&&a.pid===b.pid&&a.turn===b.turn
const changed=()=>Error('运行中的会话或终端已变化，已暂停操作。请重新确认。')
const activeTask=w=>w.busy&&!w.closing
const matchTerminal=(a,b)=>a.id===b.id&&a.key===b.key&&a.pid===b.pid
const timeout=Symbol('timeout')
async function bounded(promise,ms){
  let timer
  try{return await Promise.race([promise,new Promise(resolve=>{timer=setTimeout(()=>resolve(timeout),ms)})])}
  finally{clearTimeout(timer)}
}

// A plan belongs to this desktop, not the settings panel. Cancelling the plan
// also invalidates any in-flight observation of an idle broker.
module.exports=function createDesktopPlan({call,ask,prepare,finish,notify,report,locked,updateTarget,
  interval=1100,grace=8500,closeGrace=3000}){
  let plan=null,timer,oldProtocol=false
  function set(action,stage){
    clearTimeout(timer)
    plan=action?{action,stage}:null
    notify(plan)
  }
  function cancel(){
    if(plan?.stage!=='waiting')return false
    set(null);return true
  }
  async function status(){
    if(!oldProtocol){
      try{return await call('shutdownStatus')}
      catch(error){
        // A desktop-only restart can retain a previous protocol-2 broker.
        if(!/未知操作.*shutdownStatus|上一版后台/.test(error.message))throw error
        oldProtocol=true
      }
    }
    const {legacy}=await call('brokerStatus')
    const [workers,native,rows]=await Promise.all([call('workers'),call('nativeModes'),legacy?call('liveTerminals'):call('terminals')])
    const terminals=legacy?Array.from({length:rows},()=>({})):rows.map(t=>({id:t.id??t[0],key:t.key??t[1],pid:t.pid}))
    return {workers,native,terminals,legacy,version:0}
  }
  async function describe(s){
    const work=s.workers.filter(activeTask),closing=s.workers.filter(w=>w.closing)
    const counts=await Promise.all(work.map(async w=>{
      try{
        const r=await bounded(call('rpc',{id:w.id,expected:identity(w),cmd:{type:'get_subagents'}}),800)
        if(r===timeout)return null
        return (r.subagents??r).filter(a=>['started','pending','running','in_progress'].includes(a.status)).length
      }catch{return null}
    }))
    const agents=counts.reduce((sum,n)=>sum+(n||0),0)
    const terms=s.terminals.filter(t=>!s.native.some(m=>m.id===t.id&&m.key===t.key))
    const lines=[`运行中会话 ${work.length} 个，子代理${counts.includes(null)?'数量未完全确认':' '+agents+' 个'}。`,
      `活动终端 ${terms.length} 个，原生会话 ${s.native.length} 个。`]
    if(closing.length)lines.push(`另有 ${closing.length} 个会话进程正在关闭。`)
    if(s.nativeClients)lines.push(`请先退出 ${s.nativeClients} 个独立版原生 CLI。`)
    const names=work.slice(0,4).map(w=>(w.title||w.sid||w.id).replace(/[\r\n\t]/g,' ').slice(0,54))
    if(names.length)lines.push(names.join('、')+(work.length>names.length?' 等':''))
    return lines.join('\n')
  }
  function validate(before,now){
    if(now.workers.some(w=>(w.busy||w.closing)&&!before.workers.some(v=>same(v,w)&&(v.busy||v.closing)))||
       now.terminals.some(t=>!before.terminals.some(v=>matchTerminal(t,v)))||
       now.native.some(m=>!before.native.some(v=>m.id===v.id&&m.key===v.key)))throw changed()
  }
  async function confirm(action,s){
    if(action==='update'){
      const {current,version,downgrade}=updateTarget?.()??{}
      const active=busy(s),label=downgrade?'降级':'安装'
      const message=version?`从 v${current} ${downgrade?'降级':'升级'}到 v${version} 并重启？`:'安装已验证的更新并重启？'
      const lines=[]
      if(downgrade)lines.push('请先备份重要会话和设置。降级只替换程序，不会回退数据。旧版可能无法读取新版写入的数据。')
      if(active)lines.push(await describe(s),'任务结束、终端和原生会话关闭后才安装。可在设置或托盘取消等待。')
      lines.push('请先保存未应用的设置。将保存草稿，关闭后台和桌面端，保留当前程序副本。对话和配置保留在原数据目录。',
        downgrade&&version==='0.3.8'
          ?'v0.3.8 无法以普通权限运行。降级后仍以管理员身份启动。'
          :'普通模式下，检查和下载无需提权，仅在安装切换版本时申请管理员权限（UAC）。取消授权会保留当前版本。安装后仍以普通权限启动。管理员模式下重启后仍为管理员。')
      return ask({message,detail:lines.join('\n'),buttons:['取消',active?`等待空闲后${label}`:`${label}并重启`],defaultId:1})
    }
    const label=labels[action],title=action==='restartAll'?'完整重启':'全部退出'
    if(!busy(s))return ask({message:`确定要${title}吗？`,detail:action==='restartAll'
      ?'将安全关闭后台和所有空闲会话，释放会话锁，然后自动重新启动后台与桌面端。已保存的历史、草稿和项目数据会保留。未保存的设置会丢失。'
      :'将关闭桌面端、所有空闲会话和后台，释放会话锁。已保存的历史、草稿和项目数据会保留。未保存的设置会丢失。',buttons:['取消',title]})
    const detail=await describe(s)+'\n\n等待空闲会保留当前工作，全部任务结束且关闭活动终端和原生会话后自动'+(action==='restartAll'?'完整重启后台和桌面端':'退出后台和桌面端')+'。可在托盘或运行状态中取消计划。'+
      (s.legacy?'\n上一版后台不支持批量中断。':s.nativeClients?'':'\n\n立即中断会停止任务，关闭本应用的终端和原生会话。已经执行的操作不会回退。将保存草稿并尝试找回排队消息，未保存的终端内容和设置可能丢失。')
    const buttons=['取消',`等待空闲后${label}`]
    if(!s.legacy&&!s.nativeClients)buttons.push(`立即中断并${label}`)
    return ask({message:`还有工作正在运行，确定要${title}吗？`,detail,buttons,defaultId:1})
  }
  async function force(action,s,targets){
    const label=labels[action]
    if(s.version&&targets.some(w=>!w.forceable))throw changed()
    const response=await ask({message:'正常停止超时，是否强制关闭未响应的会话？',
      detail:`还有 ${targets.length} 个进程未退出。强制关闭可能丢失尚未写入的历史、排队消息或工具结果。已停止的任务不会因取消而恢复。`,
      buttons:['取消',`强制关闭并${label}`]})
    if(response!==1)return false
    const latest=await status();validate(s,latest)
    const left=latest.workers.filter(w=>(w.busy||w.closing)&&targets.some(t=>same(w,t)))
    if(latest.version&&left.some(w=>!w.forceable))throw changed()
    set(action,'forcing')
    await Promise.all(left.map(w=>latest.version?call('forceWorker',identity(w)):
      call('release',{id:w.id,expected:identity(w),interrupt:true})))
    return true
  }
  async function interrupt(action,s){
    const work=s.workers.filter(activeTask)
    if(s.legacy||s.nativeClients||work.some(w=>!w.pid||!w.sid)||s.terminals.some(t=>!t.id||!t.key||!t.pid))throw changed()
    const until=Date.now()+grace
    // Keep listening even while the timeout dialog is open. A late abort reply
    // may contain the only copy of queued text and attachments.
    let writes=Promise.resolve(),saveError
    const pending=new Set()
    const results=await Promise.all(work.map(async w=>{
      pending.add(w)
      const task=call('rpc',{id:w.id,expected:identity(w),cmd:{type:'abort_and_restore_queue'}}).then(queue=>{
        pending.delete(w)
        if(queue&&(queue.steering?.length||queue.followUp?.length||queue.imagesDropped||queue.truncated)){
          writes=writes.then(()=>prepare([{sid:w.sid,queue}])).catch(error=>{
            if(plan?.stage==='stopping'||plan?.stage==='forcing')saveError??=error
            else report(error)
          })
        }
      },error=>{pending.delete(w);return error})
      const result=await bounded(task,grace)
      return {w,error:result===timeout?null:result}
    }))
    await writes
    if(saveError)throw saveError
    let now=await status();validate(s,now)
    for(const {w,error} of results)if(error&&now.workers.some(v=>same(w,v)&&v.busy))throw error
    while(now.workers.some(activeTask)&&Date.now()<until){
      await delay(150);now=await status();validate(s,now)
    }
    const stuck=now.workers.filter(activeTask)
    const proceed=!stuck.length||await force(action,now,stuck)
    await writes
    if(saveError)throw saveError
    if(!proceed)return false
    now=await status();validate(s,now)
    if(now.workers.some(activeTask))throw changed()
    if(now.workers.some(w=>[...pending].some(v=>same(v,w))))throw Error('尚未收到排队消息的恢复结果，已暂停退出。请检查草稿后重试。')
    if(now.terminals.length){
      await Promise.all(now.terminals.map(t=>call('termClose',{id:t.id,key:t.key,expectedPid:t.pid})))
      const deadline=Date.now()+closeGrace
      do{
        now=await status();validate(s,now)
        if(!now.terminals.length&&!now.native.length)break
        await delay(120)
      }while(Date.now()<deadline)
    }
    if(now.terminals.length||now.native.length)throw Error('终端或原生会话尚未退出，已保留后台。请检查运行状态。')
    return true
  }
  async function execute(action,approved){
    if(locked())throw Error('正在处理其他进程操作，请稍后重试')
    set(action,'stopping')
    try{
      await prepare([])
      const current=await status()
      if(approved){
        validate(approved,current)
        if(!await interrupt(action,current))return
      }else if(busy(current))throw changed()
      try{await finish(action)}catch(error){
        if(action==='update'||!/关闭超时/.test(error.message))throw error
        const s=await status(),stuck=s.workers.filter(w=>w.closing)
        if(!s.version||!stuck.length||s.workers.some(activeTask))throw error
        if(await force(action,s,stuck))await finish(action)
      }
    }finally{set(null)}
  }
  function schedule(action){
    set(action,'waiting')
    const ticket=plan
    const check=async()=>{
      let current
      try{current=await status()}catch(error){
        if(plan===ticket){set(null);report(error)}
        return
      }
      if(plan!==ticket)return
      if(busy(current)||locked()){timer=setTimeout(check,interval);return}
      await execute(action).catch(report)
    }
    timer=setTimeout(check,interval)
  }
  async function request(action){
    if(!Object.hasOwn(labels,action))throw Error('无效的桌面操作')
    if((plan&&plan.stage!=='waiting')||locked())throw Error('正在处理进程操作，请稍候')
    const previous=plan
    set(action,'confirming')
    try{
      const s=await status(),choice=await confirm(action,s)
      if(choice===1)return busy(s)?schedule(action):await execute(action)
      if(choice===2&&busy(s)&&action!=='update'&&!s.nativeClients&&!s.legacy)return await execute(action,s)
    }finally{
      if(plan?.stage==='confirming')previous?schedule(previous.action):set(null)
    }
  }
  return {request,cancel,disconnected(){oldProtocol=false},get state(){return plan},get stopping(){return ['stopping','forcing'].includes(plan?.stage)}}
}
