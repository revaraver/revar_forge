export const defaultFilters = { days: 0, start: '', end: '', environment: 'all', automations: true, plugins: true }

export function sidebarLayout(layout) {
  const { recent, groupBy, sortBy, pinSortBy, filters } = layout
  // The two former manual modes shared folder positions but had separate chat ranks.
  let meta = layout.meta
  for (const [key, data] of Object.entries(layout.meta)) {
    const active = (key.startsWith('session:agy:') ? layout.agy?.sortBy : sortBy) === 'fullManual'
    if (data.fullOrder == null && !(active && data.order != null)) continue
    if (meta === layout.meta) meta = {...meta}
    const {fullOrder, ...next} = data
    if (active && fullOrder == null) delete next.order
    else if (active || next.order == null) next.order = fullOrder
    meta[key] = next
  }
  // Early layouts only stored ranks inside individual projects, including rank zero.
  const saved = field => Object.values(meta).some(data => data[field] != null) ? 'custom' : 'default'
  const mode = groupBy ?? (recent ? 'none' : 'default')
  const order = value => ['default', 'created', 'custom', 'last_updated', 'last_user_prompt'].includes(value) ? value : 'default'
  const days = [7, 14, 30, 'range'].includes(filters?.days) ? filters.days : 0
  return {
    ...layout,
    groupBy: ['none', 'project'].includes(mode) ? mode : 'default',
    meta,
    sortBy: sortBy === 'fullManual' ? 'custom' : order(sortBy ?? saved('order')),
    ...(layout.agy?.sortBy === 'fullManual' && {agy:{...layout.agy, sortBy:'custom'}}),
    pinSortBy: order(pinSortBy ?? saved('pinOrder')),
    projectOrder: layout.projectOrder ?? {},
    projectPins: layout.projectPins ?? {},
    filters: { ...defaultFilters, ...filters, days },
  }
}

export function updatedTime(session, activity) {
  return Math.max(session.updated || 0, activity.updated || 0) || session.created || 0
}

export function promptTime(session, activity, historical) {
  return Math.max(session.lastPrompt || 0, activity.lastPrompt || 0, historical || 0) || session.created || 0
}

const byUpdated = (a, b) => b.updated - a.updated
const byPrompt = (a, b) => b.lastPrompt - a.lastPrompt || byUpdated(a, b)

export function sidebarCompare(sortBy, field = 'order') {
  if (sortBy === 'last_user_prompt') return byPrompt
  if (sortBy === 'created') return (a,b) => (b.session.created || 0) - (a.session.created || 0) || byUpdated(a,b)
  if (sortBy !== 'custom') return byUpdated
  return (a, b) => (a.data[field] ?? -1) - (b.data[field] ?? -1) || byUpdated(a, b)
}

// Link before filtering or folding the family. The ledger follows first
// dispatch and can still contain old records after a worker has exited.
export function linkFuseEntries(entries, links) {
  const bySid = new Map([...entries.values()].map(entry => [entry.sid, entry]))
  for (const [rank, link] of links.entries()) {
    const {sid, rootSid, name, status} = link
    const captain = bySid.get(sid), root = bySid.get(rootSid)
    if (!captain || captain === root) continue
    captain.fuseLink = link
    if (link.archived) captain.data = {...captain.data, archived:true, pinned:false}
    const live = ['starting','running','recovering'].includes(status)
    captain.fuseStatus = !live || captain.worker ? status : undefined
    if (!root || captain.data.archived || root.data.archived) continue
    captain.fuseName = name
    captain.fuseRank = rank
    captain.fuseActive = captain.busy || captain.waiting || (!!captain.worker && live)
    captain.root = root
    if (captain.fuseActive) root.familyActive = true
  }
}

// A pending dialog can outlive a busy snapshot. Neither completion nor an
// unread/error badge represents ongoing work. Fuse activity protects the head
// without changing its own status, filters or clock.
const activeEntry = row => row.busy || row.waiting || row.familyActive
const displayKey = row => row.session?.id ?? row.key

