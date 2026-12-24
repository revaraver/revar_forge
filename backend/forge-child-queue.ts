// OMP 19.6's steer_subagent hard-codes "steer". Use the very same live
// session and native queues, after checking its parent-owned RPC snapshot.
export async function childQueue(pi, { subagentId, sessionFile, action, message, queue }) {
  const registry = pi.pi.AgentRegistry?.global()
  if (!registry) throw Error('当前引擎未提供子代理队列接口')
  const ref = registry.get(subagentId)
  const child = ref?.session
  if (!sessionFile || ref?.kind !== 'sub' || ref.status !== 'running' || ref.sessionFile !== sessionFile || !child) {
    throw Error('子代理已结束、切换或尚未就绪，请刷新后重试')
  }
  function state() {
    const { steering, followUp } = child.getQueuedMessages()
    return { steering, followUp }
  }
  if (action === 'state') return state()
  if (typeof message !== 'string' || !message.trim()) throw Error('子代理消息不能为空')
  if (action === 'remove' || action === 'promote') {
    if (action === 'promote') {
      if (!child.promoteQueuedMessage) throw Error('独立线程中的排队消息无法提升，仍将按原顺序处理')
      const promoted = child.promoteQueuedMessage(message)
      return { ...state(), promoted }
    }
    if (!['steering', 'followUp'].includes(queue)) throw Error('无效的子代理队列')
    if (!child.removeQueuedMessage) throw Error('独立线程中的消息无法撤回，仍将按原顺序处理')
    const removed = child.removeQueuedMessage(message, queue)
    return { ...state(), removed }
  }
  if (action !== 'steer' && action !== 'followUp') throw Error('无效的子代理消息操作')
  // As in handleRpcSteerSubagent, wait for admission, never for the whole
  // model turn. A dropped prompt must leave the draft recoverable.
  const accepted = Promise.withResolvers<void>()
  const off = child.subscribe(event => {
    if (event.type === 'agent_start') accepted.resolve()
  })
  try {
    child.prompt(message, { streamingBehavior: action, throwOnDrop: true })
      .then(() => accepted.resolve(), error => accepted.reject(error))
    await accepted.promise
    return state()
  } finally { off() }
}
