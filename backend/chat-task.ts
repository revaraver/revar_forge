import { referenceBlocks } from './forge-chat.ts'

// Capture the owner only. Dispatch goes through the enabled, approval-wrapped
// tool in that session, never the raw factory or another session's registry.
const owners = new WeakMap()
const pending = new Map()

export function bindChatTasks(tools) {
  const create = tools.task
  tools.task = session => {
    if (session.sessionManager && !session.taskDepth && !session.advisor && !session.tanFork)
      owners.set(session.sessionManager,session)
    return create(session)
  }
}

// A task prompt is text only. Inject the selected blocks into the child's
// first request as a journalled custom message, outside @file expansion.
export function registerTaskReferences(pi) {
  pi.on('before_agent_start',({prompt},ctx)=>{
    if (!pending.size || ctx.agent.kind !== 'sub' || ctx.agent.depth !== 1) return
    const key = /\[forge-ref:([a-f0-9-]{36})\]/.exec(prompt)?.[1]
    const ref = key && pending.get(key)
    if (!ref || ref.parent !== ctx.agent.parentId || (ref.child && ref.child !== ctx.agent.id)) return
    ref.child = ctx.agent.id
    return {message:{customType:'forge-task-references',attribution:'agent',display:true,content:ref.blocks}}
  })
}

export async function dispatchChatTask(pi,ctx,item,matches,started,signal) {
  if (ctx.agent.kind !== 'main' || process.env.FORGE_FUSE_CAPTAIN === '1') throw Error('仅普通主会话可以接收直派')
  const owner = owners.get(ctx.sessionManager)
  const task = owner?.getToolForEvalBridge?.('task')
  if (!task || !pi.getActiveTools().includes('task') || owner.getPlanModeState?.()?.enabled || owner.isDisposed?.())
    throw Error('目标会话当前不允许直接使用 task')
  const {ticket,sourceId,agent,name,message,refs} = item
  const manager = owner.asyncJobManager
  const ref = refs?.length ? {parent:ctx.agent.id,blocks:referenceBlocks(refs),child:undefined} : undefined
  const assignment = `来自普通对话 session://${sourceId} 的直派任务。遵守目标会话权限，禁止继续转派。${ref ? `[forge-ref:${ticket}]` : ''}\n${message}`
  if (ref) pending.set(ticket,ref)
  try {
    const result = await task.execute('forge-dispatch-'+ticket,{agent,name,task:assignment},signal,undefined,owner.getToolContext())
    const details = result.details, jobId = details?.async?.jobId
    if (!jobId) {
      const row = details?.results?.[0]
      const text = result.content.filter(b=>b.type==='text').map(b=>b.text).join('\n')
      if (result.isError || !row || row.exitCode !== 0 || row.error || row.aborted) throw Error(text || '目标未能启动子代理')
      if (ref && !ref.child) throw Error('子代理已结束，未确认参考资料送达，请核对任务记录')
      return {status:'completed',agentId:row.id,reply:text}
    }
    const job = manager.getJob(jobId)
    if (!job || job.ownerId !== ctx.agent.id || job.type !== 'task') throw Error('无法确认直派任务归属，请核对目标会话')
    // Claim only this job's delivery. Other tasks and normal chat answers
    // continue to wake their own session as usual.
    manager.watchJobs([jobId])
    try {
      started({agentId:job.agentId,jobId})
      await job.promise
      if (!matches() || manager.getJob(jobId) !== job) throw Error('目标会话或子代理已切换，请核对任务记录')
      manager.consumeJobResults([jobId])
      if (job.status !== 'completed') return {status:job.status==='cancelled'?'cancelled':'failed',error:job.errorText || '子代理未完成'}
      if (ref && !ref.child) throw Error('子代理已结束，未确认参考资料送达，请核对任务记录')
      return {status:'completed',reply:job.resultText}
    } finally { manager.unwatchJobs([jobId]) }
  } finally { if (ref) pending.delete(ticket) }
}
