'use strict'
const fs=require('node:fs/promises')
const path=require('node:path')
const active=item=>['starting','started','pending','running','in_progress','recovering'].includes(item.status)
const changed=()=>Error('对话或其进程已变化，请刷新列表后重试')
const busy=()=>Error('此对话仍有任务或排队消息，请等待完成或先停止任务')

module.exports=function createSessionDeletion({call,send,ompPath,hasPanel,storageDir,history=require('./history.cjs')({call,ompPath})}){
  const pending=new Set()
  async function status(id){
    let snapshot
    try{snapshot=await call('shutdownStatus')}
    catch(error){
      if(!/未知操作.*shutdownStatus/.test(error.message))throw error
      const [workers,native,terminals]=await Promise.all([call('workers'),call('nativeModes'),call('terminals')])
      snapshot={workers,native,terminals:terminals.map(t=>({id:t.id??t[0]}))}
    }
    const matches=item=>item.id===id||item.sid===id
    if(snapshot.native.some(matches))throw Error('请先退出此对话的 OMP 原生模式')
    if(snapshot.terminals.some(matches))throw Error('请先关闭此对话的活动终端')
    if(hasPanel(id))throw Error('请先关闭此对话的独立窗口')
    const found=snapshot.workers.filter(matches)
    if(found.length>1)throw changed()
    const w=found[0]
    if(w?.busy)throw busy()
    if(w&&(w.closing||w.id!==id||w.sid!==id||!Number.isInteger(w.pid)))throw changed()
    return w
  }
  async function release(worker){
    const {id,sid,pid,turn}=worker,expected={id,sid,pid,turn}
    const rpc=type=>call('rpc',{id,expected,cmd:{type}})
    const [state,agents,jobs,fuse]=await Promise.all([rpc('get_state'),rpc('get_subagents'),call('nativeJobs',{id}),call('fuseState',{id})])
    if(state.isStreaming||state.isCompacting||state.isSettled===false||state.hasPendingAsyncWork||state.queuedMessageCount||
      state.queuedMessages?.followUp?.length||state.queuedMessages?.steering?.length||
      (agents.subagents??agents).some(active)||jobs.some(active)||fuse.groups.some(active))throw busy()
    const current=await status(id)
    if(!current||current.pid!==pid||current.turn!==turn)throw changed()
    send({type:'workerDraining',id,sid})
    try{await call('release',{id,expected,interrupt:false})}
    catch(error){send({type:'workerDrainCancelled',id,sid});throw error}
    send({type:'workerDetached',id,sid})
  }
  async function remove({id,sid=id,cwd,source,file,fresh,pid}){
    if(source!=='omp'||typeof id!=='string'||!/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(id)||sid!==id||
      typeof cwd!=='string'||!path.isAbsolute(cwd)||(file!=null&&(typeof file!=='string'||!path.isAbsolute(file))))throw changed()
    if(pending.has(id))throw Error('正在删除此对话，请稍候')
    pending.add(id)
    try{
      const worker=await status(id)
      if(worker?.pid!==pid)throw changed()
      const request={id,cwd,file,fresh:!file&&(fresh===true||!!worker)}
      const primary=storageDir && process.env.FORGE_SQL_PRIMARY==='1'
      if(primary) {
        if(worker)await release(worker)
        if(await status(id))throw changed()
        const fileDeleted=await call('removeArchivedConversation',request)
        send({type:'sessionDeleted',id})
        return {fileDeleted}
      }
      let target=await history.deletionTarget(request)
      if(worker){
        await release(worker)
        // OMP may persist the first journal or flush its tail on graceful exit.
        target=await history.deletionTarget({...request,...(target&&{file:target.file})})
      }
      if(await status(id))throw changed()
      await history.verifyLease(id)
      if(target){
        const now=await fs.lstat(target.file),before=target.stat
        if(!now.isFile()||now.ino!==before.ino||now.ctimeMs!==before.ctimeMs||now.size!==before.size)throw changed()
        // Persist the intent before unlink. On a crash, the SQL worker only
        // removes the matching UUID once the verified native file is gone.
        let marker
        if(storageDir && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
          marker=path.join(storageDir,'conversation-deletions',id+'.json')
          await fs.mkdir(path.dirname(marker),{recursive:true})
          await fs.writeFile(marker,JSON.stringify({id,file:target.file}),{flush:true})
        }
        try {
          const last=await fs.lstat(target.file)
          if(last.ino!==now.ino||last.ctimeMs!==now.ctimeMs||last.size!==now.size)throw Object.assign(changed(),{code:'CHANGED'})
          await fs.unlink(target.file)
        } catch(error) {
          if(marker)await fs.rm(marker,{force:true})
          if(error.code==='CHANGED')throw error
          throw Error('无法删除对话记录，请检查文件占用或权限后重试')
        }
        if(marker)await call('refreshConversationStorage').catch(()=>{})
      }
      send({type:'sessionDeleted',id})
      return {fileDeleted:!!target}
    }finally{pending.delete(id)}
  }
  return {remove,has:id=>pending.has(id),get busy(){return pending.size>0}}
}
