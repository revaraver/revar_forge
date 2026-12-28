import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  Bot, Check, ChevronDown, Folder, Gauge, GitFork, Globe2, MessageSquare, Network,
  Pencil, Plus, RotateCcw, Save, ShieldCheck, Sparkles, UserRound, Users, X,
} from 'lucide-react'
import ModelPicker from './ModelPicker.jsx'
import { combine, effortHint, effortSelectors, getCachedCatalog, keyOf as route, loadCatalog, setCachedCatalog, subscribeCatalog } from './modelCatalog.mjs'
import { choices, names } from './ScopeChanges.jsx'
import { changedFuseFields, fuseLayer, mergeFuse } from '../backend/fuse-layers.mjs'
import './fuse-settings.css'

const scopes = { global: Globe2, project: Folder, session: MessageSquare }
const strategies = [
  ['auto', '自动', '按任务选择分工', Sparkles],
  ['solo', '独立执行', '仅一级处理', UserRound],
  ['direct', '直接派单', '一级直派 Worker', Users],
  ['single', '单指挥官', '同时一位二级', GitFork],
  ['multi', '多指挥官', '多组并行执行', Network],
]
const tierNames = { high:'高智', low:'低智' }
const roles = { captain: '二级指挥官', worker: '三级 Worker', pool: '授权模型池', ...tierNames }
const limits = { maxCaptains: '二级指挥官', maxPerCaptain: '每位指挥官的 Worker', maxWorkers: '会话总 Worker', budget: '费用上限（美元）' }
const overrideNames = {
  enabled: '启用 Fuse', strategy: '调度策略', roles: '角色预设', pool: '授权模型池', ...limits,
  'captain.model': '二级模型', 'worker.model': '三级模型', 'captain.level': '二级思考强度', 'worker.level': '三级思考强度',
  'captain.autonomy': '二级自主程度', 'worker.autonomy': '三级自主程度', maxCaptains: '二级并发上限',
}
const captainAutonomy = [
  ['execute', '执行型', '固定人员工单'],
  ['manage', '管理型', '可在原工单外追加只读核查角色'],
  ['lead', '负责型', '一级明确授权可增派时，可组织组内执行及核查人员'],
]
const workerAutonomy = [
  ['strict', '严格执行', '按工单与既定要求实现，不自行扩展'],
  ['implement', '自主实现', '可在工单内自主决定实现方式'],
  ['own', '独立负责', '独立处理实现决策并承担实现结果'],
]
const autonomyOptions = {
  captain: Object.fromEntries(captainAutonomy.map(([value, label, hint]) => [value, { label, hint }])),
  worker: Object.fromEntries(workerAutonomy.map(([value, label, hint]) => [value, { label, hint }])),
}
const roleLimits = { max: 32, name: 40, prompt: 4000 }
export function normalizeConfig(config) {
  const source = config || {}
  const roles = Array.isArray(source.roles)
    ? source.roles.map(role => ({
      name: typeof role?.name === 'string' ? role.name : '',
      prompt: typeof role?.prompt === 'string' ? role.prompt : '',
    }))
    : []
  const captain = source.captain || {}
  const worker = source.worker || {}
  return {
    ...source,
    roles,
    captain: { ...captain, autonomy: autonomyOptions.captain[captain.autonomy] ? captain.autonomy : 'execute' },
    worker: { ...worker, autonomy: autonomyOptions.worker[worker.autonomy] ? worker.autonomy : 'implement' },
  }
}
export function roleError(roles) {
  if (!Array.isArray(roles)) return '角色配置格式无效'
  if (roles.length > roleLimits.max) return `最多添加 ${roleLimits.max} 个角色`
  const seen = new Set()
  for (const [index, role] of roles.entries()) {
    const name = String(role?.name ?? '').trim()
    const prompt = String(role?.prompt ?? '')
    if (!name || name.length > roleLimits.name) return `第 ${index + 1} 个角色名称需为 1–${roleLimits.name} 个字符`
    if (seen.has(name)) return `角色名称重复：${name}`
    seen.add(name)
    if (!prompt.trim() || prompt.length > roleLimits.prompt) return `角色「${name}」正文需为 1–${roleLimits.prompt} 个字符`
  }
  return ''
}
const readError = e => {
  const text = String(e?.message || e).replace(/^Error invoking remote method '.*?': Error: /, '')
  return /未知操作|不支持.*fuseSettings|unknown method|not implemented|no handler/i.test(text)
    ? '当前后台不支持 Fuse。请更新并重启后台服务（daemon）后重试。' : text
}

