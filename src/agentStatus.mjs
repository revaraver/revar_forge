export const agentKey = item => item?.subagentId ?? item?.id
export const fuseStatuses = {
  inactive: '已结束', starting: '启动中', started: '已启动', running: '运行中', recovering: '恢复中', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断',
  pending: '等待中', in_progress: '进行中', paused: '已暂停', parked: '已挂起', idle: '空闲', error: '出错', aborted: '已停止', stopped: '已停止', done: '已完成'
}
export const effortLabels = { auto:'自动', off:'关闭', minimal:'最低', low:'低', medium:'中', high:'高', xhigh:'极高', max:'最大', ultra:'超高', persistent:'持续', inherit:'继承' }

// OMP 19.6 publishes the selected route under progress. modelOverride is
// a list of candidates and can differ from the model that actually ran.
const resolvedRoute = item => item?.progress?.resolvedModelIdentity || item?.progress?.resolvedModel || item?.resolvedModelIdentity || item?.resolvedModel
const routeName = route => typeof route === 'string' ? route : [route?.provider, route?.id || route?.name].filter(Boolean).join('/')
const routeLevel = raw => raw.match(/:(auto|off|minimal|low|medium|high|xhigh|max|ultra|persistent)$/)?.[1]
export function agentRuntime(item) {
  const p = item?.progress ?? item
  const raw = routeName(resolvedRoute(item) || item?.model || item?.modelId)
  const suffix = routeLevel(raw)
  const model = suffix ? raw.slice(0,-suffix.length-1) : raw
  const level = p?.resolvedThinkingLevel || item?.resolvedThinkingLevel || p?.thinkingLevel || item?.thinkingLevel || suffix
  return {model, level:typeof level === 'string' ? level : ''}
}
export const running = item => ['started','starting','running','recovering','in_progress','pending'].includes(item?.status)
export const agentList = result => Array.isArray(result?.subagents) ? result.subagents : Array.isArray(result) ? result : null

// get_subagents is the live registry. The ledger also holds finished tasks and
// may lack start events after a captain is reused. Keep history out of live counts.
export function mergeWorkers(history, live) {
  if (!live) return history
  const rows = new Map(history.map(w => [w.id, running(w) ? {...w, status:'inactive'} : w]))
  for (const agent of live) {
    const id = agentKey(agent)
    if (!id) continue
    const old = rows.get(id)
    const resolved = resolvedRoute(agent)
    const fallback = old?.model || agent.model || agent.modelId
    rows.set(id, {...old, id, status:agent.status ?? agent.progress?.status ?? old?.status,
      model:resolved || fallback,
      resolvedThinkingLevel:agent.progress?.resolvedThinkingLevel || agent.resolvedThinkingLevel || old?.resolvedThinkingLevel,
      thinkingLevel:agent.progress?.thinkingLevel || agent.thinkingLevel || old?.thinkingLevel || (resolved && fallback && routeLevel(routeName(fallback))),
      task:old?.task || agent.description || agent.label})
  }
  return [...rows.values()]
}

export function counts(groups) {
  let captains = 0, total = 0, workers = 0, errors = 0
  for (const group of groups) {
    if (running(group)) captains++
    if (problem(group)) errors++
    total += group.workers.length
    for (const worker of group.workers) {
      if (running(worker)) workers++
      if (problem(worker)) errors++
    }
  }
  return { captains, workers, total, errors }
}
export const problem = item => ['failed', 'interrupted', 'error'].includes(item.status)
