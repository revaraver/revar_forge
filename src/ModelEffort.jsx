import React, { useEffect, useState, useSyncExternalStore } from 'react'
import { combine, effortHint, effortSelectors, getCachedCatalog, loadCatalog, setCachedCatalog, subscribeCatalog } from './modelCatalog.mjs'
import { choices, display } from './ScopeChanges.jsx'

export function useSettingsCatalog(id, restoreCwd, load = true) {
  const catalog = useSyncExternalStore(subscribeCatalog, getCachedCatalog, getCachedCatalog)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!load || getCachedCatalog()) return
    let active = true
    const { call } = window.forge
    const request = id ? loadCatalog(call, id, { action: 'snapshot' }, () => {}, () => active)
      : call('restoreCatalog', { cwd: restoreCwd, refresh: false }).then(rows => {
        if (active && !getCachedCatalog()) setCachedCatalog(combine(rows))
      })
    request.then(() => { if (active && !getCachedCatalog()) setFailed(true) }, () => { if (active) setFailed(true) })
    return () => { active = false }
  }, [id, restoreCwd, load])
  return { catalog, failed }
}

export const effortLabel = value => display(['thinkingLevel'], value)

// The empty option removes only the local override. An inherited value can be
// incompatible with a model selected at a lower scope and must remain visible.
export function modelEffort({ name, selected, current, inherited, fallback, missing, native, busy, disabled, onChange, auxiliary = true }) {
  const thinking = selected?.thinking
  const requiresEffort = thinking?.requiresEffort && !thinking.suppressWhenOff
  const levels = effortSelectors(selected)
  const options = auxiliary ? levels.filter(k => Object.hasOwn(choices.thinkingLevel, k) && (k !== 'off' || !requiresEffort)) : levels
  const level = current || inherited
  const unavailable = selected && level && !options.includes(level)
  const hint = effortHint(selected, level || native)
  const select = <select aria-label={name} disabled={disabled || busy || (!current && !options.length)} value={current || ''}
    title={hint || (current ? effortLabel(current) : fallback)} aria-invalid={!!unavailable} onChange={e => onChange(e.target.value)}>
    <option value="">{fallback}{!current && unavailable ? ' · 不可用' : ''}</option>
    {current && !options.includes(current) && <option disabled value={current}>{effortLabel(current)} · {selected ? '不可用' : '未核实'}</option>}
    {options.map(k => <option key={k} value={k} title={effortHint(selected, k) || undefined}>{effortLabel(k)}</option>)}
  </select>
  const detail = !selected ? missing : unavailable ? <span role="alert">此模型不支持{current ? '已选' : '继承'}的「{effortLabel(level)}」。已保留原设置，请{options.length ? '重新选择档位或更换模型' : current ? '清除本层档位或更换模型' : '调整上级档位或更换模型'}。</span>
    : !options.length ? '该模型没有可调的思考档位。' : hint
  return { select, detail, busy }
}
