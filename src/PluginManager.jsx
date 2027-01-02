import React, { useEffect, useState } from 'react'
import {
  Activity, AlertCircle, ArrowUpRight, BookOpen, Boxes, Bot, ChevronRight, CircleCheck,
  FileText, FolderOpen, Import, ListFilter, Monitor, Network, Plug, Puzzle, RefreshCw, Check,
  Search, ShieldCheck, Unplug, X, RotateCcw
} from 'lucide-react'
import './plugin-manager.css'
import {sourceOf, names as scopeTitle} from './ScopeChanges.jsx'
import ModelDirectories from './ModelDirectories.jsx'
import {isMemoPanel, memoPanelTitle, openFuseSettings, panelTab} from './PluginPanels.jsx'
import './fuse-settings.css'

const labels = { mcp: 'MCP', skills: '技能', rules: '规则', agents: '子代理' }
const icons = { mcp: Plug, skills: BookOpen, rules: FileText, agents: Bot }
const kinds = Object.keys(labels)
const sources = { installed: 'Forge 已安装', forge: 'Forge 工程', global: 'Gemini 全局', workspace: '工作区', pool: 'Gemini 插件池', import: '外部引用', user: '用户', project: '项目', builtin: '内置' }
const tabs = [['plugins', 'Forge 插件', Puzzle], ['resources', 'OMP 扩展与技能', Boxes], ['logs', '诊断与日志', Activity]]
const extensionDescriptions = {
  'settings-zh.ts': '中文设置 · /sz、/settings-zh',
  'strata-native-video.ts': '原生视频 · /nv、/native-video',
  'krill-gemini-prompt.ts': '改写模型请求中的 RFC 2119 提示词标题',
  'forge-compaction.ts': 'Forge 受管压缩与长期摘要',
}
const formatTime = at => new Date(at).toLocaleString('zh-CN', { hour12: false })
const matches = (query, ...fields) => !query || fields.some(value => value?.toLowerCase().includes(query))
const pluginTitle = plugin => plugin.nativeMemo ? memoPanelTitle : plugin.title
const call = (method, params) => window.forge.call(method, params)

const directories = { work: '工作目录', image: '图片目录', video: '视频目录', audio: '音频目录' }
export function PluginDirectories({ scope, config, layers, update, toast, disabled }) {
  const [busy, setBusy] = useState(false)
  const reset = scope === 'global' ? '恢复默认' : '恢复继承'
  async function change(key, clear = false) {
    setBusy(true)
    try {
      const path = clear ? null : await call('pick', { kind: 'folder' })
      if (clear || path) await update({ pluginDirs: { [key]: path } })
    } catch (error) { toast(error.message) }
    finally { setBusy(false) }
  }
  return <div className="os-directories">
    <p>工作目录用于插件任务和中间文件。支持分类输出的工具会将图片、视频和音频写入对应目录。</p>
    <p>选择后自动保存，已运行的工具下次启动时加载。更改目录不会移动已有文件、对话历史或更改对话工作路径。</p>
    {Object.entries(directories).map(([key, label]) => {
      const from = sourceOf(layers,['pluginDirs',key])
      const overridden = from === scope
      const path = config.pluginDirs?.[key]
      return <div className="os-directory" key={key}>
        <div><strong>{label}</strong><small data-override={overridden}>{overridden ? '本层设置' : from ? `继承自${scopeTitle[from]}` : '使用默认值'}</small>
          <code title={path}>{path || '由工具决定'}</code></div>
        <button type="button" disabled={disabled || busy} aria-label={`选择${label}`} onClick={() => change(key)}><FolderOpen size={14}/>选择目录</button>
        <button type="button" disabled={disabled || busy || !overridden} title={reset} aria-label={`${label} · ${reset}`} onClick={() => change(key, true)}><RotateCcw size={14}/>{reset}</button>
      </div>
    })}
  </div>
}