// Start with the normal time order. Previously displayed active rows must
// remain in sequence. Each other row has an earliest allowed gap in that
// sequence, just after the last active row formerly above it.
function protectOrder(sorted, previous, active, time) {
  if (!previous?.length || sorted.length < 2) return sorted
  const tied = sorted.some((row, i) => i > 0 && time(row) === time(sorted[i - 1]))
  if (!tied && !sorted.some(active)) return sorted
  const current = new Map(sorted.map(row => [displayKey(row), row]))
  const guards = [], earliest = new Map(), rank = tied ? new Map() : null
  for (const key of previous) {
    const row = current.get(key)
    if (!row) continue
    if (rank) rank.set(row, rank.size)
    earliest.set(row, guards.length)
    if (active(row)) guards.push(row)
  }
  // Worker snapshots may change input order even when the clocks are tied.
  const ordered = rank
    ? sorted.slice().sort((a,b) => time(b) - time(a) || (rank.get(a) ?? rank.size) - (rank.get(b) ?? rank.size))
    : sorted
  if (!guards.length) return ordered

  // Visit newest first. Once a guard is encountered, all remaining rows
  // can let it pass. Skip already passed guards, compressing repeated walks.
  const gaps = Array.from({ length: guards.length + 1 }, () => [])
  const next = gaps.map((_, i) => i)
  for (const row of ordered) {
    let i = earliest.get(row) ?? 0
    if (guards[i] === row) {
      next[i] = i + 1
      continue
    }
    while (next[i] !== i) {
      next[i] = next[next[i]]
      i = next[i]
    }
    gaps[i].push(row)
  }
  guards.forEach((guard, i) => gaps[i].push(guard))
  return gaps.flat()
}

// Build a fresh snapshot per render. The caller publishes only committed
// orders, never intermediate renders or the raw order of incoming sessions.
export function sidebarOrder(sortBy, previous) {
  const next = new Map()
  function arrange(scope, sorted, active = activeEntry, time = row => row.updated) {
    if (sortBy !== 'default' && sortBy !== 'last_updated') return sorted
    const rows = protectOrder(sorted, previous?.get(scope), active, time)
    next.set(scope, rows.map(displayKey))
    return rows
  }
  return { arrange, next }
}

// Each source owns a folder order, independent of conversation ranks. Keep
// missing keys so a search, filter or temporary history gap can't reorder it.
export function folderOrder(saved = [], keys) {
  const known = new Set(saved)
  const added = [...new Set(keys)].filter(key => !known.has(key))
  return added.length ? [...saved, ...added] : saved
}

export function moveFolder(order, from, to, after) {
  if (from === to || !order.includes(from) || !order.includes(to)) return order
  const next = order.filter(key => key !== from)
  next.splice(next.indexOf(to) + Number(after), 0, from)
  return next
}

export function fixedProjectOrder(groupBy, sortBy) {
  return groupBy === 'default' || sortBy === 'custom'
}

// Each sibling list occupies its own slots in the saved flat order. Preserve hidden keys.
export function captureFolderOrder(order, forest) {
  const siblings = new Map()
  function visit(nodes) {
    const keys = []
    for (const node of nodes) {
      keys.push(node.key)
      if (node.children?.length) visit(node.children)
    }
    const cursor = {keys, index:0}
    for (const key of keys) siblings.set(key, cursor)
  }
  visit(forest)
  return order.map(key => {
    const cursor = siblings.get(key)
    return cursor ? cursor.keys[cursor.index++] : key
  })
}

// Antigravity keeps folder order separate from the order of the rows in each folder.
export function agyFolderOrder(groups, projects, view, saved) {
  const keys = [...groups.keys()].filter(key => key !== 'pinned')
  const manual = saved || view.order || []
  const custom = saved || view.folderSort === 'custom'
  const ranks = new Map(custom ? manual.map((key,i) => [key,i]) : [])
  const mode = custom ? (manual.length ? 'last_user_prompt' : view.sortBy) : view.folderSort || view.sortBy
  const times = new Map(), cloud = new Set()
  for (const key of keys) {
    let latest = 0
    for (const row of groups.get(key)) {
      if (row.session.cloud) cloud.add(key)
      latest = Math.max(latest, (mode === 'last_user_prompt' ? row.lastPrompt : row.updated) || 0)
    }
    times.set(key, latest)
  }
  return keys.sort((a,b) => {
    const left = projects.get(a), right = projects.get(b)
    return Number(!!left.standalone) - Number(!!right.standalone) ||
      (ranks.get(a) ?? -1) - (ranks.get(b) ?? -1) ||
      Number(cloud.has(b)) - Number(cloud.has(a)) || times.get(b) - times.get(a) || left.name.localeCompare(right.name)
  })
}

