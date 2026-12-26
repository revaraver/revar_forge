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
  // Loaded search pages can be far from the tail. Keep the missing intervals
  // explicit so ordinary upward paging and a search jump can share one read.
  const gaps = [{from:0, to:before}]
  function loadPage(end) {
    if (pending) return pending
    const tick = generation
    history.error = ''
    history.loading = true
    repaint()
    pending = api.call('historyPage',{token,before:end}).then(({from,messages}) => {
      if (closed || tick !== generation) return
      if (!Number.isInteger(from) || from < 0 || from >= end || from + messages.length !== end) throw Error('历史页不完整，请重试')
      for (let i = gaps.length-1; i >= 0; i--) {
        const gap = gaps[i]
        if (gap.to <= from) break
        if (gap.from >= end) continue
        for (let j = Math.max(from,gap.from); j < Math.min(end,gap.to); j++) store.messages[j] = messages[j-from]
        const rest = []
        if (gap.from < from) rest.push({from:gap.from,to:from})
        if (end < gap.to) rest.push({from:end,to:gap.to})
        gaps.splice(i,1,...rest)
      }
      history.before = gaps.at(-1)?.to ?? 0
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
    before, gaps, loading:false, error:'',
    get earliest() { return gaps[0]?.from === 0 ? gaps[0].to : 0 },
    find(text, end, since) { return api.call('historyFind',{token,text,before:end,since}) },
    async reveal(index) {
      const tick = generation
      while (!closed && tick === generation) {
        const gap = gaps.find(g=>g.from <= index && index < g.to)
        if (!gap) break
        await loadPage(Math.min(gap.to,index+48))
      }
    },
    subscribe(update) { listeners.add(update); return () => listeners.delete(update) },
    // Keep the final page and its projection in one React commit, including
    // when the page arrives between two animation-frame paints.
    status() { return history.error || `${history.before}/${history.loading}` },
    async ensure(index) {
      const tick = generation
      if (index === undefined) {
        if (!closed && history.earliest) await loadPage(history.earliest)
        return
      }
      while (!closed && tick === generation && history.before > Math.max(index,0)) await loadPage(history.before)
    },
    trim() {
      generation++
      pending = null
      history.loading = false
      history.error = ''
      if (history.earliest === before) return
      for (let i=history.earliest;i<before;i++) store.messages[i] = placeholders[i]
      gaps.splice(0,gaps.length,{from:0,to:before})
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
