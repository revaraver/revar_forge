import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  Bot, Check, Download, Folder, FolderOpen, Globe2, Layers, MessageSquare, Paintbrush,
  Puzzle, RotateCcw, Save, Trash2, Upload, ArrowUpRight,
} from 'lucide-react'
import PluginManager, { PluginDirectories } from './PluginManager.jsx'
import { openFuseSettings } from './PluginPanels.jsx'
import ModelPicker, { ModelSettingButton } from './ModelPicker.jsx'
import ProfileShare from './ProfileShare.jsx'
import { combine, effortHint, effortSelectors, getCachedCatalog, keyOf, loadCatalog, setCachedCatalog, subscribeCatalog } from './modelCatalog.mjs'
import ScopeChanges, { choices, display, fieldLabel, fields, getValue, labels, names, patchValue, sourceOf } from './ScopeChanges.jsx'
import './scope.css'

async function call(method, params) {
  try { return await window.forge.call(method, params) }
  catch (error) {
    const unsupported = /未知配置项[：:\s]+(subagentModel|compactionModel|originalTurns)\b/.exec(error.message)
    if (unsupported) {
      throw Error(`当前后台版本不支持${labels[unsupported[1]]}设置。请等任务结束、后台空闲后完整重启 revar_forge，再重试。`)
    }
    throw error
  }
}
const levels = { global: Globe2, project: Folder, session: MessageSquare }
const pages = [
  ['display', '显示', Paintbrush], ['model', '模型与上下文', Bot], ['plugins', '插件与能力', Puzzle], ['templates', '模板与迁移', Layers],
]
const appearance = [
  ['theme'], ['layout'], ['autoFold', '任务结束后收起进度说明、工具和后台任务，保留最终回复。可在交互与快捷键中设置收起时机。', 'boolean'],
  ['fontFamily', '仅覆盖对话区域。可填写字体名称或列表，未指定时跟随「常规」中的界面字体。', 'text', 'Microsoft YaHei UI'],
  ['monoFont', '', 'text', 'Cascadia Mono'], ['fontSize', '10–32 px · Antigravity 标准 14，大号 16', 'number', 14],
  ['lineHeight', '1.2–2.4 倍', 'number', 1.625], ['zoom', '工作区缩放，75–150%', 'number', 100],
]
const originalTurns = ['originalTurns', '默认关闭。仅适用于未单独设置的分支。开启后，下次本地软压缩会额外附上历史用户原话摘录，不会改写已有摘要。新版会话进程无需重启。']
const engine = [
  ['compaction.enabled', '上下文接近限制时自动压缩。', 'boolean'],
  ['compaction.midTurnEnabled', '工具执行期间，在下一次请求前检查上下文。', 'boolean'],
  ['compaction.idleEnabled', '空闲时按 OMP 策略压缩。', 'boolean'],
  ['compaction.thresholdPercent', '1–100，填 -1 让 OMP 决定。', 'number', -1],
  ['compaction.thresholdTokens', '固定数量优先于百分比。填 -1 取消固定限制。', 'number', -1],
  ['compaction.keepRecentTokens', '压缩时保留的最近对话量。', 'number'],
  ['instructions', '附加到系统提示中。保存空白可停用上级指令。', 'multiline'],
  ['agentName', '供规则匹配使用，填写规则中的智能体名称。', 'text', 'main'],
  ['task.maxConcurrency', '可同时运行的子代理上限。', 'number'],
  ['task.maxRecursionDepth', '0 禁止派发，1 仅允许主智能体派发。', 'number'],
  ['tools', '用英文逗号分隔工具名，留空使用 OMP 的工具设置。此列表不提供系统级隔离。', 'text', 'read,grep,glob'],
  ['approvalMode', '「要求许可」会在写入文件、执行命令等操作前询问。显式只读和禁写规则始终有效。'],
]

function downloadJson(name, text) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

function ExportButton({ scope, config, children }) {
  function download() {
    downloadJson(`revar_forge-${scope}.json`, JSON.stringify({ format: 'forge-scopes-v1', scope, config }, null, 2))
  }
  return <button type="button" onClick={download}><Download/>{children}</button>
}

