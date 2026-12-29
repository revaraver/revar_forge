import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight, ChevronDown, ChevronRight, ClipboardList, Copy, Crown, Ellipsis, History,
  KeyRound, Network, Pencil, Plus, Search, Settings, ShieldCheck, Trash2, Unlink, UserMinus, UserPlus, X,
} from 'lucide-react'
import { visibleActivity } from './activityState.js'
import { useResource } from './PanelTools.jsx'
import './sidebar.css'
import './topicPanel.css'

const basicKinds = { result:'成果', decision:'决定', rule:'约定' }
const opinions = { suggestion:'建议', risk:'风险', objection:'异议' }
const kinds = { ...basicKinds, ...opinions }
const responses = { accepted:'已采纳', disputed:'已反驳', escalated:'请用户裁决' }
const profiles = { commander:'指挥官', advisor:'参谋', executor:'执行成员', observer:'观察员' }
const permissions = {
  history:'查看全组公开历史', evidence:'查看全组工具执行摘要', command:'指挥全组',
  research:'新建、管理和调度直属下级', decide:'发布决定、约定和回应',
  review:'提出建议、风险和异议', write:'执行工程写操作',
}
const colors = ['#26b59b', '#5281d9', '#8770d5', '#c866a2', '#d45d55', '#d68a2e', '#7d9e38', '#56869c']
const titles = { create:'新建话题组', edit:'话题组设置', disband:'解散话题组', add:'添加成员', member:'编辑成员',
  detach:'解除上级关系', remove:'移出话题组', work:'工作简报', note:'共享记录', deleteNote:'删除记录',
  permissions:'成员权限', grant:'定向授权', revoke:'撤销授权', respond:'回应意见' }
const dateTime = new Intl.DateTimeFormat('zh-CN', { year:'numeric', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' })
const titleOf = session => session?.title?.trim() || session?.preview?.trim() || (session ? '新对话' : '未找到对话')
const memberLabel = (member, sessions) => `${member.role} · ${titleOf(sessions.get(member.sid))}`

function Modal({ close, position, children, ...props }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const el = ref.current
    el.showModal()
    if (position) {
      el.style.left = `${Math.max(6, Math.min(position.x, innerWidth - el.offsetWidth - 6))}px`
      el.style.top = `${Math.max(6, Math.min(position.y, innerHeight - el.offsetHeight - 6))}px`
    }
    return () => el.close()
  }, [position])
  function dismiss(e) {
    if (e.target !== ref.current) return
    const box = ref.current.getBoundingClientRect()
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) close()
  }
  return <dialog ref={ref} {...props} onCancel={e => { e.preventDefault(); close() }} onClick={dismiss}>{children}</dialog>
}

