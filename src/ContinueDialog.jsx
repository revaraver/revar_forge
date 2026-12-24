import React, {useLayoutEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import {Check, Folder, FolderPlus} from 'lucide-react'

export default function ContinueDialog({dialog, projects, resolveProject, setTree, save, close}) {
  const ref = useRef(null)
  const [target, select] = useState('')
  const [query, search] = useState('')
  const [parent, createUnder] = useState(null)
  const [name, rename] = useState('')
  const [includeMemo, include] = useState(false)
  const [pending, wait] = useState(false)
  const [error, fail] = useState('')
  const nodes = projects.map(group=>({id:group.key, label:group.title || group.name, group}))
    .sort((a,b)=>a.label.localeCompare(b.label,'zh-CN'))
  const selected = nodes.find(n=>n.id===target)
  const options = nodes.filter(n=>n.label.toLowerCase().includes(query.trim().toLowerCase()))
  const creating = parent !== null
  useLayoutEffect(()=>{
    const el=ref.current
    el.showModal()
    return ()=>el.close()
  },[])
  function back(){
    if(pending)return
    if(!creating)return close()
    createUnder(null);fail('');rename('')
  }
  async function submit(event){
    event.preventDefault()
    if(pending || (creating ? !name.trim() : !selected))return
    wait(true);fail('')
    try {
      if(creating){
        const folder=nodes.find(n=>n.id===parent)
        if(parent && !folder)throw Error('上级项目已变化，请重新选择')
        const parentId=folder ? await resolveProject(folder.group) : null
        const result=await window.forge.call('projectEdit',{action:'create',name:name.trim(),parentId})
        setTree(result);select('project:'+result.projectId);search('');rename('');createUnder(null)
      } else {
        await save({id:dialog.id,expectedTitle:dialog.originalTitle,expectedSource:dialog.source,
          selection:dialog.selection,includeMemo},selected.group)
        close()
      }
    } catch(e){fail(e.message.replace(/^Error invoking remote method '.*?': Error: /,''))}
    finally{wait(false)}
  }
  return createPortal(<dialog ref={ref} className="on-dialog" aria-label="选择继续对话的项目" onCancel={e=>{e.preventDefault();back()}}>
    <form onSubmit={submit}>
      <header>{creating?'新建项目文件夹':'选择继续对话的项目'}</header>
      <div className="on-origin"><small>来源 · {dialog.source==='agy'?'Antigravity':dialog.source==='hermes'?'Hermes':dialog.source==='omp-legacy'?'OMP':'Forge'}</small>
        <strong title={dialog.id}>{dialog.title}</strong>
        {dialog.preview && <small>{dialog.selection?'选区':'正文摘录'} · {dialog.preview}</small>}</div>
      {creating ? <>
        <label className="os-create-template">上级文件夹<select disabled={pending} value={parent} onChange={e=>createUnder(e.target.value)}>
          <option value="">项目树顶层</option>
          {nodes.map(node=><option key={node.id} value={node.id}>{node.label}</option>)}
        </select></label>
        <input autoFocus type="text" aria-label="文件夹名称" value={name} placeholder="文件夹名称" maxLength={128} disabled={pending} onChange={e=>rename(e.target.value)}/>
        <p>只在 Forge 项目树中新建文件夹。设置和工作目录沿上级继承。</p>
      </> : <>
        <p>{dialog.selection?'仅复制选中的文字':'复制可恢复的用户和助手文字'}到独立新对话，继承所选文件夹的设置。保留原件，不带入附件、工具或权限，不自动发送。</p>
        {dialog.hasMemo && !dialog.selection && dialog.source==='agy' && <label><input type="checkbox" checked={includeMemo} disabled={pending} onChange={e=>include(e.target.checked)}/>带入备忘录文字作为背景</label>}
        {nodes.length>0 && <input type="text" aria-label="筛选项目文件夹" value={query} placeholder="搜索项目树路径" disabled={pending} onChange={e=>{search(e.target.value);select('')}}/>}
        <div className="on-options">
          {options.map(node=><button type="button" key={node.id} className="on-choice" aria-pressed={target===node.id} disabled={pending} onClick={()=>select(node.id)}>
            <Folder/><span>{node.label}</span>{target===node.id && <Check/>}
          </button>)}
          {!options.length && <p>{nodes.length?'没有匹配的文件夹':'项目树为空，请先新建文件夹。'}</p>}
        </div>
        {selected && <p>目标文件夹 · {selected.label}</p>}
        <button type="button" className="on-pick" disabled={pending} onClick={()=>{createUnder(selected?.id||'');fail('')}}><FolderPlus/>{selected?'新建子文件夹':'新建文件夹'}</button>
      </>}
      {error && <p role="alert">{error}</p>}
      <footer><button type="button" disabled={pending} onClick={back}>取消</button>
        <button className="primary" type="submit" disabled={pending || (creating?!name.trim():!selected)}>{pending?'处理中…':creating?'创建文件夹':'创建并继续'}</button></footer>
    </form>
  </dialog>,document.body)
}