function SettingsField({ field, layers, scope, config, update, toast, Toggle, children }) {
  const [key, description, type, placeholder] = field
  const path = key.split('.')
  const name = labels[path.at(-1)]
  const from = sourceOf(layers, path)
  const value = getValue(config, path)
  const overridden = from === scope
  const source = overridden ? '本层设置' : from ? `继承自${names[from]}` : '使用默认值'
  const inherit = scope === 'global' ? '恢复默认' : '恢复继承'
  const set = next => update(patchValue(path, next)).catch(e => toast(e.message))
  const options = type === 'boolean' ? { true: '开启', false: '关闭' } : choices[key]
  return <div className={`os-field${type === 'multiline' ? ' os-wide' : ''}`}>
    <div><b>{name}</b><small data-override={overridden}>{source}{!overridden && value !== undefined && options ? ` · ${display(path, value)}` : ''}</small>
      {description && <p>{description}</p>}</div>
    <div className={Toggle ? 'pf-control' : 'os-control'}>
      {Toggle ? <><span>{display(path, value)}</span><Toggle label={name} value={value === true} change={set}/></> :
      options ? <select aria-label={name} value={overridden ? String(value) : ''} onChange={e => {
        const next = e.target.value
        set(next === '' ? null : type === 'boolean' ? next === 'true' : next)
      }}>
        <option value="">{scope === 'global' ? '使用默认值' : `继承${from && !overridden ? names[from] : '上级'}`}</option>
        {Object.entries(options).map(([k, text]) => <option key={k} value={k}>{text}</option>)}
      </select> : children ?? <TextField key={JSON.stringify(value)} {...{ name, type, placeholder, value, set, overridden }}/>}
      <button type="button" className={Toggle ? 'icon' : undefined} title={inherit} aria-label={`${name} · ${inherit}`} disabled={!overridden} onClick={() => set(null)}><RotateCcw/></button>
    </div>
  </div>
}

function TextField({ name, type, placeholder, value, set, overridden }) {
  const [draft, setDraft] = useState(String(value ?? ''))
  const text = type === 'multiline' ? draft : draft.trim()
  const valid = type !== 'number' || text.length > 0 && Number.isFinite(Number(text))
  const props = { 'aria-label': name, placeholder: String(placeholder ?? '由 OMP 决定'), value: draft, onChange: e => setDraft(e.target.value) }
  function save() {
    if (valid) set(type === 'number' ? Number(text) : text)
  }
  return <>
    {type === 'multiline' ? <textarea {...props} rows={4} maxLength={12000}/> : <input {...props} type={type} step="any" onKeyDown={e => {
      if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); save() }
    }}/>}
    <button type="button" title="保存本项" aria-label={`保存${name}`} disabled={!valid || (overridden && text === String(value))} onClick={save}><Check/></button>
  </>
}

function catalogSource(session, defaultWork) {
  const live = session?.source === 'omp' && session.live && !session.held && session.id
  const cwd = session?.source && session.source !== 'omp' ? defaultWork : session?.cwd || defaultWork
  return { live, cwd }
}

const auxiliaryModels = [
  { key: 'subagentModel', note: '每次派发时读取，Fuse 单独配置。', title: '每次派发普通子代理时使用父代理当时的模型' },
  { key: 'compactionModel', note: '用于本地摘要，思考沿用会话设置。请求失败时 OMP 可能改用其他模型。下次连接生效。', title: '压缩时使用当前对话的主模型' },
]

const effortLabel = value => display(['thinkingLevel'], value)

