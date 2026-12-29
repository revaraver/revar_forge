import React from 'react'
import { Check, ListChecks, Minus, Pin, PinOff } from 'lucide-react'
import SidebarSubmenu from './SidebarSubmenu.jsx'

const loose = {id:'loose', name:'未分类'}

export function pinDescription({global, ids}, spaces) {
  if (!ids.length) return global ? '置顶范围：全部工作区（含新增）' : ''
  const names = ids.map(id => id === 'loose' ? loose.name : spaces.find(space => space.id === id)?.name).filter(Boolean)
  return (global ? '全局置顶，已排除：' : '仅置顶在：') + names.join('、')
}

export function togglePinSpace({global, ids}, id) {
  return {global, ids:ids.includes(id) ? ids.filter(key => key !== id) : [...ids,id]}
}

export default function PinRange({scope, spaces, spaceId, change, close}) {
  const {global,ids} = scope
  const all = global && !ids.length
  const unpin = {global:false,ids:[]}
  const pinnedIn = id => global !== ids.includes(id)
  function apply(next) {
    change(next)
    close()
  }
  return <SidebarSubmenu icon={ListChecks} label="置顶范围">
      <div role="group" aria-label="默认范围">
        <button role="menuitemcheckbox" aria-checked={global && ids.length ? 'mixed' : all}
          onClick={() => change(all ? unpin : {global:true,ids:[]})}>
          {global && ids.length ? <Minus/> : <Check/>}全部工作区（含新增）
        </button>
        {!!ids.length && <div className="on-menu-label">{global ? `默认全局 · 已排除 ${ids.length} 个` : `仅指定的 ${ids.length} 个工作区`}</div>}
      </div>
      <div role="group" aria-label="工作区">
        {[loose,...spaces].map(({id,name}) => <button key={id} role="menuitemcheckbox" aria-checked={pinnedIn(id)}
          onClick={() => change(togglePinSpace(scope,id))} title={name}>
          <Check/><span>{name}</span>
        </button>)}
      </div>
      <div role="group" aria-label="快捷操作">
        {spaceId !== 'all' && <button role="menuitem" onClick={() => apply({global:false,ids:[spaceId]})}><Pin/>仅置顶在当前工作区</button>}
        {spaceId !== 'all' && pinnedIn(spaceId) && <button role="menuitem" onClick={() => apply(togglePinSpace(scope,spaceId))}><PinOff/>取消在当前工作区置顶</button>}
        <button role="menuitem" disabled={!global && !ids.length} onClick={() => apply(unpin)}><PinOff/>取消全局置顶</button>
      </div>
  </SidebarSubmenu>
}
