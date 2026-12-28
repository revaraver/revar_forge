import React, {useLayoutEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import {Folder, X} from 'lucide-react'

export default function SpaceLinks({entry, folders, links, onSave, onClose}) {
  const dialog = useRef(null)
  const [query,setQuery] = useState('')
  const [checked,setChecked] = useState(() => new Set(links))
  useLayoutEffect(() => {
    const el = dialog.current
    el.showModal()
    return () => el.close()
  },[])
  const text = query.trim().toLowerCase()
  const rows = folders.filter(folder => (folder.title || folder.name).toLowerCase().includes(text))
  return createPortal(<dialog className="on-dialog" aria-label="添加到文件夹" ref={dialog} onCancel={onClose}>
    <form onSubmit={event => { event.preventDefault(); onSave([...checked]) }}>
      <header>添加到文件夹<button type="button" className="on-icon" aria-label="关闭" onClick={onClose}><X/></button></header>
      <p>在当前工作区显示同一对话，可多选。原项目和执行目录保持不变。</p>
      <input type="text" autoFocus placeholder="搜索文件夹" aria-label="搜索文件夹" value={query} onChange={event => setQuery(event.target.value)}/>
      <div className="on-options">
        {rows.map(folder => {
          const original = entry.project.key === folder.key
          return <label className="on-folder-link" key={folder.key}>
            <input type="checkbox" checked={original || checked.has(folder.key)} disabled={original} onChange={event => {
              const next = new Set(checked)
              if (event.target.checked) next.add(folder.key)
              else next.delete(folder.key)
              setChecked(next)
            }}/><Folder/>{folder.title || folder.name}{original && '（原项目）'}
          </label>
        })}
        {!rows.length && <p>{text ? '没有匹配的文件夹' : '请先将目标项目添加到当前工作区'}</p>}
      </div>
      <footer><button type="button" onClick={onClose}>取消</button><button type="submit" className="primary">保存</button></footer>
    </form>
  </dialog>,document.body)
}