function ModelSettings({ session, defaultWork, titleSettings, ...settings }) {
  const { toast, config, scope, layers, update } = settings
  const value = config.model
  const [picking, pick] = useState(null)
  const { live, cwd } = catalogSource(session, defaultWork)
  const picker = { id: live || undefined, restoreCwd: live ? undefined : cwd, onClose: () => pick(null) }
  const [native, setNative] = useState({})
  const label = value ? keyOf(value) : '使用 OMP 默认模型'
  const catalog = useSyncExternalStore(subscribeCatalog, getCachedCatalog, getCachedCatalog)
  const selected = catalog?.find(m => m.key === (value ? label : native.model))
  const [failed, setFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [restart, setRestart] = useState(false)
  useEffect(() => {
    let active = true
    call('defaultThinking', {cwd}).then(defaults => {
      if (active) setNative(defaults || {})
    }, e => { if (active && /未知操作|不支持的 revar_forge 操作/.test(e.message)) setRestart(true) })
    return () => { active = false }
  }, [cwd])
  useEffect(() => {
    if (getCachedCatalog()) return
    let active = true
    const load = live ? loadCatalog(call, live, {action:'snapshot'}, () => {}, () => active)
      : call('restoreCatalog', {cwd, refresh:false}).then(rows => {
        if (active && !getCachedCatalog()) setCachedCatalog(combine(rows))
      })
    load.catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [live, cwd])
  const options = effortSelectors(selected)
  const current = layers[scope].thinkingLevel
  const inherited = sourceOf({...layers, [scope]:{}}, ['thinkingLevel'])
  const parent = inherited && layers[inherited].thinkingLevel
  const fallback = parent ? `继承${names[inherited]} · ${effortLabel(parent)}` : `默认 · ${native.level ? `OMP ${effortLabel(native.level)}` : '跟随 OMP'}`
  const unavailable = selected && config.thinkingLevel && !options.includes(config.thinkingLevel)
  const hint = effortHint(selected || value, config.thinkingLevel || native.level)
  const save = model => update({model})
  async function changeLevel(level) {
    setSaving(true)
    try { await update({thinkingLevel:level || null}) }
    catch (e) { toast(e.message) }
    finally { setSaving(false) }
  }
  const effort = <select aria-label="默认思考强度" disabled={restart || saving || (!current && !options.length)} value={current || ''}
    title={hint || (current ? effortLabel(current) : fallback)} aria-invalid={!!unavailable} onChange={e => changeLevel(e.target.value)}>
    <option value="">{fallback}{!current && unavailable ? ' · 不可用' : ''}</option>
    {current && !options.includes(current) && <option disabled value={current}>{effortLabel(current)}{selected ? ' · 不可用' : ''}</option>}
    {options.map(k => <option key={k} value={k} title={effortHint(selected, k) || undefined}>{effortLabel(k)}</option>)}
  </select>
  return <div className="os-models">
    <SettingsField field={['model']} {...settings}>
      <div className="os-model">
        <div className="os-model-row">
          <ModelSettingButton name={labels.model} label={label} onClick={() => pick('model')}/>
          <label>思考强度{effort}</label>
        </div>
        {restart && <p role="alert">当前后台仍是旧版。请等任务结束后完整重启，再设置默认档位，以免覆盖旧会话的选择。</p>}
        {!selected && <p role="status">{!value ? '请选择默认模型以查看可用档位。' : failed || catalog ? '未查到该模型的档位，请在选择模型中刷新目录。' : '正在读取模型档位…'}</p>}
        {selected && !options.length && <p>该模型没有可调的思考档位。</p>}
        {!unavailable && hint && <p>{hint}</p>}
        {unavailable && <p role="alert">此模型不支持{current ? '已选' : '继承'}的「{effortLabel(config.thinkingLevel)}」。已保留原设置，请{options.length ? '重新选择档位或更换模型' : '更换模型'}。</p>}
        {picking === 'model' && <ModelPicker {...picker} current={value} defaultSetting effort={effort} onSelect={({provider,id}) => save({provider,id})}/>}
      </div>
    </SettingsField>
    {auxiliaryModels.map(({ key, note, title }) => {
      const model = config[key] ?? 'parent'
      const separator = model.indexOf('/')
      const follow = display([key], 'parent')
      return <SettingsField key={key} field={[key]} {...settings}>
        <div className="os-model">
          <div className="os-model-line">
            <ModelSettingButton name={labels[key]} label={display([key], model)} onClick={() => pick(key)}/>
            <p>{note}</p>
          </div>
          {model !== 'parent' && catalog && !catalog.some(row => row.key === model) &&
            <p role="alert">已加载的模型目录中未找到 {model}，请刷新目录或重新选择。</p>}
          {picking === key && <ModelPicker {...picker} followCurrent={model === 'parent'} allowReselect={layers[scope][key] === undefined}
            current={separator > 0 ? { provider: model.slice(0, separator), id: model.slice(separator + 1) } : null}
            followOption={{ name: labels[key], label: follow, title, hint: `当前${follow}，选择列表中的模型可改为固定使用` }}
            onFollowCurrent={() => update({ [key]: 'parent' })} onSelect={row => update({ [key]: keyOf(row) })}/>}
        </div>
      </SettingsField>
    })}
    {scope === 'global' && titleSettings}
    <div className="os-control os-model-tools">
      <div className="os-model"><ManualModel key={label} {...{value, save, toast}}/></div>
      {(scope !== 'session' || (session?.cwd && (!session.source || session.source === 'omp'))) &&
        <button type="button" aria-haspopup="dialog" onClick={() => openFuseSettings({ ...session, fuseScope: scope })}>配置 Fuse 模型<ArrowUpRight/></button>}
    </div>
  </div>
}

function ManualModel({ value, save, toast }) {
  const [provider, setProvider] = useState(value?.provider || '')
  const [model, setModel] = useState(value?.id || '')
  return <details><summary>手动输入默认模型 ID</summary><div>
      <input aria-label="提供商" placeholder="提供商" value={provider} onChange={e => setProvider(e.target.value)}/>
      <input aria-label="模型 ID" placeholder="模型 ID" value={model} onChange={e => setModel(e.target.value)}/>
      <button type="button" aria-label="保存默认模型" title="保存默认模型" disabled={!provider.trim() || !model.trim()}
        onClick={() => save({ provider: provider.trim(), id: model.trim() }).catch(e => toast(e.message))}><Check/></button>
    </div></details>
}

function ScopeSummary({ config, layers, scope, update, toast }) {
  const list = fields(config)
  return <details className="os-summary">
    <summary>生效设置及来源 · {list.length} 项</summary>
    {list.length === 0 && <p>当前范围使用 revar_forge 和 OMP 的默认设置。</p>}
    {list.map(({ path, before }) => {
      const source = sourceOf(layers, path)
      return <div key={JSON.stringify(path)}><div><b>{fieldLabel(path)}</b><small>{names[source]}</small><p>{display(path, before)}</p></div>
        {source === scope && <button type="button" onClick={() => update(patchValue(path, null)).catch(e => toast(e.message))}>
          <RotateCcw/>{scope === 'global' ? '恢复默认' : '继承'}</button>}</div>
    })}
  </details>
}

// A global export can be restored globally, but its branch default cannot be applied as a lower-layer override.
function portableConfig(config) {
  if (!Object.hasOwn(config, 'originalTurns')) return config
  const { originalTurns, ...rest } = config
  return rest
}

function Templates({ list, config, current, cwd, scope, preview, toast, reload }) {
  const [name, setName] = useState('')
  const [bind, setBind] = useState(false)
  const [onlyOverrides, setOnlyOverrides] = useState(false)
  const [deleting, setDeleting] = useState('')
  const [saving, setSaving] = useState(false)
  async function save() {
    setSaving(true)
    try {
      await call('scopeTemplateSave', { name, config: onlyOverrides ? current : config, cwd: bind ? cwd : undefined })
      setName('')
      reload()
      toast('已保存，可在新建对话时选用')
    } catch (error) { toast(error.message) }
    finally { setSaving(false) }
  }
  async function remove(templateId) {
    try { await call('scopeTemplateDelete', { templateId }); reload(); setDeleting('') }
    catch (error) { toast(error.message) }
  }
  async function load(e) {
    const file = e.target.files[0]
    e.target.value = ''
    if (!file) return
    try {
      if (file.size > 2 * 1024 * 1024) throw Error('配置文件不能超过 2 MB。配置分享包请在全局选择「导入分享包」。')
      const data = JSON.parse((await file.text()).replace(/^\uFEFF/, ''))
      if (data?.format === 'revar-forge-profile') throw Error('请在全局「配置分享与同步」中选择「导入分享包」。')
      const patch = ['forge-scopes-v1', 'orbit-scopes-v1'].includes(data?.format) ? data.config : data
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('请选择 revar_forge 配置文件')
      const applicable = scope === 'global' ? patch : portableConfig(patch)
      preview(applicable, `导入 ${file.name}${applicable === patch ? '' : '（已跳过仅限全局的设置）'}`, true)
    } catch (error) { toast(error.message) }
  }
  return <div className="os-templates">
    {scope === 'global' && <ProfileShare {...{ downloadJson, reload, toast }}/>}
    <h4>导入与导出</h4>
    <p>导出内容可能包含提示词、模型名称和本地路径。分享前请检查文件。</p>
    <div className="os-actions">
      <label><Upload/>导入 JSON<input type="file" accept="application/json,.json" onChange={load}/></label>
      <ExportButton scope={scope} config={current}>导出本层</ExportButton>
      {scope !== 'global' && <ExportButton scope={scope} config={config}>导出生效设置</ExportButton>}
    </div>
    <h4>将当前设置保存为模板</h4>
    <div className="os-actions"><input type="text" aria-label="模板名称" placeholder="模板名称" maxLength={64} value={name} onChange={e => setName(e.target.value)}/>
      <button type="button" disabled={saving || !name.trim()} onClick={save}><Save/>保存模板</button></div>
    {scope !== 'global' && <label><input type="checkbox" checked={onlyOverrides} onChange={e => setOnlyOverrides(e.target.checked)}/>只保存本层覆盖项</label>}
    {cwd && <label><input type="checkbox" checked={bind} onChange={e => setBind(e.target.checked)}/>新建对话时默认使用 {cwd}</label>}
    <h4>会话模板</h4><p>应用到{names[scope]}时仅合并模板中的设置。工作目录仅在新建对话时使用。</p>
    {list.map(item => <div className="os-template" key={item.id}>
      <div><b>{item.name}</b><small>{item.builtin ? '内置' : '自定义'}</small>
        <p>{Object.keys(item.config).map(key => labels[key]).join(' · ') || '继承上级设置'}{item.cwd && ` · ${item.cwd}`}</p></div>
      {deleting === item.id ? <><button type="button" onClick={() => setDeleting('')}>取消</button><button autoFocus type="button" onClick={() => remove(item.id)}>确认删除</button></> : <>
        <button type="button" onClick={() => preview(item.config, `应用「${item.name}」`)}>应用…</button>
        {!item.builtin && <button type="button" title="删除模板" aria-label={`删除${item.name}`} onClick={() => setDeleting(item.id)}><Trash2/></button>}
      </>}
    </div>)}
  </div>
}

export default function ScopeSettings({ session: context, defaultWork, projects = [], initialSection, initialScope = 'global', toast, openTab, templates, titleSettings, Toggle }) {
  // Only an explicitly selected Forge project can supply settings for Hermes viewers.
  const session = context?.source === 'hermes' ? null : context
  const id = session?.sid || session?.id
  const [project, setProject] = useState(null)
  const [level, setLevel] = useState(initialScope)
  const [page, setPage] = useState(initialSection || 'display')
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [review, setReview] = useState(null)
  const [saving, setSaving] = useState(false)
  const seq = useRef(0)
  const choice = project ? project.projectId : session?.projectId || (level === 'project' && session?.sidebarProjectKey)
  const chosen = choice ? projects.find(node => node.id === choice) : null
  const cwd = chosen?.group ? chosen.workDir : project ? chosen?.workDir || project.cwd : session?.cwd
  const projectId = chosen?.group ? undefined : project ? project.projectId : session?.projectId
  const scope = level === 'session' && id ? 'session' : level === 'project' && (cwd || projectId) ? 'project' : 'global'
  const target = { id: project ? undefined : id, cwd, projectId }
  const identity = JSON.stringify(target)
  useEffect(() => { setProject(null); setLevel(initialScope); setReview(null) }, [id, session?.cwd, session?.projectId, initialScope])
  useEffect(() => {
    if (project?.projectId && !chosen) { setProject(null); setReview(null) }
  }, [project, chosen])
  function reload() {
    const ticket = ++seq.current
    call('scopeGet', target).then(result => {
      if (ticket === seq.current) { setData({ ...result, identity }); setError('') }
    }, e => { if (ticket === seq.current) setError(e.message) })
  }
  useEffect(() => {
    setError('')
    reload()
    const off = window.forge.on(e => {
      if (e.type === 'scopeChanged' || e.type === 'scopeTemplates') reload()
    })
    return () => { seq.current++; off() }
  }, [identity])
  async function pickProject() {
    try {
      const selected = await call('pick', { kind: 'folder' })
      if (!selected) return
      setReview(null)
      setProject(!session?.projectId && selected === session?.cwd ? null : {cwd:selected})
      setLevel('project')
    } catch (e) { toast(e.message) }
  }
  async function update(patch) {
    const ticket = ++seq.current
    if (scope === 'project' && chosen?.group) {
      const key = await chosen.resolveProject(chosen.group)
      setProject({projectId:key})
      return call('scopeUpdate', {projectId:key, scope, patch})
    }
    const result = await call('scopeUpdate', { ...target, scope, patch })
    if (ticket === seq.current) setData({ ...result, identity })
    return result
  }
  async function preview(patch, title, imported = false) {
    try {
      const changes = await call('scopePreview', { ...target, scope, patch })
      setReview({ ...changes, title, patch, imported, scope, identity })
      document.querySelector('.os-settings')?.scrollIntoView({ block: 'start' })
    } catch (e) { toast(e.message) }
  }
  async function confirm() {
    setSaving(true)
    try { await update(review.patch); setReview(null); toast(`${names[scope]}设置已更新`) }
    catch (e) { toast(e.message) }
    finally { setSaving(false) }
  }
  if (error) return <div className="os-settings"><p role="alert">{error}</p><button type="button" onClick={reload}>重新读取</button></div>
  if (data?.identity !== identity) return <div className="os-settings">正在读取设置…</div>
  const current = data[scope]
  const effective = scope === 'global' ? current : scope === 'project' ? data.projectConfig : data.config
  const config = scope === 'global' && page !== 'templates' ? effective : portableConfig(effective)
  const layers = { global: data.global }
  if (scope !== 'global') {
    if (data.ancestorConfig) layers.ancestor = data.ancestorConfig
    layers.project = data.project
  }
  if (scope === 'session') layers.session = data.session
  const selected = project ? { cwd, projectId, projectPath:data.projectPath } : session && {...session, projectId:data.projectId, projectPath:data.projectPath}
  const trail = data.projectPath?.join(' / ') || chosen?.path.join(' / ') || cwd || '未关联项目'
  const title = scope === 'session' ? `${session.title || id} · ${trail}` : scope === 'project' ? trail : '所有项目和会话的默认设置'
  const pending = review?.identity === identity && review.scope === scope ? review : null
  const plugins = page === 'plugins'
  const settings = { scope, config, layers, update, toast }
  const directories = page === 'directories'
  const reset = plugins ? Object.fromEntries(['plugins','pluginDirs','mcp','skills','rules','agents'].filter(key => current[key]).map(key => [key,null])) : null
  const resetTitle = plugins ? `清除${names[scope]}插件与能力设置` : scope === 'global' ? '重置全局设置' : `清除${names[scope]}覆盖项`
  const resetLabel = !plugins ? '重置本层' : scope === 'global' ? '重置全局插件' : '恢复插件继承'
  return <section className="os-settings" aria-label="分层设置">
    <div className="os-levels">{Object.entries(levels).map(([name, Icon]) => <button key={name} type="button" aria-pressed={scope === name}
      disabled={saving || (name === 'session' && !id)} onClick={() => {
        if (name === 'project' && !cwd && !projectId) {
          if (!projects.length) { pickProject(); return }
          setProject({projectId:projects[0].id})
        }
        setReview(null)
        if (name === 'session') setProject(null)
        setLevel(name)
      }}><Icon/>{plugins && name === 'global' ? '全局配置' : names[name]}</button>)}
      {projects.length > 0 && <select className="os-project-choice" aria-label="选择树中项目" disabled={saving} value={scope === 'project' ? choice || '' : ''}
        onChange={e => {
          const key = e.target.value
          setProject(key === session?.projectId ? null : {projectId:key})
          setReview(null); setLevel('project')
        }}>
        <option value="" disabled>选择树中项目</option>
        {[...projects].sort((a,b)=>a.path.join(' / ').localeCompare(b.path.join(' / '),'zh-CN')).map(node=>
          <option key={node.id} value={node.id}>{node.path.join(' / ')}</option>)}
      </select>}
      {project && session && <button type="button" onClick={()=>{setProject(null); setReview(null)}}>返回当前项目</button>}
      {!directories && <button type="button" disabled={saving} title="选择按目录分组的旧项目" onClick={pickProject}><FolderOpen/>选择目录</button>}
    </div>
    <div className="os-location"><span title={title}>{title}</span>{!directories && <button type="button" disabled={saving || !Object.keys(reset || current).length}
      onClick={() => preview(reset, resetTitle)}><RotateCcw/>{resetLabel}</button>}</div>
    {directories ? <PluginDirectories key={`${identity}-${scope}`} {...{scope, config, layers, update, toast}}/> : pending ? <div className="os-review"><h4>{pending.title} · {names[scope]}设置</h4>
      <p>{plugins ? '清除本层插件目录引用、面板、AI 和独立能力的覆盖项。保留磁盘文件、其他层和 Fuse 独立设置。' : pending.patch ? '同名设置将被覆盖，未列出的设置保持不变。即使值相同，也会在本层建立覆盖。' : '将清除本层所有独立设置。下级已有的覆盖项、对话命名和 Fuse 设置不受影响。'}</p>
      {pending.imported && <p role="alert">请核对来源，尤其是本地插件目录、AI 工具、审批策略和附加指令。</p>}
      <ScopeChanges {...pending}/>
      {pending.patch && <details><summary>查看完整配置</summary><pre>{JSON.stringify(pending.patch, null, 2)}</pre></details>}
      <div className="os-actions"><button type="button" disabled={saving} onClick={() => setReview(null)}>取消</button><button autoFocus={!pending.imported} type="button" disabled={saving} onClick={confirm}><Check/>确认应用</button></div>
    </div> : <>
      <nav className="os-pages">{pages.map(([key, text, Icon]) => <button type="button" key={key} aria-pressed={key === page} onClick={() => setPage(key)}><Icon/>{text}</button>)}</nav>
      <div key={`${identity}-${scope}-${page}`} className="os-page">
        {scope === 'session' && selected?.source === 'agy' && page !== 'display' && <p>Antigravity 历史只读。此处保存的 OMP 设置仅可用于导出或创建模板，无法在历史会话中执行。</p>}
        {page === 'model' && <>
          <p>默认模型和思考强度选后自动保存，供新对话使用。已有对话保留原来的选择。</p>
          <ModelSettings {...settings} session={selected} defaultWork={defaultWork} titleSettings={titleSettings}/>
          {scope === 'global' && <SettingsField field={originalTurns} Toggle={Toggle} {...settings}/>}
          <p>以下设置在下次连接 OMP 时加载。原有 OMP 配置文件保持不变。</p>
        </>}
        {(page === 'display' || page === 'model') && (page === 'display' ? appearance : engine).map(field => <SettingsField key={field[0]} field={field} {...settings}/>) }
        {page === 'plugins' && <PluginManager session={selected} {...{ scope, config, layers, update, toast, openTab }}/>}
        {page === 'templates' && <Templates list={[...data.templates, ...(templates || [])]} {...{ config, current, cwd, scope, preview, toast, reload }}/>}
      </div>
      <ScopeSummary {...{ config, layers, scope, update, toast }}/>
    </>}
  </section>
}