function Modal({ className, title, children, close }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return createPortal(<dialog ref={ref} className={`fuse-settings ${className}`} aria-label={title}
    onKeyDown={e => e.stopPropagation()} onCancel={e => {
      if (e.target !== ref.current) return
      e.preventDefault(); e.stopPropagation(); close()
    }}
    onPointerDown={e => { if (e.target === ref.current) close() }}>
    {children}
  </dialog>, document.body)
}

function ManualModel({ target, current, choose, close }) {
  const title = `${roles[target]} · 手动输入模型`
  const [error, setError] = useState('')
  function submit(e) {
    e.preventDefault()
    const fields = new FormData(e.currentTarget)
    try {
      choose({ provider: fields.get('provider').trim(), id: fields.get('id').trim() })
      close()
    } catch (e) { setError(e.message) }
  }
  return <Modal className="fs-manual" title={title} close={close}>
    <form onSubmit={submit}>
      <header><strong>{title}</strong><button type="button" className="icon" aria-label="关闭手动输入" onClick={close}><X/></button></header>
      <label>提供商<input name="provider" required maxLength={512} pattern="\S+" title="提供商不能包含空白字符" defaultValue={current?.provider}/></label>
      <label>完整模型 ID<input name="id" required maxLength={512} pattern="\S+" title="模型 ID 不能包含空白字符" defaultValue={current?.id}/></label>
      {error && <p role="alert">{error}</p>}
      <footer><button type="button" className="minor" onClick={close}>取消</button><button className="primary"><Check/>确认</button></footer>
    </form>
  </Modal>
}