function TopicMenu({ panel, close, act }) {
  const { member, position } = panel
  function navigate(e) {
    if (!['ArrowUp','ArrowDown'].includes(e.key)) return
    e.preventDefault()
    const buttons = [...e.currentTarget.querySelectorAll('button')]
    buttons[(buttons.indexOf(e.target) + (e.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length].focus()
  }
  function item(op, Icon, text = titles[op]) {
    return <button data-action={op} className={op === 'remove' || op === 'disband' ? 'on-danger' : ''}
      onClick={() => act(op)}><Icon/>{text}</button>
  }
  return <Modal className="on-menu topic-menu" aria-label={member ? '成员设置' : '话题组设置'} {...{position, close}} onKeyDown={navigate}>
    {member ? <>{item('member', Pencil)}{panel.group.profiles && <>
      {item('permissions', ShieldCheck)}{panel.group.members.length > 1 && item('grant', KeyRound, '授权此成员')}</>}
      {item('work', ClipboardList)}{item('copy', Copy, '复制会话 ID')}
      {item('add', UserPlus, '添加下级')}{member.parentSid && item('detach', Unlink)}{item('remove', UserMinus)}</> :
      <>{item('edit', Settings)}{item('add', UserPlus)}{item('disband', Trash2)}</>}
  </Modal>
}

function childrenOf(group) {
  const byParent = new Map()
  for (const member of group.members) {
    const parent = member.parentSid
    if (!byParent.has(parent)) byParent.set(parent, [])
    const row = byParent.get(parent)
    if (member.sid === group.ownerSid) row.unshift(member)
    else row.push(member)
  }
  return byParent
}

function ParentPicker({ group, sessions, member, initial }) {
  const [parent, setParent] = useState(initial)
  // A member cannot report to anyone in its own branch.
  const tree = childrenOf(group)
  const excluded = new Set()
  if (member) {
    excluded.add(member.sid)
    for (const sid of excluded) for (const child of tree.get(sid) || []) excluded.add(child.sid)
  }
  return <>
    <label>上级<select name="parentSid" value={parent} onChange={e => setParent(e.target.value)}>
      {member && !member.parentSid && <option value="detached">无上级</option>}
      {group.members.filter(m => !excluded.has(m.sid)).map(m => <option key={m.sid} value={m.sid}>{memberLabel(m, sessions)}</option>)}
      <option value="">{member ? '设为负责人' : '无上级（顶层成员）'}</option>
    </select></label>
    {member && !parent && <p>保存后，这名成员将接任负责人，原负责人转为其直属下级。</p>}
  </>
}

const ConversationPicker = React.memo(function ConversationPicker({ groups, sessions, sid, label }) {
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState(sid)
  const links = useResource('fuseLinks', () => window.forge.call('fuseLinks'), e => e.type === 'fuse')
  const available = useMemo(() => {
    if (!links.data) return []
    const used = new Set(links.data.map(link => link.sid))
    for (const g of groups) for (const m of g.members) used.add(m.sid)
    const rows = []
    for (const [id, session] of sessions) {
      if (used.has(id) || used.has(session.id) || session.held) continue
      const name = titleOf(session)
      const item = { id, name, search:`${name} ${id} ${session.cwd || ''}`.toLowerCase() }
      if (id === sid) rows.unshift(item)
      else rows.push(item)
    }
    return rows
  }, [groups, sessions, sid, links.data])
  const needle = query.trim().toLowerCase()
  const matches = needle ? available.filter(item => item.search.includes(needle)) : available
  const selection = matches.find(item => item.id === picked) || (needle ? matches[0] : null)
  return <div className="topic-pick">
    <label>{label}<input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索未入组的对话、目录或 ID"/></label>
    <select aria-label={label} required name="sid" value={selection?.id || ''} onChange={e => setPicked(e.target.value)}>
      {!selection && <option value="">{links.loading ? '读取对话中…' : matches.length ? '请选择对话' : needle ? '没有匹配的对话' : '没有可加入的对话'}</option>}
      {matches.map(item => <option key={item.id} value={item.id}>{item.id === sid ? '当前 · ' : ''}{item.name} · {item.id.slice(0, 8)}</option>)}
    </select>
    {links.error && <p role="alert">{links.error} <button type="button" onClick={links.refresh}>重试</button></p>}
    {selection && <code>{selection.id}</code>}
  </div>
})

function GroupFields({ group, groups }) {
  const [color, setColor] = useState(() => {
    if (group) return group.color
    const used = new Set(groups.map(g => g.color.toLowerCase()))
    return colors.find(value => !used.has(value)) || colors[groups.length % colors.length]
  })
  return <>
    <label>组名<input type="text" name="name" defaultValue={group?.name} required maxLength={80} placeholder="话题组名称"/></label>
    <div className="topic-colors" role="group" aria-label="话题组颜色">
      {colors.map(value => <button type="button" key={value} title={value} aria-label={value} aria-pressed={value === color.toLowerCase()}
        onClick={() => setColor(value)}><i style={{background:value}}/></button>)}
      <input type="color" title="自定义颜色" aria-label="自定义颜色" name="color" value={color} onChange={e => setColor(e.target.value)}/>
    </div>
    <label className="topic-tint"><input type="checkbox" name="tint" defaultChecked={group?.tint ?? true}/>在左侧对话列表显示组底色</label>
  </>
}

function PermissionFields({ group, member, overrides, setOverrides }) {
  const [profile, setProfile] = useState(member.profile)
  const defaults = group.profiles[profile]
  function change(key, value) {
    const next = {...overrides}
    if (value === '') delete next[key]
    else next[key] = value === 'allow'
    setOverrides(next)
  }
  return <>
    <label>权限模板<select name="profile" value={profile} onChange={e => { setProfile(e.target.value); setOverrides({}) }}>
      {Object.entries(profiles).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
    </select></label>
    <div className="topic-line topic-override-head"><span>逐项设置</span>
      <button type="button" data-action="reset" disabled={!Object.keys(overrides).length} onClick={() => setOverrides({})}>恢复模板默认</button>
    </div>
    <div className="topic-permissions">
      {Object.entries(permissions).map(([key, label]) => <label key={key}>
        <span>{label}</span>
        <select data-permission={key} value={overrides[key] == null ? '' : overrides[key] ? 'allow' : 'deny'} onChange={e => change(key, e.target.value)}>
          <option value="">默认 · {defaults[key] ? '允许' : '禁止'}</option>
          <option value="allow">允许</option><option value="deny">禁止</option>
        </select>
      </label>)}
    </div>
    <p>切换模板会清除逐项设置，保存后生效。职位名称不影响权限。只有负责人能通过 AI 管理全组、配置其他成员。工程写操作仍受原有审批约束。</p>
  </>
}

function GrantFields({ group, sessions, member }) {
  const [sid, setSid] = useState(member?.sid || '')
  const [target, setTarget] = useState('')
  function option(m) {
    return <option key={m.sid} value={m.sid}>{memberLabel(m, sessions)} · {m.sid.slice(0, 8)}</option>
  }
  const replacing = group.grants.some(g => g.sid === sid && g.targetSid === target && g.expiresAt > Date.now())
  return <>
    <label>获授权成员<select required name="sid" value={sid} onChange={e => { setSid(e.target.value); setTarget('') }}>
      <option value="">选择指挥者</option>{group.members.map(option)}
    </select></label>
    <label>被指挥成员<select required disabled={!sid} name="targetSid" value={target} onChange={e => setTarget(e.target.value)}>
      <option value="">选择指挥对象</option>{group.members.filter(m => m.sid !== sid).map(option)}
    </select></label>
    <label>有效时长（1–1440 分钟）<input type="number" required name="minutes" min="1" max="1440" step="1" defaultValue="30"/></label>
    <label className="topic-tint"><input type="checkbox" name="once" defaultChecked/>仅限一次指挥，取消勾选可在有效期内多次指挥</label>
    <p>{replacing && '保存后将替换这两名成员之间的同向授权。'}授权不影响负责人的指挥权，也不会自动发送消息。</p>
  </>
}

const grantDeadline = new Intl.DateTimeFormat('zh-CN', {dateStyle:'short', timeStyle:'medium'})

function GrantInfo({ grant, members, sessions }) {
  function who(sid) {
    return <strong title={sid}>{memberLabel(members.get(sid), sessions)} · {sid.slice(0, 8)}</strong>
  }
  return <div className="topic-grant-info">
    <div>{who(grant.sid)} 指挥 {who(grant.targetSid)}</div>
    <small>{grant.once ? '单次' : '有效期内多次'} · 截至 {grantDeadline.format(grant.expiresAt)}</small>
  </div>
}

function TopicEditor({ panel, groups, sessions, sid, run, close, saved }) {
  const { op, group, member, note, grant } = panel
  const [overrides, setOverrides] = useState(member?.overrides)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const owner = member && member.sid === group.ownerSid
  const danger = ['remove', 'deleteNote', 'disband', 'revoke'].includes(op)
  const current = group?.members.find(m => m.sid === sid)
  const author = note && group.members.find(m => m.sid === note.sid)
  const title = titles[op]
  const confirm = op === 'create' ? '创建' : op === 'add' ? '添加' : op === 'detach' ? '解除上级关系' : danger ? title : '保存'
  async function submit(e) {
    e.preventDefault()
    if (busy) return
    const fields = new FormData(e.currentTarget)
    const data = Object.fromEntries(fields)
    const params = { op, ...data }
    if (group) params.groupId = group.id
    if (member && op !== 'add' && op !== 'grant') params.sid = member.sid
    if (note) params.id = note.id
    if (grant) params.id = grant.id
    if (op === 'permissions') params.overrides = overrides
    if (op === 'grant') {
      params.minutes = Number(data.minutes)
      params.once = fields.has('once')
    }
    if (op === 'respond' && !data.text.trim()) return setError('请填写回应说明')
    if (op === 'create' || op === 'edit') params.tint = fields.has('tint')
    if (op === 'add' && !data.parentSid) params.parentSid = null
    if (op === 'member' && !owner) {
      if (data.parentSid === 'detached' || data.parentSid === member.parentSid) delete params.parentSid
      else if (!data.parentSid) params.parentSid = null
    }
    setBusy(true)
    setError('')
    try { saved(await run(params)) }
    catch (err) { setError(err.message); setBusy(false) }
  }
  return <Modal className="on-dialog topic-editor" data-op={op} aria-label={title} close={() => !busy && close()}>
    <form onSubmit={submit}>
      <header>{title}<button className="on-icon" type="button" disabled={busy} aria-label="关闭" onClick={close}><X/></button></header>
      {group && <div className="on-origin"><strong>{group.name}{member && op !== 'grant' && ` · ${memberLabel(member, sessions)}`}</strong>
        {member && op !== 'grant' && <code>{member.sid}</code>}</div>}
      {(op === 'create' || op === 'edit') && <GroupFields {...{group, groups}}/>}
      {(op === 'create' || op === 'add') && <ConversationPicker {...{groups, sessions, sid}} label={op === 'create' ? '负责人对话' : '加入对话'}/>}
      {['create','add','member'].includes(op) && <label>职位与职责<input type="text" name="role" required maxLength={80}
        placeholder="填写该对话负责的工作" defaultValue={op === 'create' ? '负责人' : op === 'member' ? member.role : ''}/></label>}
      {op === 'add' && <ParentPicker {...{group, sessions}} initial={member?.sid || current?.sid || group.ownerSid}/>}
      {op === 'member' && (owner ? <p>如需更换负责人，请在其他成员的上级选项中选择「设为负责人」。</p> :
        <ParentPicker {...{group, sessions, member}} initial={member.parentSid || 'detached'}/>)}
      {op === 'permissions' && <PermissionFields {...{group, member, overrides, setOverrides}}/>}
      {op === 'grant' && <GrantFields {...{group, sessions, member}}/>}
      {op === 'revoke' && <><GrantInfo {...{grant, sessions}} members={panel.members}/><p>立即撤销这条定向授权？</p></>}
      {op === 'work' && <label>工作简报<textarea name="text" rows={5} maxLength={300} defaultValue={member.work} placeholder="当前工作、进展和待办。留空可清除。"/></label>}
      {op === 'note' && <>
        <label>类别<select name="kind" defaultValue={note?.kind || 'result'}>{Object.entries(group.profiles ? kinds : basicKinds).map(([key, value]) => <option key={key} value={key}>{value}</option>)}</select></label>
        <label>成员<select name="sid" defaultValue={author?.sid || current?.sid || group.ownerSid}>
          {group.members.map(m => <option key={m.sid} value={m.sid}>{memberLabel(m, sessions)}</option>)}
        </select></label>
        <label>内容<textarea name="text" rows={6} required maxLength={500} defaultValue={note?.text} placeholder="记录成员需要共享的信息"/></label>
        {note?.response && <p>修改原记录后，已有回应会随原版本保留在历史中。</p>}
      </>}
      {op === 'respond' && <>
        <div className="on-origin"><strong>{opinions[note.kind]} · {author?.role || titleOf(sessions.get(note.sid))}</strong><p>{note.text}</p></div>
        <label>回应状态<select name="response" defaultValue={note.response?.status || ''} required>
          <option value="">请选择处理结果</option>
          {Object.entries(responses).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
        </select></label>
        <label>回应说明<textarea name="text" rows={4} required maxLength={500} defaultValue={note.response?.text} placeholder="说明处理理由或待裁决的问题"/></label>
        <p>回应会保存在原记录上，不会自动唤醒其他对话。</p>
      </>}
      {op === 'deleteNote' && <><p className="on-origin">{note.text}</p><p>从共享看板删除这条记录？仍可在历史中查看。</p></>}
      {op === 'detach' && <p>解除与上级的关系？此成员将留在本组，成为顶层成员，下级关系保留。</p>}
      {op === 'remove' && <p>移出这个成员？{group.members.length === 1 ? '最后一名成员移出后，话题组会解散。' : owner ? '其他成员将接任负责人。' : '下级将转交其上级，若无上级则成为顶层成员。'}对话不会被删除。</p>}
      {op === 'disband' && <p>解散这个话题组及其共享看板？全部 {group.members.length} 个对话都会保留。</p>}
      {error && <p role="alert">{error}</p>}
      <footer><button type="button" disabled={busy} onClick={close}>取消</button>
        <button type="submit" disabled={busy} className={danger ? 'on-danger' : 'primary'}>{busy ? '正在处理…' : confirm}</button></footer>
    </form>
  </Modal>
}

function PermissionBadge({ member, show }) {
  const allowed = Object.keys(permissions).filter(key => member.permissions[key]).map(key => permissions[key])
  const custom = Object.keys(member.overrides).length > 0
  return <button data-action="permissions" className="topic-profile" data-custom={custom}
    title={`编辑权限 · ${allowed.join('、') || (member.profile === 'observer' ? '看板只读' : '未启用可选权限')}`} onClick={() => show('permissions', member)}>
    <ShieldCheck/>{profiles[member.profile]}{custom && ' · 已调整'}
  </button>
}

function MemberTree({ group, sessions, workers, activity, sid, open, copy, show, menu }) {
  const tree = useMemo(() => childrenOf(group), [group])
  const live = useMemo(() => {
    const index = new Map()
    for (const w of workers) index.set(w.sid || w.id, w)
    return index
  }, [workers])
  const [collapsed, setCollapsed] = useState(new Set())
  const current = useRef(null)
  useEffect(() => { current.current?.scrollIntoView({block:'nearest'}) }, [sid])
  function toggle(id) {
    const next = new Set(collapsed)
    if (!next.delete(id)) next.add(id)
    setCollapsed(next)
  }
  function branch(parentSid) {
    return <ol>{tree.get(parentSid).map(member => {
      const id = member.sid
      const session = sessions.get(id)
      const worker = live.get(id)
      const state = visibleActivity(activity[worker?.id || session?.id] || activity[id], worker)
      const status = state.waiting ? '待处理' : state.busy ? '运行中' : state.error ? '失败' : state.unread ? '未读' :
        session?.held ? '只读' : !session ? '不可用' : state.completed ? '已完成' : '空闲'
      const title = titleOf(session)
      const children = tree.get(id)
      const folded = collapsed.has(id)
      return <li key={id}>
        <article className="topic-member" data-sid={id} data-parent={parentSid || ''} aria-current={id === sid ? 'true' : undefined}
          ref={id === sid ? current : null} onContextMenu={e => menu(e, group, member)}>
          <div className="topic-line">
            {children && <button className="icon topic-fold" title={folded ? '展开下级' : '收起下级'} aria-expanded={!folded} onClick={() => toggle(id)}>
              {folded ? <ChevronRight/> : <ChevronDown/>}</button>}
            {id === group.ownerSid && <span className="topic-owner" title="负责人"><Crown/>{member.role !== '负责人' && '负责人'}</span>}
            <button className="topic-role" data-action="member" title={`编辑成员 · ${member.role}`} onClick={() => show('member', member)}>{member.role}</button>
            <button className="topic-open" data-action="open" title={title} disabled={!session} onClick={() => open(session)}>
              <span>{title}</span>{session && <ArrowUpRight/>}{id === sid && <small>当前对话</small>}</button>
            <span className="topic-status" data-state={status} title={state.error || state.request || state.action || status}>{status}</span>
            <button className="icon" title="成员设置" aria-label="成员设置" onClick={e => menu(e, group, member)}><Ellipsis/></button>
          </div>
          <div className="topic-line topic-identity">
            {group.profiles && <PermissionBadge {...{member, show}}/>}
            <div className="topic-line"><code className="topic-sid">{id}</code>
              <button className="icon" title="复制会话 ID" aria-label="复制会话 ID" data-action="copy" onClick={() => copy(id)}><Copy/></button>
            </div>
          </div>
          <button className="topic-work" data-action="work" title="编辑工作简报" onClick={() => show('work', member)}>
            <Pencil/><span>{member.work || '填写工作简报'}</span></button>
        </article>
        {children && !folded && branch(id)}
      </li>
    })}</ol>
  }
  return <div className="topic-scroll topic-tree">{branch(null)}</div>
}

function useActiveGrants(grants) {
  // Expiration need not generate a topicsChanged event. Wake only at the next deadline.
  const [now, setNow] = useState(Date.now)
  const active = useMemo(() => {
    const time = Date.now()
    return grants?.filter(g => g.expiresAt > time) || []
  }, [grants, now])
  useEffect(() => {
    if (!active.length) return
    const next = active.reduce((time, grant) => Math.min(time, grant.expiresAt), Infinity)
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()))
    return () => clearTimeout(timer)
  }, [active])
  return active
}

function Grants({ group, sessions, grants, show, revoke }) {
  const members = useMemo(() => new Map(group.members.map(m => [m.sid, m])), [group.members])
  const canGrant = members.size > 1
  return <>
    <div className="topic-line topic-board-head"><strong>有效授权 · {grants.length}</strong>
      <button disabled={!canGrant} data-action="grant" onClick={() => show('grant')}><Plus/>新建授权</button>
    </div>
    <div className="topic-scroll topic-board">
      <p>{canGrant ? '允许一名成员在限定时间内指挥指定成员。授权到期、用完或撤销后自动从这里移除。' : '添加其他成员后即可定向授权。'}</p>
      {canGrant && !grants.length && <p>暂无有效授权</p>}
      {grants.map(grant => <article className="topic-line topic-grant" key={grant.id} data-id={grant.id}>
        <GrantInfo {...{grant, members, sessions}}/>
        <button data-action="revoke" onClick={() => revoke(grant, members)}>撤销</button>
      </article>)}
    </div>
  </>
}

function Board({ group, sessions, run, show }) {
  const [history, setHistory] = useState(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function readHistory() {
    setPending(true)
    setError('')
    try {
      const page = await run({op:'history', groupId:group.id, before:history?.before})
      setHistory(history ? {...page, items:history.items.concat(page.items)} : page)
    } catch (err) { setError(err.message) }
    finally { setPending(false) }
  }
  const roles = new Map(group.members.map(m => [m.sid, m.role]))
  const notes = history ? history.items : group.notes
  return <>
    <div className="topic-line topic-board-head">
      {history ? <><strong>历史记录</strong><button disabled={pending} onClick={() => { setHistory(null); setError('') }}>返回看板</button></> : <>
        <button data-action="history" disabled={pending} onClick={readHistory}><History/>{pending ? '读取中…' : '历史'}</button>
        <button data-action="note" onClick={() => show('note')}><Plus/>添加记录</button></>}
    </div>
    <div className="topic-scroll topic-board" key={history ? 'history' : 'notes'}>
      {!history && <p>成员接到新任务时读取更新，不会主动唤醒对话。</p>}
      {!notes.length && <p>{history ? '暂无历史记录' : '暂无共享记录'}</p>}
      {notes.map(note => <article key={note.version} className="topic-note" data-id={note.id} data-kind={note.kind}>
        <div className="topic-line"><strong>{kinds[note.kind] || '工作简报'}</strong>
          <small title={note.sid}>{roles.get(note.sid) || titleOf(sessions.get(note.sid))}{note.manual && ' · 手动'}{note.deleted && ' · 已删除'}</small>
          <time>{dateTime.format(note.at)}</time>
          {!history && <><button className="icon" title="编辑记录" data-action="note" onClick={() => show('note', null, note)}><Pencil/></button>
            <button className="icon" title="删除记录" data-action="deleteNote" onClick={() => show('deleteNote', null, note)}><Trash2/></button></>}
        </div>
        <div className="topic-content">{note.text}</div>
        {note.response && <div className="topic-response" data-status={note.response.status}>
          <div className="topic-line"><strong>{responses[note.response.status]}</strong>
            <small title={note.response.sid}>{note.response.sid ? roles.get(note.response.sid) || titleOf(sessions.get(note.response.sid)) : '手动回应'}</small>
            <time>{dateTime.format(note.response.at)}</time>
          </div>
          <div className="topic-content">{note.response.text}</div>
        </div>}
        {!history && group.profiles && opinions[note.kind] && <div className="topic-line topic-respond">
          {!note.response && <small>待回应</small>}
          <button data-action="respond" onClick={() => show('respond', null, note)}>{note.response ? '修改回应' : '回应'}</button>
        </div>}
      </article>)}
      {error && <p role="alert">{error}</p>}
      {history?.before != null && <button className="minor" disabled={pending} onClick={readHistory}>{pending ? '读取中…' : '更早记录'}</button>}
    </div>
  </>
}

export default function TopicPanel({ topics, sid, close, toast }) {
  const { groups, workers, activity, run, select } = topics
  const sessions = useMemo(() => {
    const index = new Map()
    for (const s of topics.sessions) {
      const id = s.sid || s.id
      if ((s.source || 'omp') !== 'omp' || s.id.startsWith('agent:') || id.startsWith('agent:') || (s.fresh && !s.sid)) continue
      index.set(id, s)
    }
    return index
  }, [topics.sessions])
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(null)
  const [panel, setPanel] = useState(null)
  const [view, setView] = useState('tree')
  const [notice, setNotice] = useState('')
  const own = groups.find(g => g.members.some(m => m.sid === sid))
  const group = groups.find(g => g.id === selected) || own || groups[0]
  const grants = useActiveGrants(group?.grants)
  const selectedRow = useRef(null)
  useLayoutEffect(() => { selectedRow.current?.scrollIntoView({block:'nearest', inline:'nearest'}) }, [group?.id, query])
  const needle = query.trim().toLowerCase()
  const matches = useMemo(() => !needle ? groups : groups.filter(g => g.name.toLowerCase().includes(needle) ||
    g.members.some(m => `${memberLabel(m, sessions)} ${m.sid}`.toLowerCase().includes(needle))), [groups, sessions, needle])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 2200)
    return () => clearTimeout(timer)
  }, [notice])
  function choose(g) { setSelected(g.id); setView('tree') }
  function show(op, member, note) { setPanel({op, group, member, note}) }
  function menu(e, target, member) {
    e.preventDefault()
    const box = e.currentTarget.getBoundingClientRect()
    const position = e.type === 'contextmenu' ? {x:e.clientX, y:e.clientY} : {x:box.right, y:box.bottom}
    if (group !== target) choose(target)
    setPanel({op:'menu', group:target, member, position})
  }
  async function copy(id) {
    try { await navigator.clipboard.writeText(id); setNotice('已复制会话 ID') }
    catch (err) { setNotice('复制失败，请手动复制'); toast(err.message) }
  }
  function act(op) {
    if (op === 'copy') { copy(panel.member.sid); setPanel(null) }
    else setPanel({op, group:panel.group, member:panel.member})
  }
  function saved(result) {
    if (panel.op === 'create') { choose(result.group); setQuery('') }
    else if (panel.op === 'add' || !result.group) setView('tree')
    else if (panel.op === 'grant') setView('grants')
    setPanel(null)
  }
  function open(session) { close(); select(session) }
  return <>
    <Modal className="topic-center" aria-label="话题组" close={close}>
      <header className="topic-line"><Network/><h2>话题组</h2><span role="status">{notice}</span>
        <button className="icon" title="关闭" aria-label="关闭" onClick={close}><X/></button></header>
      <div className="topic-layout">
        <aside>
          <label className="topic-line topic-search"><Search/><input type="search" aria-label="搜索话题组" placeholder="搜索话题组或成员" value={query} onChange={e => setQuery(e.target.value)}/></label>
          <button className="minor" data-action="create" onClick={() => setPanel({op:'create'})}><Plus/>新建话题组</button>
          <div className="topic-groups">
            {matches.map(g => <button className="topic-group" data-id={g.id} key={g.id} aria-pressed={group === g} title={g.name} ref={group === g ? selectedRow : null}
              onClick={() => choose(g)} onContextMenu={e => menu(e, g)}>
              <i style={{background:g.color}}/><span>{g.name}</span>{g === own && <small>当前</small>}<small>{g.members.length}</small>
            </button>)}
            {!matches.length && <small>{needle ? '没有匹配的话题组' : '暂无话题组'}</small>}
          </div>
          {sid && sessions.has(sid) && (own ? <button className="topic-home" onClick={() => { choose(own); setQuery('') }} title={own.name}>当前对话 · {own.name}</button> :
            <small className="topic-home">当前对话未入组</small>)}
        </aside>
        {group ? <section key={group.id} className="topic-detail">
          <div className="topic-line topic-heading" onContextMenu={e => menu(e, group)}>
            <i style={{background:group.color}}/><h3 title={group.name}>{group.name}</h3>
            <button className="icon" data-action="edit" title="话题组设置" aria-label="话题组设置" onClick={() => show('edit')}><Settings/></button>
            <button className="icon" aria-label="更多操作" title="更多操作" onClick={e => menu(e, group)}><Ellipsis/></button>
          </div>
          <nav className="topic-line">
            <button data-action="tree" aria-pressed={view === 'tree'} onClick={() => setView('tree')}>组织架构 · {group.members.length}</button>
            <button data-action="board" aria-pressed={view === 'board'} onClick={() => setView('board')}>共享看板</button>
            {group.profiles && <button data-action="grants" aria-pressed={view === 'grants'} onClick={() => setView('grants')}>定向授权 · {grants.length}</button>}
            <button data-action="add" onClick={() => show('add')}><UserPlus/>添加成员</button>
          </nav>
          {!group.profiles && <p className="topic-legacy">当前后台不支持权限配置、定向授权和意见回应。请在任务空闲后完整重启新版 Forge。</p>}
          {view === 'board' ? <Board {...{group, sessions, run, show}}/> : view === 'grants' && group.profiles ?
            <Grants {...{group, sessions, grants, show}} revoke={(grant, members) => setPanel({op:'revoke', group, grant, members})}/> :
            <MemberTree {...{group, sessions, workers, activity, sid, open, copy, show, menu}}/>}
        </section> : <section className="topic-empty"><Network/><strong>还没有话题组</strong><span>新建话题组，安排对话分工并共享成果与约定。</span></section>}
      </div>
    </Modal>
    {panel && (panel.op === 'menu' ? <TopicMenu {...{panel, act}} close={() => setPanel(null)}/> :
      <TopicEditor {...{panel, groups, sessions, sid, run, saved}} close={() => setPanel(null)}/>)}
  </>
}
