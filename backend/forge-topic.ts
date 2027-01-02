// Only consider fresh input. A tool continuation, a reply receipt or an async
// job finishing does not start another board read. Contacts can start a task
// without before_agent_start, and a queued user can arrive mid-run.
function taskIndex(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'assistant' || m.role === 'compactionSummary') break
    if (m.synthetic || m.excludeFromContext) continue
    if (m.role === 'user' && m.attribution !== 'agent' ||
        m.role === 'custom' && (m.customType === 'forge-contact' || m.customType === 'forge-schedule' || m.attribution === 'user')) return i
  }
  return -1
}

export function registerTopicBrief(pi, request) {
  let state
  function start(ctx, reset) {
    state = {sid:ctx.sessionManager.getSessionId(),reset}
  }
  function reset(_event,ctx) {
    if (ctx.agent.kind === 'main') start(ctx,false)
  }
  pi.on('session_start', reset)
  pi.on('session_switch', reset)
  pi.on('session_compact', (_event,ctx)=>{
    if (ctx.agent.kind === 'main') start(ctx,true)
  })
  pi.on('session_shutdown', (_event,ctx)=>{
    if (ctx.agent.kind === 'main') state = undefined
  })
  pi.on('context', async ({messages},ctx)=>{
    if (ctx.agent.kind !== 'main' || ctx.isIdle() || !messages.length) return
    const current = state
    if (!current || current.sid !== ctx.sessionManager.getSessionId()) return
    const index = taskIndex(messages)
    if (index < 0 && !current.reset && !current.pending) return
    const task = messages[index]
    const key = task?.details?.ticket ?? task?.timestamp ?? index
    if (!current.pending || index >= 0 && key !== current.key) {
      if (key === current.key) return
      current.key = key
      // Old or disconnected hosts must never hold up an ordinary conversation.
      const brief = await request(ctx,{action:'topic',topic:{op:'brief',reset:current.reset}}).catch(()=>undefined)
      if (state !== current || current.key !== key || current.sid !== ctx.sessionManager.getSessionId()) return
      current.pending = brief?.text ? brief : undefined
      if (!current.pending) {
        if (brief) current.reset = false
        return
      }
    }
    // Project into a single provider request, never the journal, user prompt,
    // or a persistent system message. Preserve the final task as the last input.
    const next = messages.slice()
    next.splice(index < 0 ? next.length : index,0,{
      role:'user',attribution:'agent',synthetic:true,timestamp:task?.timestamp ?? Date.now(),
      content:current.pending.text
    })
    return {messages:next}
  })
  pi.on('message_end', ({message},ctx)=>{
    if (ctx.agent.kind !== 'main' || !state?.pending || state.sid !== ctx.sessionManager.getSessionId() ||
        message.role !== 'assistant' || ['error','aborted','cancelled'].includes(message.stopReason)) return
    // A failed provider request can be retried. A successful tool call already
    // proves delivery, even if the remaining work later fails or is cancelled.
    const {groupId,version} = state.pending
    state.pending = undefined
    state.reset = false
    return request(ctx,{action:'topic',topic:{op:'ack',groupId,version}}).catch(()=>undefined)
  })
}