function PluginRepositories({ repositories, setRepositories, disabled, run, choose }) {
  const [address, setAddress] = useState('')
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  function manage(action, source) {
    run(async () => {
      if (action === 'add' && !source) {
        source = await call('pick', { kind: 'folder' })
        if (!source) return
      }
      setStatus({ add: '正在添加仓库…', refresh: '正在刷新仓库…', remove: '正在移除记录…' }[action])
      setError('')
      try {
        const result = await call('pluginRepositories', { action, source })
        setRepositories(result.repositories)
        if (action === 'add' && source === address.trim()) setAddress('')
      } catch (e) { setError(e.message) }
      finally { setStatus('') }
    })
  }
  return <section className="op-repositories" aria-label="插件仓库" aria-busy={!!status}>
    <p>仓库地址仅保存在本机，相对路径从数据目录 data 算起。私有仓库请先用 Git 或 gh 登录 GitHub，地址中请勿填写令牌。</p>
    <form onSubmit={e => { e.preventDefault(); manage('add', address.trim()) }}>
      <button type="button" className="op-btn" disabled={disabled} onClick={() => manage('add')}><FolderOpen size={14}/>添加本机目录</button>
      <input type="text" aria-label="仓库地址或路径" placeholder="https://github.com/owner/repo 或本机路径" autoComplete="off" spellCheck={false}
        required disabled={disabled} value={address} onChange={e => setAddress(e.target.value)}/>
      <button type="submit" className="op-btn" disabled={disabled || !address.trim()}>添加仓库</button>
    </form>
    {status && <p role="status">{status}</p>}
    {error && <p className="op-warn" role="alert">{error}</p>}
    {!status && !error && !repositories.length && <p>尚未添加插件仓库。添加和刷新不会安装或启用插件。</p>}
    {repositories.map(({source, root, plugins, error}) => <article className="op-resource" key={source}>
      <h4 className="op-path"><span><code title={root}>{source}</code> · {plugins.length} 个插件</span>
        <button type="button" className="op-btn" disabled={disabled} onClick={() => manage('refresh', source)}><RefreshCw size={13}/>刷新</button>
        <button type="button" className="op-btn" disabled={disabled} title="仅移除仓库记录，保留文件和已安装的插件" onClick={() => manage('remove', source)}>移除</button>
      </h4>
      {error && <p className="op-warn" role="alert">{error}</p>}
      {plugins.map(plugin => <div className="op-resource-row" key={plugin.path}>
        <Puzzle size={14}/><div className="op-copy"><strong>{plugin.title}</strong>
          <small title={plugin.path}>{plugin.id}{plugin.version && ` · v${plugin.version}`}</small></div>
        <button type="button" className="op-btn" disabled={disabled} onClick={() => choose(plugin.path)}><Import size={13}/>导入</button>
      </div>)}
    </article>)}
  </section>
}

function UninstallCopy({ plugin, disabled, onConfirm }) {
  const [confirming, setConfirming] = useState(false)
  if (!confirming) return <button type="button" className="op-btn" disabled={disabled}
    onClick={() => setConfirming(true)}><Unplug size={13}/>卸载独立副本</button>
  return <div className="os-uninstall">
    <p>确定卸载「{plugin.title}」？仅卸载独立副本，保留原目录及数据。所有使用此副本的项目和会话都会受到影响。</p>
    <div className="op-buttons">
      <button type="button" className="op-btn" disabled={disabled} onClick={() => setConfirming(false)}>取消</button>
      <button type="button" className="op-btn" autoFocus disabled={disabled} onClick={onConfirm}>确认卸载</button>
    </div>
  </div>
}

const migrationStatus = {
  'would-copy': '待复制', copied: '已复制', 'skipped-existing': '已存在，跳过',
  'skipped-opt-in': '未勾选，跳过', protected: '受保护，跳过', 'missing-source': '缺少源文件'
}