export function matchesSidebarFilters({ session, updated }, filters, now) {
  if (filters.days === 'range') {
    if (!updated && (filters.start || filters.end)) return false
    const d = new Date(updated)
    const day = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
    if ((filters.start && day < filters.start) || (filters.end && day > filters.end)) return false
  } else if (filters.days && updated && updated < now - filters.days * 86400000) return false
  if (session.source !== 'agy') return true
  if (filters.environment !== 'all' && !!session.cloud !== (filters.environment === 'remote')) return false
  return (filters.automations || !session.isAutomation) && (filters.plugins || !session.isPlugin)
}

// Freeze the displayed order in each section's original slots. Hidden rows
// and Fuse children still have a slot when switching to manual order.
export function displaySlots(all, groups) {
  const slots = new Map()
  for (const group of groups.values()) {
    const cursor = { group, index: 0 }
    for (const row of group) slots.set(row, cursor)
  }
  return all.map(row => {
    const cursor = slots.get(row)
    return cursor ? cursor.group[cursor.index++] : row
  })
}

export function saveOrder(meta, entries, field) {
  const next = { ...meta }
  entries.forEach(({ key, data }, index) => {
    if (data[field] !== index) next[key] = { ...(String(key).startsWith('session:agy:') ? meta[key] : data), [field]: index }
  })
  return next
}

// A project or status section is a subsequence of the ungrouped conversation list.
// Reuse its slots so moving one row leaves other groups and filtered rows in order.
export function moveWithinGroup(meta, all, group, entry, target, after, field) {
  const from = group.indexOf(entry)
  let to = target ? group.indexOf(target) : 0
  if (from < 0 || to < 0 || entry === target) return
  if (target && after) to++
  if (from < to) to--
  if (from === to) return
  const moved = group.slice()
  moved.splice(from, 1)
  moved.splice(to, 0, entry)
  if (group.length === all.length) return saveOrder(meta, moved, field)
  const included = new Set(group)
  const ordered = all.slice()
  // On the first drag the displayed sort defines every slot, including hidden
  // rows. On subsequent drags preserve the saved slots of unrelated groups.
  if (all.some(item => item.data[field] != null)) ordered.sort(sidebarCompare('custom', field))
  let index = 0
  for (let i = 0; i < ordered.length; i++) {
    if (included.has(ordered[i])) ordered[i] = moved[index++]
  }
  return saveOrder(meta, ordered, field)
}

// Compute each sibling order using the newest matching conversation in its
// subtree. Keep the actual lists separate for preview limits and manual ranks.
export function projectForest(groups, projects, groupBy, sortBy, order, display) {
  const roots = [], nodes = new Map()
  for (const [key, entries] of groups) {
    if (key !== 'pinned') nodes.set(key, {key, entries, children:[]})
  }
  for (const node of nodes.values()) {
    const parent = nodes.get(projects.get(node.key)?.parentKey)
    ;(parent?.children || roots).push(node)
  }
  const fixed = fixedProjectOrder(groupBy, sortBy)
  const rank = fixed ? new Map(order.map((key,i) => [key,i])) : null
  const byRank = (a,b) => (rank.get(a.key) ?? Infinity) - (rank.get(b.key) ?? Infinity)
  const compare = sidebarCompare(sortBy)
  // The first row has the subtree maximum. Ignore conversation tie-breakers
  // so siblings with the same timestamp keep their original order.
  function latest(node) {
    const first = node.all[0]
    if (!first) return -Infinity
    if (sortBy === 'created') return first.session.created || 0
    if (sortBy === 'last_user_prompt') return first.lastPrompt || 0
    return first.updated || 0
  }
  function arrange(list, parent = '') {
    for (const node of list) {
      node.children = arrange(node.children, node.key)
      node.all = node.entries.concat(...node.children.map(p => p.all))
      if (!fixed) node.all.sort(compare)
    }
    if (!list.length) return list
    if (fixed) list.sort(byRank)
    else {
      list.sort((a, b) => latest(b) - latest(a))
      if (display) list = display.arrange(`folders:${parent}`, list, node => node.all.some(activeEntry), latest)
    }
    return list
  }
  return arrange(roots)
}
