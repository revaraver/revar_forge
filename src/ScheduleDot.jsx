import React, { createContext, useContext, useEffect, useState } from 'react'

const Upcoming = createContext(null)

function hints(tasks) {
  const bySession = new Map()
  for (const {sid, due, runNow} of tasks) {
    const next = bySession.get(sid)
    if (!next) bySession.set(sid, {due, runNow, count:1})
    else {
      next.count++
      next.runNow ||= runNow
      next.due = Math.min(next.due, due)
    }
  }
  for (const [sid, {count, runNow, due}] of bySession) {
    const when = runNow ? '已请求提前执行，等待投递' : `下次唤醒 · ${new Date(due).toLocaleString('zh-CN',{hour12:false})}`
    bySession.set(sid, `${count > 1 ? `${count} 个定时任务` : '定时任务'}等待唤醒\n${when}`)
  }
  return bySession
}

export function ScheduleIndicators({children, enabled}) {
  const [upcoming, setUpcoming] = useState(null)
  useEffect(() => {
    if (!enabled) return
    let version = 0, timer
    async function refresh() {
      clearTimeout(timer)
      const ticket = ++version
      try {
        const result = await window.forge.call('scheduleManage', {action:'upcoming'})
        if (ticket !== version) return
        setUpcoming(result.tasks.length ? hints(result.tasks) : null)
        // A desktop-only upgrade can still be connected to the old, eventless daemon.
        if (result.readOnly) timer = setTimeout(refresh, 5000)
      } catch (error) {
        if (ticket === version && !/未知操作 scheduleManage/.test(error.message)) timer = setTimeout(refresh, 15000)
      }
    }
    const off = window.forge.on(event => {
      if (event.type === 'schedulesChanged') refresh()
      if (event.type === 'disconnect') { version++; clearTimeout(timer); setUpcoming(null) }
    })
    refresh()
    return () => { version++; off(); clearTimeout(timer) }
  }, [enabled])
  return <Upcoming.Provider value={upcoming}>{children}</Upcoming.Provider>
}

export default function ScheduleDot({sid}) {
  const hint = useContext(Upcoming)?.get(sid)
  return hint ? <i className="on-scheduled" role="img" title={hint} aria-label={hint}/> : null
}