function OmpResourceMigration({ disabled, run, refresh }) {
  const [request, setRequest] = useState(null)
  const [report, setReport] = useState(null)
  function migrate(preview, includeFingerprintRewrite) {
    const options = { preview, includeFingerprintRewrite }
    setRequest(options)
    run(async () => {
      try {
        const { entries, summary, legacyAvailable } = await call('ompResourceMigration', options)
        setReport({ ...options, entries, summary, legacyAvailable })
        if (!preview) refresh()
      } finally { setRequest(null) }
    })
  }
  if (!report && !request) return <div className="op-buttons">
    <button type="button" className="op-btn" disabled={disabled} onClick={() => migrate(true, false)}>
      <Import size={14} />从原版 OMP 迁移或安装可选扩展</button>
  </div>
  const { preview, includeFingerprintRewrite } = request || report
  return <section className="op-import" aria-label="从原版 OMP 迁移" aria-busy={!!request}>
    <strong>{preview ? '迁移预览' : request ? '正在安装…' : '迁移结果'}</strong>
    {preview && report?.legacyAvailable === false && <p>未找到原版 OMP 配置目录。仍可安装下方的本机可选扩展。</p>}
    <p>这里只补齐缺失文件，保留受管压缩和个人配置。新安装的扩展在下次启动会话进程时加载。</p>
    {report?.entries.some(item => item.kind === 'skill') && <p>只导入清单内的技能，过滤已识别的凭据和旧宿主路径。请先确认来源可信。</p>}
    {preview && report?.entries.some(item => item.path === 'extensions/krill-gemini-prompt.ts') && <label><input type="checkbox" checked={includeFingerprintRewrite} disabled={disabled}
      onChange={e => migrate(true, e.target.checked)} /> 同时安装 krill-gemini-prompt，允许它改写模型请求（可选）</label>}
    {request ? <p role="status">{preview ? '正在读取迁移预览…' : '正在复制缺失的文件…'}</p> : <>
      <p role="status">{preview ? `待复制 ${report.entries.filter(item => item.status === 'would-copy').length}` : `已复制 ${report.summary.copied}`}
        {' · '}已存在 {report.summary.skippedExisting} · 缺少源文件 {report.summary.missingSource} · 未勾选 {report.summary.skippedOptIn}</p>
      <details><summary>文件明细（{report.entries.length}）</summary>
        {report.entries.map(({ path, status, redacted, adapted }, index) => <div className="op-entry" key={`${path}:${index}`}>
          <code>{path}</code><small>{[migrationStatus[status] || '已跳过', redacted && '已脱敏', adapted && '已适配'].filter(Boolean).join(' · ')}</small>
        </div>)}
      </details>
    </>}
    <div className="op-buttons">
      <button type="button" className="op-btn" disabled={!!request} onClick={() => setReport(null)}>{preview ? '取消' : '关闭'}</button>
      {preview && <button type="button" className="op-btn" disabled={disabled || !!request || !report?.summary.wouldCopy}
        onClick={() => migrate(false, includeFingerprintRewrite)}>确认安装</button>}
    </div>
  </section>
}

function PluginChoice({ checked = false, label, title, onChange, disabled, locked, source, scope, status }) {
  const own = scope === source
  const origin = status || (own ? `${scopeTitle[scope]}设置` : source ? `继承自${scopeTitle[source]}` : '默认设置')
  return <div className="op-setting">
    <small data-own={own}>{origin}</small>
    <div className="op-choice" role="group" aria-label={label} title={title}>
      {[true,false].map(on => <button key={String(on)} type="button" className={on ? 'op-enable' : ''}
        aria-pressed={on === checked} disabled={disabled || (locked && on)} onClick={() => onChange(on)}>
        {on === checked && <Check/>}{on ? '开启' : '关闭'}
      </button>)}
      <button type="button" className="op-reset" disabled={disabled || !own}
        onClick={() => onChange(null)}>{scope === 'global' ? '恢复默认' : '恢复继承'}</button>
    </div>
  </div>
}

