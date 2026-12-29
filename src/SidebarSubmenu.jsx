import React, { useLayoutEffect, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'

export default function SidebarSubmenu({ icon: Icon, label, color, children }) {
  const trigger = useRef(null), panel = useRef(null)
  const [open, setOpen] = useState(false)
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
  return <div className="on-submenu" onMouseEnter={() => setOpen(true)}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false) }}
    onMouseLeave={() => { if (!panel.current?.contains(document.activeElement)) setOpen(false) }}>
    <button ref={trigger} role="menuitem" aria-haspopup="menu" aria-expanded={open} onClick={enter}
      onKeyDown={e => { if (e.key === 'ArrowRight') { e.preventDefault(); enter() } }}>
      <Icon style={{color}}/>{label}<ChevronRight className="on-more-arrow"/>
    </button>
    {open && <div ref={panel} popover="manual" role="menu" className="on-menu on-view-menu on-submenu-options" aria-label={label}
      onKeyDown={e => {
        if (e.key !== 'ArrowLeft' || e.target.tagName === 'INPUT') return
        e.preventDefault(); setOpen(false); trigger.current.focus({preventScroll:true})
      }}>{children}</div>}
  </div>
}
