// Older records occupy stable indices, so appending live messages never changes
// a bookmark, a tool key or the reading position while a page crosses IPC.
export function attachHistory(entry, api, descriptor) {
  const { token, before } = descriptor, { store } = entry
  const placeholders = store.messages.slice(0,before)
  let pending, closed = false, generation = 0
  const listeners = new Set()
  function repaint() {
    for (const update of listeners) update()
    for (const view of entry.views) view.repaint()
  }
  function loadPage() {
    if (pending) return pending
    const end = history.before, tick = generation
    history.error = ''
    history.loading = true
    repaint()
    pending = api.call('historyPage',{token,before:end}).then(({from,messages}) => {
      if (closed || tick !== generation) return
      if (!Number.isInteger(from) || from < 0 || from >= end || from + messages.length !== end) throw Error('历史页不完整，请重试')
      for (let i = 0; i < messages.length; i++) store.messages[from+i] = messages[i]
      history.before = from
      store.structure++
    }).catch(error => {
      if (closed || generation !== tick) return
      history.error = error.message || '读取历史失败'
      throw error
    }).finally(() => {
      if (generation !== tick) return
      pending = null
      history.loading = false
      if (!closed) repaint()
    })
    return pending
  }
  const history = store.history = {
    before, loading:false, error:'',
    subscribe(update) { listeners.add(update); return () => listeners.delete(update) },
    // Keep the final page and its projection in one React commit, including
    // when the page arrives between two animation-frame paints.
    status() { return history.error || `${history.before}/${history.loading}` },
    async ensure(index = history.before-1) {
      const tick = generation
      while (!closed && tick === generation && history.before > Math.max(index,0)) await loadPage()
    },
    trim() {
      generation++
      pending = null
      history.loading = false
      history.error = ''
      if (history.before === before) return
      for (let i=history.before;i<before;i++) store.messages[i] = placeholders[i]
      history.before = before
      store.structure++
    },
    release() {
      if (closed) return
      closed = true
      api.call('releaseHistory',{token}).catch(()=>{})
    }
  }
  return history
}

export function rowIndex(key) {
  const match = /^(?:m|p|work|g):(\d+)/.exec(key || '')
  return match ? Number(match[1]) : 0
}
