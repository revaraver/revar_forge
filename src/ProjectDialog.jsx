import React, { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FolderOpen } from 'lucide-react'

export default function ProjectDialog({dialog, projects, save, close}) {
  const {group, parent, adopt} = dialog
  const ref = useRef(null)
  const [name, setName] = useState(group?.name || adopt?.name || '')
  const [cwd, setCwd] = useState(group?.directory || adopt?.cwd || '')
  const [parentId, setParent] = useState(parent?.projectId || parent?.key || group?.parentId || '')
  const [pending, setPending] = useState(false)
  const [error, fail] = useState('')
  const title = group || adopt ? '编辑项目与上级' : parent ? '新建子项目' : '新建项目'
  const options = [...projects.values()].filter(p => p.projectId && (!group || !p.chain.includes(group.key)))
  const directories = dialog.directories || []
  const directory = directories.find(p => p.key === parentId)
  useLayoutEffect(() => {
    const el = ref.current
    el.showModal()
    el.querySelector('input').select()
    return () => el.close()
  }, [])
  async function pick() {
    try {
      const folder = await window.forge.call('pick', {kind:'folder'})
      if (folder) setCwd(folder)
    } catch (e) { fail(e.message) }
  }
  async function submit(event) {
    event.preventDefault()
    if (pending || !name.trim()) return
    setPending(true)
    try {
      await save({ action:group ? 'edit' : 'create', projectId:group?.projectId, name, parentId:directory ? null : parentId || null, cwd }, adopt, directory)
      close()
    } catch (e) { fail(e.message); setPending(false) }
  }
  return createPortal(<dialog className="on-dialog" ref={ref} aria-label={title} onCancel={e=>{e.preventDefault(); if(!pending)close()}}>
    <form onSubmit={submit}>
      <header>{title}</header>
      <input type="text" aria-label="项目名称" maxLength={128} placeholder="项目名称" value={name} onChange={e=>setName(e.target.value)}/>
      <label className="os-create-template">上级项目<select value={parentId} onChange={e=>setParent(e.target.value)}>
        <option value="">顶层 · 继承全局设置</option>
        {options.map(p=><option key={p.key} value={p.projectId}>{p.title}</option>)}
        {directories.map(p=><option key={p.key} value={p.key}>{p.title || p.name}{!dialog.standalone && ' · 目录分组'}</option>)}
      </select></label>
      <button type="button" className="on-choice" onClick={pick}><FolderOpen/><span>工作目录 · 可选<small>{cwd || '沿用上级或 Forge 默认工作目录'}</small></span></button>
      {cwd && <button type="button" className="on-pick" onClick={()=>setCwd('')}>取消关联</button>}
      <p>设置沿项目树逐层继承。更改目录只影响新对话，已有对话的工作目录和历史文件保留原位。</p>
      {error && <p role="alert">{error}</p>}
      <footer><button type="button" disabled={pending} onClick={close}>取消</button><button type="submit" disabled={pending || !name.trim()} className="primary">保存</button></footer>
    </form>
  </dialog>, document.body)
}
