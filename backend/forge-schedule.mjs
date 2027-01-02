export function registerSchedule(pi, request) {
  const z = pi.zod
  // Command mode requires re-enabling an extension as a native tool, just
  // like forge_chat. Respect the tool selection made at session startup.
  let available = false
  pi.on('session_start',async (_event,ctx)=>{
    const tools = pi.getActiveTools()
    available = ctx.agent.kind === 'main' && tools.includes('forge_schedule')
    if (tools.includes('forge_schedule')) await pi.setActiveTools(tools.filter(t=>t !== 'forge_schedule'))
  })
  async function enable(ctx) {
    if (!available || ctx.agent.kind !== 'main') return
    const tools = pi.getActiveTools()
    if (!tools.includes('forge_schedule')) await pi.setActiveTools([...tools,'forge_schedule'])
  }
  pi.registerTool({
    name:'forge_schedule', label:'定时任务',
    description:'按用户要求在本对话创建、查看或取消定时任务。create 的 message 写清到时要执行的任务、依据和限制。首次时间二选一：afterSeconds 延迟秒数（半小时填 1800），或 at 用 ISO 日期时间，不带时区按本机时间。默认单次，用户明确要求重复时加 everySeconds（至少 60 秒）。创建后告知本地时间并结束等待，不用 sleep、wait 或轮询。到时后台唤醒本对话，忙时顺延，关机或后台退出期间错过的任务下次启动补一次。list 查询本对话任务，cancel 按 id 取消。',
    parameters:z.object({action:z.enum(['create','list','cancel']),id:z.string().optional(),message:z.string().optional(),
      afterSeconds:z.number().int().min(1).optional(),at:z.string().optional(),everySeconds:z.number().int().min(60).optional()}),
    async execute(callId,params,signal,_update,ctx) {
      signal?.throwIfAborted()
      if (ctx.agent.kind !== 'main') throw Error('仅当前普通主会话能管理定时任务')
      const result = await request(ctx,{...params,callId,origin:ctx.sessionManager.getLeafId()},signal)
      return {content:[{type:'text',text:JSON.stringify(result)}],details:result}
    }
  })
  return enable
}

export async function wakeSchedule(pi,ctx,task) {
  const { id, origin, due, message, everySeconds } = task
  const ticket = `${id}/${due}`
  if (!ctx.isIdle() || ctx.hasPendingMessages()) return {busy:true}
  const branch = ctx.sessionManager.getBranch()
  if (branch.some(entry=>{
    const m = entry.message ?? entry
    return m.customType === 'forge-schedule' && m.details?.ticket === ticket
  })) return {accepted:true}
  // An empty conversation has only its root, shared by all subsequent turns.
  if (origin !== `root:${task.sid}` && !branch.some(entry=>entry.id === origin)) return {error:'当前分支不包含原定时指令，已暂停'}
  const time = new Date(due).toLocaleString('zh-CN',{hour12:false})
  const repeat = everySeconds ? `每 ${everySeconds} 秒重复，后续由后台安排` : '单次'
  const trigger = task.runNow ? '用户要求提前执行定时任务，原定' : '定时任务到期'
  const content = `${trigger}（${time}，${repeat}，ID ${id}）。现在执行下列已安排的任务并在本对话汇报，遵守用户后续更改和当前权限，不要重新创建同一定时任务。\n${message}`
  await pi.sendMessage({customType:'forge-schedule',display:true,attribution:'agent',details:{ticket,id,due},content},
    {deliverAs:'followUp',triggerTurn:true})
  return {accepted:true}
}
