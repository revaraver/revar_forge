import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

const api = window.forge
const restart = '话题组需要新版后台，请在任务空闲后完整重启 Forge'

export function useTopics(enabled, toast) {
  const [groups, setGroups] = useState([])
  const [target, setTarget] = useState(null)
  const [error, setError] = useState('')
  const revision = useRef(0)
  const refresh = useCallback(async () => {
    const current = ++revision.current
    try {
      const result = await api.call('topics', {op:'list'})
      if (current === revision.current) {
        setGroups(result.groups)
        setError('')
      }
    } catch (e) {
      if (current === revision.current) setError(e.message || String(e))
    }
  }, [])
  useEffect(() => {
    if (!enabled) return
    const off = api.on(e => {
      if (e.type === 'topicsChanged') void refresh()
    })
    void refresh()
    return () => { revision.current++; off() }
  }, [enabled, refresh])
  const openTopics = useCallback(sid => {
    if (!enabled) return toast(restart)
    if (error) { void refresh(); return toast(error) }
    setTarget(sid || '')
  }, [enabled, error, toast, refresh])
  const bySid = useMemo(() => {
    const index = new Map()
    for (const group of groups) for (const {sid, role} of group.members) {
      index.set(sid, {
        label: [group.name,role].filter(Boolean).join(' · '),
        style: group.tint ? {'--topic-tint':group.color,'--topic-weight':sid === group.ownerSid ? '17%' : '11%'} : undefined,
      })
    }
    return index
  }, [groups])
  return {groups, bySid, openTopics, target, close:() => setTarget(null), run:p => api.call('topics',p)}
}
