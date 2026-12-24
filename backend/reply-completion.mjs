// Main process sound and renderer inbox must agree on the end of a reply.
// OMP can yield several times. The settlement frame and the daemon's idle
// notification can arrive in either order. Never keep the transcript here.
export function createReplyTracker() {
  const turns = new Map(), busy = new Set()
  function snapshot(workers) {
    for (const worker of workers) if (worker.busy || worker.pending?.length) busy.add(worker.id)
  }
  function observe(event) {
    const { id, frame: f } = event
    if (event.type === 'disconnect') { turns.clear(); busy.clear(); return }
    if (!id) return
    let turn = turns.get(id)
    if(event.fuseQuiet || f?.type==='forge_fuse_stop'){
      turns.delete(id)
      if(event.type==='worker'&&!event.busy)busy.delete(id)
      return
    }
    if(f?.type==='forge_fuse_result'){
      turn={settled:true,answered:true,verified:true}
      turns.set(id,turn)
      if(busy.has(id))return
      turns.delete(id)
      return {completed:true}
    }
    if (event.type === 'worker') {
      if (event.closed) { busy.delete(id); turns.delete(id); return }
      if (event.busy || event.pending?.length) { busy.add(id); return }
      busy.delete(id)
    } else if (event.type === 'rpc') {
      switch (f.type) {
        case 'message_start':
          if (!['assistant','user'].includes(f.message?.role)) return
          // A new message supersedes any candidate from a previous yield.
          turns.delete(id)
          return
        case 'agent_start': case 'auto_retry_start': case 'tool_execution_start':
          turns.delete(id)
          return
        case 'message_end':
          if (f.message?.role !== 'assistant') return
          turns.set(id, result(f.message))
          return
        case 'agent_end': {
          if (f.isTerminal === false || f.awaitingAsyncWork || f.yielded === false) {
            turns.delete(id)
            return
          }
          const last = f.messages?.findLast(m => m.role === 'assistant')
          if (last) turn = result(last)
          if (f.error) turn = { error: f.error }
          if (!turn) return
          // Pre-settlement OMP versions only provided agent_end and worker idle.
          turn.settled = f.isTerminal == null
          turns.set(id, turn)
          break
        }
        case 'prompt_result':
          if (f.agentInvoked === false) return
          if (f.status === 'aborted' || f.status === 'cancelled') { turns.delete(id); return }
          if (f.sessionSettled === false) return
          if (f.error || ['error','failed'].includes(f.status)) {
            turn = { error: f.error || turn?.error || '执行失败' }
            turns.set(id, turn)
          }
          // Failed requests can still be picked up by automatic recovery on
          // session_settled. A successful explicit settlement is authoritative.
          if (!turn || f.sessionSettled !== true || turn.error) return
          turn.settled = true
          break
        case 'session_settled':
          if (!turn) return
          turn.settled = true
          break
        case 'forge_recovery':
          if (!turn) return
          turn.recovering = !!f.state?.busy
          break
        default: return
      }
    } else return
    if (!turn?.settled || turn.recovering || busy.has(id)) return
    turns.delete(id)
    if (turn.error) return { error: turn.error }
    if (turn.answered && (!event.fuseManaged || turn.verified)) return { completed: true }
  }
  return { observe, snapshot }
}

function result(message) {
  if (message.stopReason === 'error') return { error: message.errorMessage || '执行失败' }
  return { answered: !['aborted','toolUse','cancelled'].includes(message.stopReason) }
}
