import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ChevronDown, ChevronRight, History } from 'lucide-react'
import ScheduleDot from './ScheduleDot.jsx'
import './recentChats.css'

const ranges = [1, 3, 6, 12, 24, 72, 168]
const rowHeight = 28
const minimum = 100

function RecentList({ entries, now, activeId, onSelect, onMenu, Activity, relativeTime, titleOf, statusOf }) {
  const scroll = useRef(null)
  const [hovered, setHovered] = useState(false)
  const previous = useRef(entries)
  // Keep existing targets in place under the pointer, but always use live status and menu data.
  const rows = useMemo(() => {
    if (!hovered || previous.current === entries) return entries
    const pending = new Map()
    for (const entry of entries) pending.set(entry.session.id, entry)
    const ordered = []
    for (const {session} of previous.current) {
      const entry = pending.get(session.id)
      if (entry) {
        ordered.push(entry)
        pending.delete(session.id)
      }
    }
    for (const entry of pending.values()) ordered.push(entry)
    return ordered
  }, [entries, hovered])
  useLayoutEffect(() => { previous.current = rows }, [rows])

  const virtual = useVirtualizer({ count:rows.length, getScrollElement:() => scroll.current,
    estimateSize:() => rowHeight, overscan:3 })
  return <div className="on-recent-scroll" ref={scroll} onWheel={e => e.stopPropagation()}
    onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
    {rows.length ? <div className="on-recent-list" role="list" aria-label="最近对话列表" style={{height:virtual.getTotalSize()}}>
      {virtual.getVirtualItems().map(item => {
        const entry = rows[item.index]
        const { session, project, updated } = entry
        const title = titleOf(entry), status = statusOf(entry)
        const path = project.directory || project.cwd
        const hint = [title, entry.topic?.label, status, project.title || project.name, path, session.cwd !== path && session.cwd,
          updated && `最近消息 · ${new Date(updated).toLocaleString()}`].filter(Boolean).join('\n')
        return <div key={session.id} role="listitem" aria-posinset={item.index + 1} aria-setsize={rows.length}
          style={{height:item.size, transform:`translateY(${item.start}px)`}}>
          <button type="button" className="on-recent-row" data-session-id={session.id} title={hint}
            data-topic={entry.topic?.style ? '' : undefined} style={entry.topic?.style}
            aria-current={session.id === activeId ? 'page' : undefined} aria-haspopup="menu"
            onClick={() => onSelect(entry)} onContextMenu={e => onMenu(e, entry)}>
            <Activity state={entry}/><span style={{color:entry.titleColor}}>{title}</span>
            {(!session.source || session.source === 'omp') && <ScheduleDot sid={entry.sid}/>}
            <time>{status || relativeTime(updated, now)}</time>
          </button>
        </div>
      })}
    </div> : <div className="on-recent-empty">此时间段内暂无对话</div>}
  </div>
}

export default function RecentChats({ entries, now, settings, patch, viewportHeight, activeId, onSelect, onMenu, Activity, relativeTime, titleOf, statusOf }) {
  const { hours, collapsed, height } = settings
  const [preview, setPreview] = useState(null)
  const drag = useRef(null)
  const maximum = Math.max(minimum, Math.floor(viewportHeight * .7))
  const clamp = value => Math.max(minimum, Math.min(maximum, Math.round(value)))
  const limit = clamp(preview ?? height ?? viewportHeight * .3)
  const Arrow = collapsed ? ChevronRight : ChevronDown
  function startResize(e) {
    if (e.button !== 0 || !e.isPrimary) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { y:e.clientY, height:e.currentTarget.parentElement.getBoundingClientRect().height }
  }
  function resize(e) {
    if (!drag.current || !e.isPrimary) return
    setPreview(clamp(drag.current.height + e.clientY - drag.current.y))
  }
  function stopResize() {
    drag.current = null
    setPreview(null)
  }
  function finishResize(e) {
    if (!drag.current || !e.isPrimary) return
    if (drag.current.y !== e.clientY) patch({ height:clamp(drag.current.height + e.clientY - drag.current.y) })
    stopResize()
  }
  function resizeKey(e) {
    const values = { ArrowUp:clamp(limit - rowHeight), ArrowDown:clamp(limit + rowHeight), Home:minimum, End:maximum, Enter:undefined }
    if (!Object.hasOwn(values, e.key)) return
    e.preventDefault()
    patch({height:values[e.key]})
  }
  return <section className="on-recent" aria-label="最近对话" style={{maxHeight:limit}}>
    <div className="on-recent-header">
      <button type="button" className="on-recent-toggle" aria-expanded={!collapsed} onClick={() => patch({collapsed:!collapsed})}>
        <Arrow aria-hidden="true"/><History aria-hidden="true"/><span>最近对话</span><small className="on-recent-count">{entries.length}</small>
      </button>
      <select className="on-recent-hours" aria-label="最近对话时间范围" title="按最近消息时间筛选" value={hours}
        onChange={e => patch({hours:Number(e.target.value)})}>
        {ranges.map(value => <option key={value} value={value}>{value <= 24 ? `${value} 小时` : `${value / 24} 天`}</option>)}
      </select>
    </div>
    {!collapsed && <>
      <RecentList key={hours} entries={entries} now={now} activeId={activeId} onSelect={onSelect} onMenu={onMenu}
        Activity={Activity} relativeTime={relativeTime} titleOf={titleOf} statusOf={statusOf}/>
      <div className="on-recent-resize" role="separator" tabIndex={0} aria-label="调整最近对话高度" aria-orientation="horizontal"
        aria-valuemin={minimum} aria-valuemax={maximum} aria-valuenow={limit} aria-valuetext={`最多 ${limit} 像素`}
        title="拖动或按上下方向键调整高度，双击或按回车恢复默认高度" onKeyDown={resizeKey}
        onPointerDown={startResize} onPointerMove={resize} onPointerUp={finishResize} onLostPointerCapture={stopResize}
        onDoubleClick={() => patch({height:undefined})}/>
    </>}
  </section>
}