function Models({ session, config, change, scope, supportsDelivery }) {
  const [picker, pick] = useState(null)
  const canPick = session?.id && !session.held && (!session.source || session.source === 'omp')
  const live = canPick && !(session.file && !session.live) ? session.id : null
  const cwd = session?.cwd
  const catalog = useSyncExternalStore(subscribeCatalog, getCachedCatalog, getCachedCatalog)
  const [catalogError, setCatalogError] = useState(false)
  useEffect(() => {
    if (getCachedCatalog() || (!live && !cwd)) return
    let active = true
    const load = live ? loadCatalog(window.forge.call, live, {action:'snapshot'}, () => {}, () => active)
      : window.forge.call('restoreCatalog', {cwd, refresh:false}).then(rows => {
        if (active && !getCachedCatalog()) setCachedCatalog(combine(rows))
      })
    load.catch(() => { if (active) setCatalogError(true) })
    return () => { active = false }
  }, [live, cwd])
  const { pool, tiers } = config
  const linked = config.captain.tier || config.worker.tier
  const edit = (key, patch) => change({ [key]: { ...config[key], ...patch } })
  function choose({ provider, id }) {
    const model = { provider, id }
    if (tierNames[picker.target]) return change({ tiers: { ...tiers, [picker.target]: model } })
    if (picker.target !== 'pool') return edit(picker.target, { model, tier:undefined })
    if (pool.some(m => route(m) === route(model))) throw Error('这个模型已在授权池中')
    change({ pool: [...pool, model] })
  }
  const manual = target => <button type="button" className="icon" title={`手动输入${roles[target]}模型`} aria-label={`手动输入${roles[target]}模型`}
    onClick={() => pick({ target, manual: true })}><Pencil/></button>
  const current = picker && picker.target !== 'pool' ? tiers?.[picker.target] || config[picker.target]?.model : null
  return <>
    {scope === 'global' && <section>
      <h3><Globe2/>全局模型</h3>
      {tiers ? <>
        <p>只需在这里选一次。引用档位的项目和会话会跟随更新，一级聊天模型保持不变。</p>
        {Object.entries(tierNames).map(([key,name]) => <div className="fs-tier" key={key}>
          <strong>{name}</strong>
          <div className="fs-model">
            <button type="button" aria-label={`选择${name}模型`} title={tiers[key] ? route(tiers[key]) : '选择模型'} aria-haspopup="dialog" onClick={()=>pick({target:key,manual:!canPick})}>
              <span>{tiers[key] ? route(tiers[key]) : '选择模型'}</span>{canPick ? <ChevronDown/> : <Pencil/>}
            </button>
            {canPick && manual(key)}
            {tiers[key] && <button type="button" className="icon" aria-label={`清除${name}模型`} onClick={()=>change({tiers:{...tiers,[key]:null}})}><X/></button>}
          </div>
        </div>)}
      </> : <p>请在运行状态中完整重启以加载全局模型设置。</p>}
    </section>}
    <section className="fs-models">
      <h3><Bot/>分层模型与思考强度</h3>
      <p>一级沿用输入栏设置。选择「上级指定」后，上级只能选择固定思考强度。漏填时优先用中等，模型不支持时改用可用档位，无需额外调用模型判断。切换模型或高低智档位会保留原强度，请核对新模型的可用选项。</p>
      {!catalog && catalogError && <p role="alert">读取模型目录失败，暂时无法核对思考强度。请在选择模型时刷新目录。</p>}
      {['captain', 'worker'].map(key => {
        const { model, level, tier } = config[key], name = roles[key]
        const title = model ? route(model) : '使用 OMP 默认模型'
        const target = tier ? tiers?.[tier] : model
        const path = target && route(target)
        const selected = path && catalog?.find(row => row.key === path)
        const options = effortSelectors(selected).filter(value => Object.hasOwn(choices.thinkingLevel, value))
        const unavailable = level !== 'delegate' && !options.includes(level)
        const label = choices.thinkingLevel[level] || level
        const hint = selected && !unavailable && effortHint(selected, level)
        return <div className="fs-role" key={key}>
          <strong>{name}</strong>
          <div className="fs-model">
            {tiers && <select className="fs-source" aria-label={`${name}模型来源`} value={tier || ''} onChange={e=>edit(key,{tier:e.target.value || undefined})}>
              <option value="">单独选择</option>
              {Object.entries(tierNames).map(([id,label])=><option key={id} value={id} disabled={!tiers[id]}>{label}</option>)}
            </select>}
            {tier ? <span className="fs-linked" title={tiers?.[tier] && route(tiers[tier])}>{tiers?.[tier] ? route(tiers[tier]) : '请先配置全局模型'}</span> : <>
            <button type="button" title={title} aria-label={`${name}模型 · ${title}`} aria-haspopup="dialog" onClick={() => pick({ target: key, manual: !canPick })}>
              <span>{title}</span>{canPick ? <ChevronDown/> : <Pencil/>}
            </button>
            {canPick && manual(key)}
            {model && <button type="button" className="icon" title="使用 OMP 默认模型" aria-label={`清除${name}模型`} onClick={() => edit(key, { model: null })}><X/></button>}
            </>}
          </div>
          <select aria-label={`${name}思考强度`} value={level} onChange={e => edit(key, { level: e.target.value })}>
            {unavailable && <option disabled value={level}>{label} · {selected ? '不可用' : '未核实'}</option>}
            {options.map(value => <option key={value} value={value}>{choices.thinkingLevel[value]} · {value}</option>)}
            <option value="delegate">上级指定</option>
          </select>
          {hint && <p style={{gridColumn:'1 / -1'}} role="status">{hint}</p>}
          {unavailable && <p style={{gridColumn:'1 / -1'}} role={selected ? 'alert' : 'status'}>
            {selected ? `该模型不支持「${label}」，已保留原选择。请切换模型或重新选择思考强度。`
              : !target ? '请先指定模型以查看可用的思考强度。'
              : catalog ? '目录中未找到该模型，请刷新目录或切换模型。' : '尚未取得该模型的思考档位。'}
          </p>}
        </div>
      })}
      {!canPick && <p>连接 OMP 会话后可浏览模型目录。当前可手动输入提供商和模型 ID。</p>}
      {supportsDelivery ? <div className="fs-delivery">
        <p><strong>按单选档</strong>二级或三级在「模型来源」中引用全局档位并保存后，一级可按单为每位二级、三级直接选择已配置的高智或低智模型。</p>
        <p><strong>高智</strong>二级每单可按授权写入最多 16 个指定文件，也可在用户设置的上限内按授权增派三级。</p>
        <p><strong>低智</strong>二级按固定名单调度，不可增派，每单最多写入 1 个授权文件。低智三级一律「严格执行」。</p>
        <p><strong>交付方式</strong>调度与写入分别授权。一级可选仅交报告、二级亲自写指定文件或三级执行。二级无自由 Shell 权限，亲自写入时自动检查 JS、MJS、CJS 语法，三级仅可只读核查。</p>
      </div> : tiers && scope !== 'global' && <p>高智和低智的模型在「全局」中统一设置。选择「单独选择」可保留本层独立模型。</p>}
      {!config.worker.tier && !config.worker.model && config.worker.level !== 'auto' && <p>若派单时没有基础模型，请先指定 Worker 模型以应用精确思考强度。</p>}
    </section>
    <section>
      <div className="fs-line"><h3><ShieldCheck/>授权模型池 <small>{pool.length} / 256</small></h3>
        {pool.length < 256 && <div className="fs-actions">
          {canPick && manual('pool')}
          <button type="button" className="minor" aria-haspopup="dialog" onClick={() => pick({ target: 'pool', manual: !canPick })}><Plus/>添加模型</button>
        </div>}
      </div>
      <p>{linked ? '使用全局档位后，两档已配置模型均可由上级按任务选用，无需重复添加。下方可额外授权其他模型。' : pool.length ? '上级可以按任务从池中另选模型，未指定时使用对应层的默认模型。' : '当前锁定各层默认模型。添加后，上级可按任务从池中选用授权模型。'}</p>
      {!!pool.length && <div className="fs-pool">{pool.map(m => <button key={route(m)} type="button" title={`移除 ${route(m)}`} aria-label={`移除 ${route(m)}`}
        onClick={() => change({ pool: pool.filter(item => item !== m) })}><span>{route(m)}</span><X/></button>)}</div>}
    </section>
    {picker && (picker.manual ? <ManualModel target={picker.target} current={current} choose={choose} close={() => pick(null)}/>
      : <ModelPicker id={session.id} restoreCwd={session.file && !session.live ? session.cwd : undefined} current={current} onSelect={choose} onClose={() => pick(null)}/>)}
  </>
}

