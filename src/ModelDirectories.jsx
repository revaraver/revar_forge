import React, { useState } from 'react'
import { FolderOpen, Plus, RotateCcw } from 'lucide-react'
import { labels, names, sourceOf } from './ScopeChanges.jsx'

export default function ModelDirectories({ scope, config, layers, update, disabled }) {
  const source = sourceOf(layers, ['modelDirs'])
  const dirs = config.modelDirs || []
  return <details className="model-directories">
    <summary>{labels.modelDirs}</summary>
    <div className="os-directories">
      <p>Forge 会提示 AI 先在这些目录中查找并复用已有权重。新下载默认放在第一个目录，也可以在对话中指定其他目录。</p>
      <p>修改会覆盖本层的整组目录，新建或重载会话后生效。不会移动、修改或删除文件，也不会更改 ComfyUI 配置。</p>
    </div>
    {/* Keep the disclosure open, but discard drafts based on a list that has since changed. */}
    <DirectoryList key={JSON.stringify([source, dirs])} {...{ scope, source, dirs, update, disabled }}/>
  </details>
}

function DirectoryList({ scope, source, dirs, update, disabled }) {
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const overridden = source === scope
  const origin = overridden ? '本层设置' : source === 'machine' ? names.machine : source ? `继承自${names[source]}` : '使用默认值'
  const locked = disabled || busy
  const editing = draft !== null
  function edit(next) {
    setError('')
    setDraft(next)
  }
  async function run(action) {
    setError('')
    setBusy(true)
    try { await action() }
    catch (e) {
      if (/未知配置项[：:\s]+modelDirs\b/.test(e.message)) setError('当前后台不支持模型与权重目录。请等任务结束后完整重启 revar_forge。')
      else if (/配置值无效[：:\s]+modelDirs\b/.test(e.message)) setError('请填写有效的目录名称和绝对路径。名称最多 64 个字符。')
      else setError(e.message)
    }
    finally { setBusy(false) }
  }
  function save(modelDirs) {
    run(async () => {
      await update({ modelDirs })
      setDraft(null)
    })
  }
  function submit(e) {
    e.preventDefault()
    const next = dirs.slice()
    next[draft.index] = { name: draft.name.trim(), path: draft.path.trim() }
    save(next)
  }
  function browse() {
    run(async () => {
      const path = await window.forge.call('pick', { kind: 'folder' })
      if (!path) return
      const name = draft.name.trim() ? draft.name : path.split(/[\\/]/).filter(Boolean).at(-1) || ''
      edit({ ...draft, path, name: name.slice(0, 64) })
    })
  }
  function editor() {
    return <form className="model-directory-editor" onSubmit={submit} onKeyDown={e => {
      if (e.key !== 'Escape' || e.nativeEvent.isComposing) return
      e.stopPropagation()
      if (!busy) edit(null)
    }}>
      <label>名称<input name="name" type="text" autoFocus autoComplete="off" maxLength={64} placeholder="目录简称" disabled={locked}
        value={draft.name} onChange={e => edit({ ...draft, name: e.target.value })}/></label>
      <label>路径<input name="path" type="text" autoComplete="off" spellCheck={false} placeholder="输入绝对路径或浏览选择" disabled={locked}
        value={draft.path} onChange={e => edit({ ...draft, path: e.target.value })}/></label>
      <button type="button" data-action="browse" disabled={locked} onClick={browse}><FolderOpen size={14}/>浏览</button>
      {error && <p role="alert">{error}</p>}
      <div className="model-directory-actions">
        <button type="button" data-action="cancel" disabled={busy} onClick={() => edit(null)}>取消</button>
        <button type="submit" data-action="save" disabled={locked || !draft.name.trim() || !draft.path.trim()}>保存</button>
      </div>
    </form>
  }
  return <div className="model-directory-list" aria-busy={busy}>
    <div className="model-directory-actions">
      <small data-override={overridden}>{origin} · {dirs.length ? `${dirs.length} 个目录` : '未指定目录'}</small>
      <button type="button" data-action="add" disabled={locked || editing} onClick={() => edit({ index: dirs.length, name: '', path: '' })}><Plus size={14}/>添加目录</button>
      {scope !== 'global' && !overridden && <button type="button" data-action="clear" disabled={locked || editing} onClick={() => save([])}>本层不设目录</button>}
      <button type="button" data-action="reset" disabled={locked || editing || !overridden} onClick={() => save(null)}><RotateCcw size={14}/>{scope === 'global' ? '恢复默认' : '恢复继承'}</button>
    </div>
    {!editing && error && <p role="alert">{error}</p>}
    {draft?.index === dirs.length && editor()}
    {dirs.map(({ name, path }, i) => <div key={path} className="model-directory-row" data-default={i === 0}>
      {draft?.index === i ? editor() : <>
        <div><strong>{name}</strong><code>{path}</code></div>
        <div className="model-directory-actions">
          <button type="button" data-action="default" disabled={locked || editing || i === 0}
            onClick={() => save([dirs[i], ...dirs.filter((_, j) => j !== i)])}>{i === 0 ? '默认下载' : '设为默认'}</button>
          <button type="button" data-action="edit" disabled={locked || editing} onClick={() => edit({ index: i, name, path })}>编辑</button>
          <button type="button" data-action="remove" disabled={locked || editing} onClick={() => save(dirs.filter((_, j) => j !== i))}>移除</button>
        </div>
      </>}
    </div>)}
  </div>
}
