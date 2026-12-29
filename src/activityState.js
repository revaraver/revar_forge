export const recovered = { error: '', failureKind: '', taskError: '', completed: false, unread: false }
export const emptyActivity = { ...recovered, waiting: false, busy: false }

// A refresh can attach mid-turn, without ever seeing agent_start. Repeated
// snapshots of that turn must not erase a terminal error awaiting settlement.
export function workerUpdate(previous, worker) {
  const update = { busy: !!worker.busy, waiting: !!worker.pending?.length }
  if (update.busy && !previous?.busy) Object.assign(update, recovered, { action: '', started: Date.now() })
  if (update.busy || update.waiting) update.unread = false
  return update
}

// Child failures are live alerts while idle. They never decide the parent's
// result or enter the persisted inbox as a failed conversation.
export function taskResult(state, taskError) {
  if (taskError) return { taskError: state.busy || state.error ? '' : taskError }
  return { taskError: '' }
}

// Both the sidebar and the task center filter by the displayed failure state.
// A snapshot may contain failed tasks from any previous turn.
export function visibleActivity(state = emptyActivity, worker, runningTask = false) {
  const busy = !!(state.busy || worker?.busy || runningTask)
  const waiting = !!(state.waiting || worker?.pending?.length)
  const error = busy || waiting ? '' : state.error || state.taskError
  const unread = !busy && !waiting && state.unread
  if (busy === state.busy && waiting === state.waiting && error === state.error && unread === state.unread) return state
  return { ...state, busy, waiting, error, unread }
}

// Old inbox records stored only a flag. Never infer a specific failure from it.
export function inboxState([id, updated, unread, failed, completed, reason, kind, unreadAt, messageAt, lastPrompt]) {
  const error = failed && !completed ? reason || '上次失败（旧记录未保存原因）' : ''
  return [id, { ...emptyActivity, updated, unread, completed, error, failureKind: error ? kind || 'legacy' : '',
    ...(unreadAt && { unreadAt }), ...(messageAt && { messageAt }), ...(lastPrompt && { lastPrompt }) }]
}
export function inboxRecord([id, item]) {
  return [id, item.updated, item.unread, !!item.error, !!item.completed, item.error || '', item.error ? item.failureKind || 'execution' : '',
    item.unreadAt, item.messageAt, item.lastPrompt]
}
// Older daemons reported a Windows shutdown as an execution error even for
// idle workers. Never infer a successful turn from opening the file alone.
const windowsExit = 'OMP 进程已退出 (1073807364)'
export function workerFailureKind(state, event) {
  const kind = event.failureKind || 'execution'
  if (kind !== 'execution' || event.error !== windowsExit) return kind
  if (state?.completed && !state.busy && !state.waiting) return
  return 'interrupted'
}
export function acknowledged(state, opened, lastReplyAt) {
  if (!opened || !state || state.busy || state.waiting) return
  const idleExit = state.failureKind === 'execution' && state.error === windowsExit &&
    lastReplyAt > 0 && lastReplyAt <= state.updated
  if (idleExit || (state.error && ['open','legacy'].includes(state.failureKind))) return {error:'',failureKind:'',unread:false}
  if (state.error && state.unread) return {unread:false}
}
