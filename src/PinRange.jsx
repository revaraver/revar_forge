import React, { useLayoutEffect, useRef, useState } from 'react'
import { Check, ChevronRight, ListChecks, Minus, Pin, PinOff } from 'lucide-react'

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
  const trigger = useRef(null), panel = useRef(null)
  const [open,setOpen] = useState(false)
  const {global,ids} = scope
  const all = global && !ids.length
  const unpin = {global:false,ids:[]}
  const pinnedIn = id => global !== ids.includes(id)
  useLayoutEffect(() => {
    if (!open) return
    const button = trigger.current, el = panel.current
    const parent = button.closest('[role=menu]')
    el.showPopover()
    function place() {
      const box = parent.getBoundingClientRect(), row = button.getBoundingClientRect()
      const x = box.right + el.offsetWidth + 6 <= innerWidth ? box.right - 1 : box.left - el.offsetWidth + 1
      el.style.left = `${Math.max(6,x)}px`
      el.style.top = `${Math.max(6, Math.min(row.top - 5, innerHeight - el.offsetHeight - 6))}px`
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(el)
    parent.addEventListener('scroll',place)
    return () => {
      parent.removeEventListener('scroll',place)
      observer.disconnect()
      el.hidePopover()
    }
  }, [open])
  function enter() {
    setOpen(true)
    requestAnimationFrame(() => panel.current?.querySelector('button')?.focus({preventScroll:true}))
  }
  function apply(next) {
    change(next)
    close()
  }
  return <div className="on-pin-range" onMouseEnter={() => setOpen(true)}
    onMouseLeave={() => { if (!panel.current?.contains(document.activeElement)) setOpen(false) }}>
    <button ref={trigger} role="menuitem" aria-haspopup="menu" aria-expanded={open} onClick={enter}
      onKeyDown={e => { if (e.key === 'ArrowRight') { e.preventDefault(); enter() } }}>
      <ListChecks/>置顶范围<ChevronRight className="on-more-arrow"/>
    </button>
    {open && <div ref={panel} popover="manual" role="menu" className="on-menu on-view-menu on-pin-options" aria-label="置顶范围"
      onKeyDown={e => {
        if (e.key !== 'ArrowLeft') return
        e.preventDefault(); setOpen(false); trigger.current.focus({preventScroll:true})
      }}>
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
    </div>}
  </div>
}