export default function FuseSettings({ session: context, toast, onClose }) {
  const session = context?.source === 'hermes' ? null : context
  const { id, sid, cwd, projectId, fuseScope } = session || {}
  const hasSession = !!(cwd && (sid || id) && (!session.source || session.source === 'omp'))
  const [scope, setScope] = useState(fuseScope === 'global' || (!cwd && !projectId) ? 'global' : fuseScope === 'project' || !hasSession ? 'project' : 'session')
  const [saved, setSaved] = useState(null), [draft, setDraft] = useState(null)
  const [saving, setSaving] = useState(false), [retry, reload] = useState(0)
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [confirm, setConfirm] = useState('')
  const location = scope === 'global' ? '所有项目和会话' : scope === 'project' ? session.projectPath?.join(' / ') || cwd : `${session.title || sid || id} · ${cwd}`
  const [restored, setRestored] = useState([])
  const partial = !!saved?.overrides && scope !== 'global'
  const overrides = partial ? [...new Set([...saved.overrides,...changedFuseFields(saved.config,draft)])]
    .filter(key => !restored.includes(key)) : []
  const dirty = !!draft && (restored.length > 0 || (saved.config !== draft && JSON.stringify(saved.config) !== JSON.stringify(draft)))
  const limitInvalid = draft && Object.keys(limits).find(k => k === 'budget' ? !Number.isFinite(draft[k]) || draft[k] < 0
    : !Number.isInteger(draft[k]) || draft[k] < 1 || draft[k] > 64)
  const rolesInvalid = draft && roleError(draft.roles)
  const invalid = limitInvalid || rolesInvalid
  const invalidText = limitInvalid === 'budget' ? '费用必须为非负数'
    : limitInvalid ? '并发数必须是 1–64 的整数' : rolesInvalid
  const inherit = scope === 'global' ? '恢复默认' : '恢复继承'
  const status = partial ? overrides.length ? `${names[scope]}单独设置 ${overrides.length} 项` : '继承上级设置'
    : saved?.overridden ? `${names[scope]}独立设置` : scope === 'global' ? '使用内置默认值' : '继承上级设置'
  async function request(save) {
    const result = await window.forge.call('fuseSettings', { id, sid, cwd, projectId, scope, ...(save !== undefined && { save }), ...(partial && save && { overrides }) })
    if (!result?.config) throw Error('当前后台不支持 Fuse，请更新并重启后台服务（daemon）。')
    return result
  }
  function apply(data) {
    const config = normalizeConfig({...data.config,tiers:data.tiers})
    setRestored([])
    setSaved({ ...data, config })
    setDraft(config)
  }
  useEffect(() => {
    let stale = false
    setSaved(null); setDraft(null); setError(''); setNotice(''); setConfirm('')
    request().then(data => { if (!stale) apply(data) }, e => { if (!stale) setError(readError(e)) })
    return () => { stale = true }
  }, [scope, id, sid, cwd, projectId, retry])
  function change(patch) {
    const next = { ...draft, ...patch }
    if (restored.length) {
      const changed = changedFuseFields(draft,next)
      setRestored(restored.filter(key => !changed.includes(key)))
    }
    setDraft(next); setNotice(''); setError('')
  }
  function inheritField(key) {
    const next = mergeFuse(draft,fuseLayer(saved.parent,[key]))
    if (saved.overrides.includes(key)) setRestored([...restored,key])
    setDraft(next); setNotice(''); setError('')
  }
  async function save(value) {
    setSaving(true); setError(''); setNotice(''); setConfirm('')
    try {
      apply(await request(value))
      const message = `${names[scope]} Fuse 设置已${value ? '保存' : inherit}`
      setNotice(message); toast(message)
      window.dispatchEvent(new CustomEvent('forge:fuse-saved'))
    } catch (e) { setError(readError(e)) }
    finally { setSaving(false) }
  }
  function leave(next) {
    if (saving) return
    if (confirm) return setConfirm('')
    if (dirty) return setConfirm(next)
    if (next === 'close') onClose()
    else setScope(next)
  }
  function proceed() {
    if (confirm === 'clear') save(null)
    else if (confirm === 'close') onClose()
    else setScope(confirm)
  }
  const close = () => leave('close')
  return <Modal className="fs-editor" title="配置 Fuse" close={close}>
    <div className="fs-layout">
      <header>
        <Network className="fs-mark"/><strong>配置 Fuse</strong>
        <nav aria-label="Fuse 设置范围">{Object.entries(scopes).map(([key, Icon]) => <button type="button" key={key} aria-pressed={key === scope}
          disabled={saving || !!confirm || (key === 'project' && !cwd && !projectId) || (key === 'session' && !hasSession)}
          onClick={() => { if (key !== scope) leave(key) }}><Icon/>{names[key]}</button>)}</nav>
        <button type="button" className="icon" aria-label="关闭 Fuse 设置" disabled={saving} onClick={close}><X/></button>
      </header>
      <div className="fs-location"><span title={location}>{location}</span>{saved && <small>{status}</small>}</div>
      {!draft ? <div className="fs-loading">{error ? <><p role="alert">{error}</p><button className="minor" type="button" onClick={() => reload(n => n + 1)}>重试</button></> : '正在读取 Fuse 设置…'}</div>
        : <div className="fs-scroll" key={scope}><fieldset disabled={saving || !!confirm}>
          <section>
            <div className="fs-line"><h3><Network/>调度策略</h3>
              <button type="button" className="fs-switch" role="switch" aria-label="启用 Fuse" aria-checked={draft.enabled} onClick={() => change({ enabled: !draft.enabled })}>
                {draft.enabled ? '已开启' : '已关闭'}<span/>
              </button>
            </div>
            <div className="fs-strategies">{strategies.map(([value, text, hint, Icon]) => <button type="button" key={value} aria-pressed={draft.strategy === value} onClick={() => change({ strategy: value })}>
              <strong><Icon/>{text}</strong><small>{hint}</small>
            </button>)}</div>
            {draft.strategy === 'auto' && <p>简单任务由一级处理，一次性工作直接派给 Worker。只有需要持续规划、协调和验收的大型任务才交给固定二级，后续按职责复用原会话。</p>}
            <p>二级完成或停止本单后保留待用。明确要求杀掉二级会停止并归档，从左栏移除。可在「已归档」中右键取消归档。</p>
          </section>
          {partial && overrides.length > 0 && <details className="fs-overrides">
            <summary>本层单独设置 · {overrides.length} 项</summary>
            <p>其他选项继续继承{scope === 'session' ? '项目和全局' : '上级'}配置。恢复后点击保存生效。</p>
            {overrides.map(key => <div className="fs-line" key={key}><span>{overrideNames[key]}</span>
              <button type="button" className="minor" aria-label={`${overrideNames[key]} · 恢复继承`} onClick={() => inheritField(key)}><RotateCcw/>恢复继承</button></div>)}
          </details>}
          <Models {...{ session, change, scope }} config={draft} supportsDelivery={saved.supportsDelivery}/>
          {saved.supportsRoles ? <section className="fs-autonomy-section">
            <h3><UserRound/>角色与自主程度</h3>
            <p>一级按每次任务编写角色指令，可选用下方预设。这里设置授权上限，上级派单时可以收窄。</p>
            <div className="fs-autonomy">
              {[['captain', '二级指挥官'], ['worker', '三级 Worker']].map(([key, name]) => {
                const options = key === 'captain' ? captainAutonomy : workerAutonomy
                const current = draft[key].autonomy
                return <label key={key}>{name}自主程度
                  <select aria-label={`${name}自主程度`} value={current}
                    onChange={e => change({ [key]: { ...draft[key], autonomy: e.target.value } })}>
                    {options.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                  <small>{autonomyOptions[key][current].hint}</small>
                </label>
              })}
            </div>
            <p>一级逐单授权增派人数，并可指定只读核查或执行任务。{!saved.supportsDelivery && '二级负责核查与调度。'}三级的自主程度决定实现方式，不能继续派单。角色不增加工具权限。</p>
            <div className="fs-line"><h3><Users/>角色预设 <small>{draft.roles.length} / {roleLimits.max}</small></h3>
              <button type="button" className="minor" disabled={draft.roles.length >= roleLimits.max}
                onClick={() => change({ roles: [...draft.roles, { name: '', prompt: '' }] })}><Plus/>添加角色</button>
            </div>
            {draft.roles.length ? <div className="fs-role-list">{draft.roles.map((role, index) => <div className="fs-role-item" key={index}>
              <div className="fs-role-head">
                <input aria-label={`角色 ${index + 1} 名称`} placeholder="角色名称（1–40 字符，唯一）" maxLength={roleLimits.name}
                  value={role.name} onChange={e => change({ roles: draft.roles.map((item, i) => i === index ? { ...item, name: e.target.value } : item) })}/>
                <button type="button" className="icon" title="删除角色" aria-label={`删除角色 ${index + 1}`}
                  onClick={() => change({ roles: draft.roles.filter((_, i) => i !== index) })}><X/></button>
              </div>
              <textarea aria-label={`角色 ${index + 1} 指令`} placeholder="角色指令（1–4000 字符）" rows={3} maxLength={roleLimits.prompt}
                value={role.prompt} onChange={e => change({ roles: draft.roles.map((item, i) => i === index ? { ...item, prompt: e.target.value } : item) })}/>
              <small>{role.name.trim() || `角色 ${index + 1}`} · {role.prompt.length} / {roleLimits.prompt}</small>
            </div>)}</div>
              : <p>暂未配置角色预设。一级派发任务时仍可直接编写角色指令。</p>}
          </section> : <section><h3>角色与自主程度</h3><p>当前后台尚未加载角色功能。请等任务和终端结束后，在运行状态中选择「完整重启」。</p></section>}
          <section>
            <h3><Gauge/>并发与费用</h3>
            <div className="fs-limits">{Object.entries(limits).map(([key, label]) => <label key={key}>{label}
              <input type="number" required min={key === 'budget' ? 0 : 1} max={key === 'budget' ? undefined : 64} step={key === 'budget' ? 'any' : 1}
                value={draft[key]} onChange={e => change({ [key]: e.target.value === '' ? '' : e.target.valueAsNumber })}/>
            </label>)}</div>
            <p>并发上限为 1–64。费用填 0 表示不限。按会话已报告用量计算，达到上限后停止新派单，运行中的任务仍可能产生费用。</p>
          </section>
        </fieldset></div>}
      {draft && <footer>
        {confirm ? <><span role="alert">{confirm === 'clear' ? `清除${names[scope]}整层 Fuse 设置并${inherit}？未保存的修改也会丢失。` : '放弃当前未保存的修改？'}</span>
          <button type="button" className="minor" onClick={() => setConfirm('')}>取消</button>
          <button autoFocus type="button" className="primary" onClick={proceed}>{confirm === 'clear' ? '确认清除' : '放弃修改'}</button></>
        : <><button type="button" className="fs-reset" disabled={saving || !saved.overridden} onClick={() => setConfirm('clear')}><RotateCcw/>{inherit}</button>
          {error || invalid ? <span role="alert">{error || invalidText}</span>
            : <span role="status">{saving ? '正在保存…' : notice || (scope === 'global' ? '下级已有的覆盖不受影响' : partial ? '只保存单独设置的选项，其余跟随上级' : '当前后台只支持整层保存，完整重启后可逐项继承')}</span>}
          <button type="button" className="minor" disabled={saving} onClick={close}>关闭</button>
          <button type="button" className="primary" disabled={saving || !!invalid || (!dirty && saved.overridden)} onClick={() => save(draft)}><Save/>保存{names[scope]}设置</button></>}
      </footer>}
    </div>
  </Modal>
}