export default function PluginManager({ session, scope, config = {}, layers = {}, update, toast, openTab }) {
  const [page, setPage] = useState('plugins')
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState('')
  const [catalog, setCatalog] = useState(null)
  const [fuse, setFuse] = useState(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [serial, setSerial] = useState(0)
  const [pending, setPending] = useState(null)
  const [repositories, setRepositories] = useState(null)
  const [dirty, setDirty] = useState(false)
  const id = session?.id, cwd = session?.cwd, sid = session?.sid, projectId = session?.projectId
  const current = layers[scope] || {}
  const search = query.trim().toLowerCase()
  const selected = JSON.stringify({ pluginDirs: config.pluginDirs, modelDirs: config.modelDirs, plugins: config.plugins, mcp: config.mcp, skills: config.skills, rules: config.rules, agents: config.agents })
  const refresh = () => setSerial(n => n + 1)
  useEffect(() => {
    let stale = false
    setLoading(true)
    setError('')
    const params = { id: sid || id, projectId, cwd: scope === 'global' ? undefined : cwd, scope, config: JSON.parse(selected) }
    Promise.all([call('pluginCatalog', params), call('sidecars', params)]).then(async ([data, panels]) => {
      // Inspect only the private engine's user extension directory. Do not import modules to list them.
      if (data.standalone) {
        try {
          const {privateAgent, standalone, ompResourceMigration} = await call('info')
          data.ompResourceMigration = ompResourceMigration
          if (standalone && privateAgent) data.extensions = (await call('paths', {cwd:privateAgent, path:'extensions'}))
            .filter(file => !file.dir && /\.(ts|js)$/.test(file.name) && !file.name.startsWith('.'))
        } catch { data.extensionError = '无法读取独立版 OMP 扩展目录' }
      }
      if (!stale) setCatalog({ ...data, panels })
    }).catch(e => { if (!stale) setError(e.message) }).finally(() => { if (!stale) setLoading(false) })
    return () => { stale = true }
  }, [id, sid, cwd, projectId, scope, selected, serial])
  useEffect(() => { setPending(null); setExpanded(''); setCatalog(null) }, [scope, id, cwd, projectId])
  useEffect(() => {
    if (page !== 'plugins') return
    let ticket = 0
    function load() {
      const seq = ++ticket
      call('fuseSettings', { id, sid, cwd, projectId, scope }).then(value => {
        if (seq === ticket) setFuse(value || { error: '当前后台未返回 Fuse 设置' })
      }, e => { if (seq === ticket) setFuse({ error: e.message }) })
    }
    setFuse(null)
    load()
    window.addEventListener('forge:fuse-saved', load)
    const off = window.forge.on(e => { if (e.type === 'fuse' && e.id === id) load() })
    return () => { ticket++; off(); window.removeEventListener('forge:fuse-saved', load) }
  }, [page, id, sid, cwd, projectId, scope, serial])
  const disabled = busy || loading
  async function run(action) {
    setBusy(true)
    try { await action() } catch (e) { toast(e.message) } finally { setBusy(false) }
  }
  function save(patch, affectsWorker = true) {
    return run(async () => {
      await update(patch)
      if (affectsWorker) setDirty(true)
      setPending(null)
      refresh()
    })
  }
  function toggleRepositories() {
    if (repositories) return setRepositories(null)
    run(async () => {
      const result = await call('pluginRepositories', { action: 'list' })
      setRepositories(result.repositories)
    })
  }
  function choose(source) {
    run(async () => {
      const path = source || await call('pick', { kind: 'folder' })
      if (!path) return
      const item = await call('pluginImport', { id: sid || id, path })
      setRepositories(null)
      setPending(item)
    })
  }
  function selectSource(entry, install = false) {
    run(async () => {
      const selected = install ? await call('pluginInstall', { id: sid || id, path: entry.path }) : entry
      if (install) {
        setPending(null)
        refresh()
        toast(`已安装到 ${selected.path}`)
      }
      await update({ plugins: { [selected.id]: { path: selected.path, ai: false, panel: false } } })
      setDirty(true)
      setQuery(''); setFilter('all'); setExpanded(selected.id); setPending(null)
      refresh()
    })
  }
  function uninstall(p) {
    run(async () => {
      await call('pluginUninstall', { path: p.path })
      setExpanded('')
      setDirty(true)
      refresh()
      toast(`已卸载「${p.title}」的独立副本`)
    })
  }
  function reload() {
    run(async () => {
      const result = await call('pluginReload', { id, cwd, sid, projectId })
      toast(result.reloading ? '正在重新连接当前会话' : '下次连接会话时加载最新设置')
      setDirty(false)
      refresh()
    })
  }
  function reveal(path) {
    return <button type="button" className="op-icon" title={`在文件夹中显示 ${path}`} aria-label="在文件夹中显示"
      onClick={() => run(() => call('path', { action: 'reveal', path }))}><FolderOpen size={14} /></button>
  }
  function itemRow(kind, item, plugin) {
    const Icon = icons[kind]
    const field = item.key
    const reason = item.reason || (item.disabled && '源配置已停用') || item.conflict
    const external = kind === 'mcp' && item.external ? '仅限制工具，不停止外部服务' : ''
    const detail = [item.type, item.source && sources[item.source], item.external && `复用 OMP · ${item.external}`,
      item.always && '常驻规则', item.bytes && `${(item.bytes / 1024).toFixed(1)} KiB`,
      item.estimatedTokens && `全文粗估 ${item.estimatedTokens.toLocaleString()} tokens`, external].filter(Boolean).join(' · ')
    const patch = value => save({ [kind]: { [field]: value } })
    return <div className="op-resource-row" key={`${kind}:${field}:${item.path}`}>
      <Icon size={15} /><div className="op-copy"><strong title={item.path}>{item.name}</strong>
        <small className={reason ? 'op-warn' : ''} title={item.estimatedTokens ? '按全文每 3.5 字节约 1 Token 粗估。按需载入的文件不一定计入当前上下文。' : undefined}>{reason || detail || labels[kind]}</small></div>
      {item.path && reveal(item.path)}
      <PluginChoice checked={item.active} disabled={disabled} scope={scope} source={sourceOf(layers,[kind,field])}
        locked={!!item.disabled || !!item.reason || (plugin && !plugin.ai && !item.active)}
        label={`${labels[kind]} ${item.name}`} title={reason || (plugin && !plugin.ai ? '请先启用插件的 AI 能力' : undefined)} onChange={patch} />
    </div>
  }
  function openPanel(entry) {
    return run(async () => {
      const live = await call('sidecars', { id, sid, cwd })
      const active = live.find(p => p.pluginId === entry.pluginId && p.sidecarId === entry.sidecarId)
      if (!active?.enabled || !active.supported || active.sourcePath !== entry.sourcePath || active.kind !== entry.kind) {
        throw Error('当前会话未启用此来源的面板，请检查项目与会话设置。')
      }
      openTab(panelTab(active))
    })
  }
  function panelRow(plugin, panel) {
    const entry = catalog.panels.find(p => p.pluginId === plugin.id && p.sidecarId === panel.id)
    return <div className="op-resource-row" key={panel.id}>
      <Monitor size={15} /><div className="op-copy"><strong>{panel.title}</strong>
        <small>{entry?.reason || (entry?.dynamic ? '独立进程面板 · 首次打开需信任本机插件' : entry?.staticFile ? '本地静态页面' : '由 revar_forge 提供对应功能')}</small></div>
      {entry?.supported && <button type="button" className="op-btn" onClick={() => openPanel(entry)} disabled={!plugin.panel || !id || !openTab || disabled}>
        打开<ArrowUpRight size={13} /></button>}
    </div>
  }
  const hasPanel = p => p.nativeMemo || p.panels.length > 0
  const panelEnabled = p => p.panel
  function pluginRow(p) {
    const items = kinds.flatMap(k => p[k])
    const memo = p.nativeMemo && catalog.panels.find(isMemoPanel)
    const supported = p.nativeMemo ? memo?.supported : catalog.panels.some(item => item.pluginId === p.id && item.supported)
    const here = current.plugins?.[p.id] || {}
    const combined = p.id === 'local-comfyui' && p.panels.some(panel => panel.id === 'comfy_monitor') && p.mcp.some(item => item.name === 'comfy')
    const controls = []
    const aiLocked = !items.some(i => !i.reason)
    if (combined) controls.push({ fields:['ai','panel'], label:'AI、面板', locked:!supported || aiLocked })
    else {
      if (hasPanel(p)) controls.push({ fields:['panel'], label:'面板', locked:!supported })
      if (!p.nativeMemo && items.length) controls.push({ fields:['ai'], label:'AI', locked:aiLocked })
    }
    const toggle = (fields, value) => {
      const patch = Object.fromEntries(fields.map(field => [field, value]))
      if (value && !p.nativeMemo && (p.needsSelection || p.pinned)) patch.path = p.path
      if (value && p.needsSelection && fields.length === 1) patch[fields[0] === 'ai' ? 'panel' : 'ai'] = false
      return save({ plugins: { [p.id]: patch } }, p.needsSelection || fields.includes('ai'))
    }
    const action = ({fields, label, locked}) => {
      const origins = fields.map(field => sourceOf(layers,['plugins',p.id,field]))
      const source = origins.includes(scope) ? scope : origins[0]
      const mixed = combined && !!p.ai !== !!p.panel
      const status = mixed ? (p.ai ? '仅 AI 已开启' : '仅面板已开启') : origins.some(v => v !== source) ? '多层设置' : undefined
      const checked = mixed ? null : fields[0] === 'panel' ? !!panelEnabled(p) : !!p.ai
      return <div className="op-control" key={label}>
        <span>{label}</span><PluginChoice label={`${p.title} ${label}`} {...{checked, scope, source, status, disabled, locked}}
          title={locked ? '展开查看兼容性说明' : undefined} onChange={value => toggle(fields, value)} />
      </div>
    }
    const open = expanded === p.id
    const attention = p.invalid || p.diagnostics.length > 0 || (p.panels.length > 0 && !supported)
    return <article key={p.id} className="op-plugin" data-open={open}>
      <div className={p.nativeMemo ? 'op-heading os-memo' : 'op-heading'}>
        <button type="button" className="op-summary" onClick={() => setExpanded(open ? '' : p.id)} aria-expanded={open}>
          <ChevronRight size={14} className="op-chevron" />
          <span className="op-copy"><strong>{pluginTitle(p)}{attention && <AlertCircle size={13} />}</strong>
            <small>{p.nativeMemo ? '内置 · 面板 · 笔记、待办、文件与链接' : [sources[p.source], p.panels.length && '面板', ...kinds.map(k => p[k].length && `${labels[k]} ${p[k].length}`),
              p.partial && '部分启用', p.original !== undefined && `原宿主${p.original ? '已开启' : '已关闭'}`].filter(Boolean).join(' · ')}</small></span>
        </button>
        {p.nativeMemo && id && openTab && <button type="button" className="op-btn" disabled={disabled || !panelEnabled(p) || !memo?.enabled || !supported}
          onClick={() => openPanel(memo)}>打开<ArrowUpRight size={13} /></button>}
        {!!controls.length && <div className="op-controls">{controls.map(action)}</div>}
      </div>
      {open && p.nativeMemo && <div className="op-details">
        <div className="op-resource-row"><Monitor size={15} /><div className="op-copy"><strong>{p.title}</strong>
          <small>{memo?.reason || '从右侧「插件」打开。档案只读，无需启动外部进程。'}</small></div></div>
      </div>}
      {open && !p.nativeMemo && <div className="op-details">
        <div className="op-path"><span>{[p.id, p.version && `v${p.version}`, p.author].filter(Boolean).join(' · ')}</span>
          {reveal(p.path)} {here.path && <button type="button" className="op-btn" disabled={disabled}
            onClick={() => save({ plugins: { [p.id]: null } })}><Unplug size={13} />{p.source === 'import' ? '移除引用' : '取消指定来源'}</button>}</div>
        <code>{p.path}</code>
        {p.source === 'installed' && <UninstallCopy key={p.path} plugin={p} disabled={disabled} onConfirm={()=>uninstall(p)}/>}
        {p.pinned && <p>已指定此目录。取消指定会清除本层插件开关，保留磁盘文件。</p>}
        {p.needsSelection && <p>新来源未授权。{combined ? '开启时将绑定此目录，同时启用 AI 和面板。' : '开启面板或 AI 时会绑定此目录，另一项保持关闭。'}</p>}
        {p.alternatives?.map(other => <div key={other.path} className="op-path">
          <span>{sources[other.source]} · <code>{other.path}</code></span>
          <button type="button" className="op-btn" disabled={disabled} onClick={() => selectSource({ id: p.id, path: other.path })}>切换并停用</button>
        </div>)}
        {p.description && <p>{p.description}</p>}
        {!items.length && !!p.panels.length && <p className="op-success">仅面板，不向模型添加上下文</p>}
        {p.panels.map(panel => panelRow(p, panel))}
        {combined && <p>AI 和面板共用开关。可从右侧「插件」打开 ComfyUI Monitor。{p.ai !== p.panel && '当前沿用原有的单项设置，选择开启或关闭会同时更改两项。'}</p>}
        {kinds.map(k => p[k].map(item => itemRow(k, item, p)))}
        {p.partial && <p>当前仅加载已勾选的能力。单项开关可调整继承自 OMP 的组合。</p>}
        {!p.independent && p.id === 'workspace-plugin-manager' && <p>可直接在本页切换作用域并管理插件，无需启动原面板。</p>}
        {p.diagnostics.map((msg, i) => <p key={i} className="op-warn">{msg}</p>)}
      </div>}
    </article>
  }
  function resources() {
    const sections = []
    if (filter === 'all' || filter === 'extensions') {
      const extensions = catalog.extensions?.filter(item => matches(search, item.name, item.path, extensionDescriptions[item.name]))
      if (catalog.extensionError) sections.push(<p key="error" className="op-warn">{catalog.extensionError}</p>)
      if (extensions?.length) sections.push(<div className="op-resource" key="extensions">
        <h4>OMP 用户扩展 · 已安装文件 <small>{extensions.length}</small></h4>
        {extensions.map(item => <div key={item.path} className="op-resource-row">
          <Boxes size={15}/><div className="op-copy"><strong title={item.path}>{item.name}</strong>
            <small>{extensionDescriptions[item.name] || 'OMP 用户扩展'}</small></div>{reveal(item.path)}
        </div>)}
      </div>)
    }
    for (const k of kinds) {
      if (filter !== 'all' && filter !== k) continue
      for (const source of ['native', 'optional']) {
        const rows = catalog[source][k].filter(item => !item.owner && !(source === 'optional' && item.external) && matches(search, item.name, item.path))
        if (!rows.length) continue
        sections.push(<div className="op-resource" key={source + k}>
          <h4>{labels[k]} · {source === 'native' ? 'OMP' : 'Gemini 独立配置'} <small>{rows.length}</small></h4>
          {rows.map(item => itemRow(k, item))}</div>)
      }
    }
    return <>{sections.length ? sections : <p className="op-empty">未找到匹配的能力</p>}</>
  }
  function logs() {
    const { runtime, diagnostics, logs, plugins, panels } = catalog
    const issues = [...diagnostics, ...plugins.flatMap(p => p.diagnostics.map(s => `${p.title} · ${s}`)),
      ...panels.filter(p => !p.supported).map(p => `${p.title} · ${p.reason}`)]
    return <div className="op-diagnostics">
      <h4>会话最近一次上报</h4>
      {runtime ? <><p>{formatTime(runtime.at)} · 已隐藏 {runtime.hidden} 个外部工具</p>
        {runtime.servers.map(([name, count]) => <div className="op-entry" key={name}><Plug size={14} />{name} · {count ? `${count} 个工具` : '上报时尚未发现工具'}</div>)}</>
        : <p>暂无插件运行记录。会话连接后才可获得实际工具数量。</p>}
      <h4>兼容性检查 <small>{issues.length}</small></h4>
      {issues.length ? issues.map((msg, i) => <div key={i} className="op-entry"><AlertCircle size={14} />{msg}</div>)
        : <div className="op-entry"><CircleCheck size={14} />未发现清单问题</div>}
      <h4>本次后台运行日志</h4>
      {!logs.length && <p>尚无导入或加载记录</p>}
      {logs.map((row, i) => <div className="op-entry" key={i}><time>{formatTime(row.at)}</time>{row.message}</div>)}
    </div>
  }
  const fuseSource = fuse?.source ? (fuse.source === scope ? `${scopeTitle[scope]}设置` : `继承自${scopeTitle[fuse.source]}`)
    : fuse?.overridden && !fuse.overrides ? `${scopeTitle[scope]}设置` : '默认设置'
  const showFuse = page === 'plugins' && filter !== 'panel' && (filter !== 'on' || fuse?.config?.enabled)
    && matches(search, 'Fuse', '内置 多级调度 指挥官 Worker 子代理 模型池')
  const rows = catalog?.plugins.filter(p => {
    if (filter === 'on' && !panelEnabled(p) && !p.ai) return false
    if (filter === 'panel' && !hasPanel(p)) return false
    if (filter === 'ai' && !kinds.some(k => p[k].length)) return false
    return matches(search, pluginTitle(p), p.panels.length ? 'sidecar 侧栏面板' : '', p.id, p.name, p.description, ...p.panels.map(panel => panel.title), ...kinds.flatMap(k => p[k].map(i => i.name)))
  })
  return <section className="forge-plugins" aria-label="插件管理">
    <div className="op-top">
      <div className="op-tabs">{tabs.map(([key, label, Icon]) => <button type="button" key={key} aria-pressed={key === page}
        onClick={() => { setPage(key); setFilter('all'); setQuery('') }}><Icon size={14} />{label}</button>)}</div>
      <div className="op-buttons">
        <button type="button" className="op-icon" title="重新扫描" aria-label="重新扫描" onClick={refresh} disabled={disabled}><RefreshCw size={14} /></button>
        {page === 'plugins' && <>
          <button type="button" className="op-btn" aria-expanded={!!repositories} disabled={disabled || !!pending}
            onClick={toggleRepositories}><Boxes size={14}/>插件仓库</button>
          <button type="button" className="op-btn" onClick={() => choose()} disabled={disabled}><Import size={14} />导入目录</button>
        </>}
      </div>
    </div>
    {page === 'plugins' && repositories && <PluginRepositories {...{repositories, setRepositories, disabled, run, choose}}/>}
    {page === 'resources' && scope === 'global' && catalog?.ompResourceMigration === true &&
      <OmpResourceMigration {...{ disabled, run, refresh }} />}
    {pending && <div className="op-import"><strong>{pending.title}</strong><code>{pending.path}</code>
      <p>引用会使用原目录。安装会将文件复制到 Forge 用户目录，保留原件。选定的来源会在{scopeTitle[scope]}关闭面板和 AI，启用前请确认来源可信，AI 工具可能运行本地命令。</p>
      {pending.target && <code>{pending.exists ? '已有同名副本，不会覆盖' : '安装到'} · {pending.target}</code>}
      <div className="op-buttons"><button type="button" className="op-btn" disabled={disabled} onClick={() => setPending(null)}>取消</button>
        <button type="button" className="op-btn" disabled={disabled} onClick={() => selectSource(pending)}>引用原目录</button>
        <button type="button" className="op-btn" disabled={disabled || pending.exists || !pending.target} onClick={() => selectSource(pending, true)}>安装独立副本</button>
      </div></div>}
    {page === 'plugins' && <details className="os-directory-settings"><summary>插件工作目录与媒体输出</summary>
      <PluginDirectories {...{scope, config, layers, update, toast, disabled}}/>
    </details>}
    {page === 'plugins' && <ModelDirectories key={JSON.stringify([scope, id, sid, cwd, projectId])} {...{scope, config, layers, disabled}}
      update={async patch => { await update(patch); setDirty(true) }}/>}
    {page === 'plugins' && <p className="op-hint">Forge 插件提供面板和 AI 工具。斜杠命令、用户技能和可选扩展见「OMP 扩展与技能」。</p>}
    {page !== 'logs' && <>
      <div className="op-search"><Search size={15} /><input type="search" placeholder={page === 'plugins' ? '搜索插件、服务或技能' : '搜索名称或路径'}
        value={query} onChange={e => setQuery(e.target.value)} />
        {query && <button type="button" aria-label="清空搜索" onClick={() => setQuery('')}><X size={14} /></button>}
        <ListFilter size={15} /><select value={filter} aria-label="筛选" onChange={e => setFilter(e.target.value)}>
          <option value="all">全部</option>{Object.entries(page === 'plugins' ? { on: '已启用', panel: '含面板', ai: '含 AI' } : catalog?.standalone ? { extensions:'扩展', ...labels } : labels)
            .map(([key, value]) => <option value={key} key={key}>{value}</option>)}
        </select></div>
      <p className="op-hint"><ShieldCheck size={14} />{scope === 'global' ? '项目和会话默认跟随全局配置。下级单独修改的选项会保留。' : scope === 'project' ? '本项目逐层继承上级和全局配置。单独修改的选项会应用于项目内的会话。' : '会话优先继承项目，项目未设置的选项跟随全局。修改只影响当前会话。'}</p>
      {page === 'resources' && <p>这里列出已安装的扩展，新会话进程启动时加载。Forge 插件提供的技能和工具在对应插件下管理。</p>}
    </>}
    <div className="op-reload"><span>{dirty ? '配置已更新。' : ''}AI 变更在下次连接时生效。</span>
      {id && session?.source !== 'omp-legacy' && session?.source !== 'agy' && <button type="button" className="op-btn" disabled={disabled} onClick={reload}><RefreshCw size={13} />重载当前会话</button>}</div>
    {showFuse && <article className="op-fuse">
      <Network className="fs-mark"/>
      <div className="op-copy"><strong>Fuse <small>内置 · 多级调度</small></strong>
        <small title={fuse?.error}>{!fuse ? '正在读取设置…' : !fuse.config ? '后台未返回 Fuse 设置，点击查看详情'
          : `${fuse.config.enabled ? '已开启' : '已关闭'} · ${fuseSource}${fuse.overrides?.length ? ` · 本层单独设置 ${fuse.overrides.length} 项` : ''}`}</small>
      </div>
      <button type="button" className="op-btn" aria-haspopup="dialog" onClick={() => openFuseSettings({ ...session, fuseScope: scope })}>配置 Fuse<ArrowUpRight/></button>
    </article>}
    {error ? <p className="op-warn" role="alert">{error}</p> : !catalog ? <p className="op-empty">正在读取本地清单…</p>
      : page === 'logs' ? logs() : page === 'resources' ? resources()
        : rows.length ? <div className="op-list">{rows.map(pluginRow)}</div> : !showFuse && <p className="op-empty">未找到插件，可导入包含 plugin.json 的目录。</p>}
  </section>
}
