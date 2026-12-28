import { defaultFilters } from './sidebarSort.mjs'

export function makeSpace({ name, color = '#5281d9', icon = 'layers' }) {
  return { id:crypto.randomUUID(), name:name.trim(), color, icon, members:{} }
}

export function includesItem(space, item) {
  for (const key of item.chain) {
    const rule = space.members[key]
    if (typeof rule === 'boolean') return rule
  }
  return false
}

export function setMember(space, item, enabled, items) {
  let members = space.members
  if (members[item.key] !== enabled) members = { ...members, [item.key]:enabled }
  if (item.kind === 'project') {
    for (const child of items) {
      if (!Object.hasOwn(members, child.key) || !child.chain.includes(item.key, 1)) continue
      if (members === space.members) members = { ...members }
      delete members[child.key]
    }
  }
  return members === space.members ? space : { ...space, members }
}

const defaults = {
  groupBy:'default', sortBy:'default', pinSortBy:'default', filters:defaultFilters,
  closed:{}, expanded:{}, projectPins:{omp:[]}, projectOrder:{omp:[]}, manualSources:[], meta:{},
}
const allLayout = Symbol('allLayout')
const layouts = new WeakMap(), projections = new WeakMap()
const chatKey = key => /^session:(?!(?:agy|hermes|legacy|omp-legacy):)/.test(key)

// All is the union. A plain pinned:true is global, so only exceptions and
// explicitly selected spaces need extra storage on the conversation.
export function pinScopeFor(saved, key) {
  const data = (saved[allLayout] || saved).meta[key]
  if (!chatKey(key) || !data?.pinned) return { global:false, ids:[] }
  return data.pinScope || { global:true, ids:[] }
}

function pinnedIn(data, id) {
  const scope = data?.pinScope
  return !!data?.pinned && (!scope || scope.global !== scope.ids.includes(id))
}

function withScope(data, global, ids) {
  const pinned = global || ids.length > 0
  if (!!data.pinned === pinned && (ids.length
    ? data.pinScope?.global === global && sameRecord(data.pinScope.ids, ids)
    : !data.pinScope) && (pinned || data.pinOrder == null)) return data
  const next = { ...data, pinned }
  if (ids.length) next.pinScope = { global, ids }
  else delete next.pinScope
  if (!pinned) delete next.pinOrder
  return next
}

function spaceIds(spaces) {
  return spaces && new Set(['loose', ...spaces.map(space => space.id)])
}

function scopeIds(ids, valid) {
  return [...new Set(ids.filter(id => typeof id === 'string' && id && id !== 'all' && (!valid || valid.has(id))))]
}

function put(meta, original, key, data) {
  if (meta[key] === data) return meta
  if (meta === original) meta = { ...meta }
  if (data) meta[key] = data
  else delete meta[key]
  return meta
}

function withoutPin(data) {
  const { pinned, pinOrder, ...rest } = data
  return Object.keys(rest).length ? rest : undefined
}

// Only inspect the changed conversations across views. Folds, filters and
// ordinary edits must not require another sweep of every stored conversation.
function pruneRanks(saved, keys) {
  if (!keys.length) return saved
  const spaceViews = mapChanged(saved.spaceViews, (view, id) => {
    let meta = view.meta
    for (const key of keys) {
      const data = meta?.[key]
      if (data?.pinOrder == null || pinnedIn(saved.meta[key], id)) continue
      meta = put(meta, view.meta, key, withoutPin(data))
    }
    return meta === view.meta ? view : { ...view, meta }
  })
  return spaceViews === saved.spaceViews ? saved : { ...saved, spaceViews }
}

export function setPinScope(saved, key, { global, ids }) {
  const base = saved[allLayout] || saved
  if (!chatKey(key)) return base
  const data = base.meta[key] || defaults.meta
  let next = withScope(data, global, ids.length ? scopeIds(ids, spaceIds(base.spaces)) : ids)
  if (next.pinned && next.archived) next = { ...next, archived:false }
  if (next === data) return base
  return pruneRanks({ ...base, meta:{ ...base.meta, [key]:next } }, [key])
}

// Legacy local flags were independent of All. Preserve an explicit false
// under a global pin, and collect local-only true flags into a single scope.
export function normalizePins(saved) {
  const legacy = new Map(), valid = spaceIds(saved.spaces)
  for (const id in saved.spaceViews) {
    const local = saved.spaceViews[id].meta
    for (const key in local) {
      const data = saved.meta[key], flag = local[key].pinned
      if (!chatKey(key) || data?.pinScope || typeof flag !== 'boolean' || flag === !!data?.pinned) continue
      if (!legacy.has(key)) legacy.set(key, [])
      legacy.get(key).push(id)
    }
  }
  let meta = saved.meta
  function normalize(key, data) {
    const scope = data.pinScope
    const global = scope?.global ?? !!data.pinned
    const ids = scope?.ids || legacy.get(key)
    const next = data.archived ? withScope(data, false, [])
      : withScope(data, global, ids ? scopeIds(ids, valid) : [])
    if (next !== data) meta = put(meta, saved.meta, key, next)
  }
  for (const key in saved.meta) {
    const data = saved.meta[key]
    if (chatKey(key) && (data.pinScope || data.pinOrder != null || data.archived || legacy.has(key))) normalize(key, data)
  }
  for (const key of legacy.keys()) if (!saved.meta[key]) normalize(key, defaults.meta)
  const spaceViews = mapChanged(saved.spaceViews, (view, id) => {
    let local = view.meta, ranked = false, hadFlags = false
    for (const key in view.meta) {
      const data = view.meta[key]
      if (!chatKey(key)) continue
      if (data.pinned != null) hadFlags = true
      if (data.pinOrder != null && pinnedIn(meta[key], id)) {
        ranked = true
        if (data.pinned == null) continue
        const { pinned, ...rest } = data
        local = put(local, view.meta, key, rest)
      } else if (data.pinned != null || data.pinOrder != null) {
        local = put(local, view.meta, key, withoutPin(data))
      }
    }
    // Older writes materialized the default sort even for a simple pin.
    // Once the legacy flags are gone, an explicit default is a local choice.
    if (hadFlags && !ranked && view.pinSortBy === 'default') {
      const { pinSortBy, ...rest } = view
      return { ...rest, meta:local }
    }
    if (ranked && !view.pinSortBy) return { ...view, meta:local, pinSortBy:'custom' }
    return local === view.meta ? view : { ...view, meta:local }
  })
  return meta === saved.meta && spaceViews === saved.spaceViews ? saved : { ...saved, meta, spaceViews }
}

function changeSpacePins(saved, id, copyId) {
  const meta = mapChanged(saved.meta, (data, key) => {
    const scope = data.pinScope
    if (!scope?.ids.includes(id) || !chatKey(key) || (copyId && scope.ids.includes(copyId))) return data
    const ids = copyId ? [...scope.ids, copyId] : scope.ids.filter(value => value !== id)
    return withScope(data, scope.global, ids)
  })
  return meta === saved.meta ? saved : { ...saved, meta }
}

// The caller copies/removes the view (including its local ranks) separately.
export function copySpacePins(saved, fromId, toId) {
  return changeSpacePins(saved, fromId, toId)
}

export function removeSpacePins(saved, id) {
  return changeSpacePins(saved, id)
}

// A copied view may share local ranks with its source but have different
// exclusions. Retain projections when only folds, filters or selection change.
function projectMeta(global, local, id, ownSort) {
  let cache = projections.get(global)
  if (!cache) projections.set(global, cache = new Map())
  const cached = cache.get(id)
  if (cached?.local === local && cached.ownSort === ownSort) return cached.meta
  let meta = global
  for (const key in global) {
    const data = global[key]
    if (!chatKey(key) || (data.order == null && !data.pinScope && !(ownSort && data.pinOrder != null))) continue
    const { order, pinScope, pinOrder, ...shared } = data
    if (pinScope) shared.pinned = pinnedIn(data, id)
    if (!ownSort && shared.pinned && pinOrder != null) shared.pinOrder = pinOrder
    meta = put(meta, global, key, Object.keys(shared).length ? shared : undefined)
  }
  for (const key in local) {
    if (!chatKey(key)) continue
    meta = put(meta, global, key, meta[key] ? { ...meta[key], ...local[key] } : local[key])
  }
  cache.set(id, { local, ownSort, meta })
  return meta
}

export function spaceLayout(saved, id) {
  if (!id || id === 'all') return saved
  const cached = layouts.get(saved)
  if (cached?.id === id) return cached.layout
  const view = saved.spaceViews?.[id] || {}
  const layout = { ...saved, [allLayout]:saved }
  for (const field in defaults) layout[field] = view[field] ?? defaults[field]
  layout.pinSortBy = view.pinSortBy ?? saved.pinSortBy ?? defaults.pinSortBy
  layout.meta = projectMeta(saved.meta, layout.meta, id, view.pinSortBy != null)
  layouts.set(saved, { id, layout })
  return layout
}

function sameRecord(a, b) {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  for (const key in a) {
    if (a[key] === b[key] && key in b) continue
    if (!Array.isArray(a[key]) || !Array.isArray(b[key]) || !sameRecord(a[key], b[key])) return false
  }
  for (const key in b) if (!(key in a)) return false
  return true
}

function toggleInSpace(data, id, pinned) {
  const { global, ids } = data.pinScope || { global:!!data.pinned, ids:[] }
  if (pinned && !data.pinned) return withScope(data, true, [])
  return withScope(data, global, pinned === global ? ids.filter(value => value !== id) : [...ids, id])
}

function splitMeta(global, local, id, before, after, ownSort, capture) {
  let shared = id ? global : after, ranks = local
  const changed = []
  function update(key, data) {
    const original = global[key], prior = before[key]
    let next = data
    if (id && chatKey(key) && data) {
      const { pinned, pinOrder, order, ...rest } = data
      for (const field of ['pinned','pinOrder','pinScope','order']) {
        if (original?.[field] != null) rest[field] = original[field]
      }
      next = sameRecord(original || defaults.meta, rest) ? original : rest
      if (!!pinned !== !!prior?.pinned) next = toggleInSpace(next || defaults.meta, id, !!pinned)
      const own = {}
      if (order != null) own.order = order
      if (!ownSort && pinned && pinOrder !== prior?.pinOrder) capture = true
      if (ownSort && pinned && pinOrder != null) own.pinOrder = pinOrder
      if (!sameRecord(local[key] || defaults.meta, own)) ranks = put(ranks, local, key, Object.keys(own).length ? own : undefined)
    } else if (id && !data) ranks = put(ranks, local, key, undefined)
    if (next && (next.archived || (chatKey(key) && !next.pinned && (next.pinScope || next.pinOrder != null)))) {
      next = withScope(next, false, [])
    }
    if (original?.pinned !== next?.pinned || original?.pinScope !== next?.pinScope) changed.push(key)
    shared = put(shared, id ? global : after, key, next)
  }
  if (before !== after) {
    for (const key in after) if (before[key] !== after[key]) update(key, after[key])
    for (const key in before) if (!(key in after)) update(key, undefined)
  }
  // saveOrder only replaces rows whose rank changed. On the first local drag
  // freeze the other slots too, even if All was already in custom mode.
  if (capture) {
    for (const key in after) {
      const data = after[key]
      if (!chatKey(key) || !data.pinned || data.pinOrder == null || !pinnedIn(shared[key], id)) continue
      ranks = put(ranks, local, key, { ...ranks[key], pinOrder:data.pinOrder })
    }
  }
  return { shared, ranks, changed, capture }
}

export function writeSpaceLayout(saved, id, next) {
  const scoped = id && id !== 'all'
  // A project adoption inside the scoped updater also remaps the underlying All view.
  const base = next[allLayout] || saved
  let result = base
  const previous = base.spaceViews?.[id] || {}
  const target = (next.spaceViews ?? base.spaceViews)?.[id] || {}
  const inherited = base.pinSortBy ?? defaults.pinSortBy
  let view = target
  for (const field of Object.keys(next)) {
    if (field === 'meta') continue
    const value = next[field]
    if (scoped && Object.hasOwn(defaults, field)) {
      const prior = previous[field] ?? (field === 'pinSortBy' ? inherited : defaults[field])
      if (!sameRecord(prior, value)) {
        if (view === target) view = { ...target }
        view[field] = value
      }
    } else if (value !== base[field]) {
      if (result === base) result = { ...base }
      result[field] = value
    }
  }
  const ownSort = previous.pinSortBy != null
  const capture = scoped && !ownSort && inherited !== 'custom' && next.pinSortBy === 'custom'
  let changed = []
  if (next.meta || capture) {
    const local = previous.meta ?? defaults.meta
    const before = scoped ? projectMeta(base.meta, local, id, ownSort) : base.meta
    if (before !== next.meta || capture) {
      const split = splitMeta(base.meta, local, scoped && id, before, next.meta || before, ownSort, capture)
      if (split.shared !== base.meta) result = { ...result, meta:split.shared }
      if (split.ranks !== local) view = { ...view, meta:split.ranks }
      if (split.capture && view.pinSortBy !== 'custom') view = { ...view, pinSortBy:'custom' }
      changed = split.changed
    }
  }
  if (view !== target) result = { ...result, spaceViews:{ ...result.spaceViews, [id]:view } }
  return pruneRanks(result, changed)
}

function remapList(keys, replacements) {
  if (!keys?.some(key => replacements.has(key))) return keys
  return [...new Set(keys.map(key => replacements.get(key) ?? key))]
}

function remapKeys(values, replacements, merge) {
  if (!values) return values
  let result = values
  for (const [key, target] of replacements) {
    if (key === target || !Object.hasOwn(values, key)) continue
    if (result === values) result = { ...values }
    const value = values[key]
    if (!Object.hasOwn(result, target)) result[target] = value
    else if (merge) result[target] = merge(value, result[target], target)
    delete result[key]
  }
  return result
}

function mergeMeta(from, to, key) {
  const data = { ...from, ...to }
  if (!chatKey(key)) return data
  // An existing durable pin wins as a unit, including a global pin without
  // any exclusions. Local rank records themselves carry no pinned flag.
  if (data.archived || to.pinned === false) return withScope(data, false, [])
  if (to.pinned && !to.pinScope) delete data.pinScope
  return data
}

function remapView(view, replacements) {
  const closed = remapKeys(view.closed, replacements), expanded = remapKeys(view.expanded, replacements)
  const meta = remapKeys(view.meta, replacements, mergeMeta)
  const order = remapList(view.projectOrder?.omp, replacements), pins = remapList(view.projectPins?.omp, replacements)
  if (closed === view.closed && expanded === view.expanded && meta === view.meta &&
      order === view.projectOrder?.omp && pins === view.projectPins?.omp) return view
  const result = { ...view }
  if (closed !== view.closed) result.closed = closed
  if (expanded !== view.expanded) result.expanded = expanded
  if (meta !== view.meta) result.meta = meta
  if (order !== view.projectOrder?.omp) result.projectOrder = { ...view.projectOrder, omp:order }
  if (pins !== view.projectPins?.omp) result.projectPins = { ...view.projectPins, omp:pins }
  return result
}

function mapChanged(values, change) {
  let result = values
  for (const key in values) {
    const value = change(values[key], key)
    if (value === values[key]) continue
    if (result === values) result = Array.isArray(values) ? [...values] : { ...values }
    result[key] = value
  }
  return result
}

export function remapSpaces(saved, replacements) {
  if (!replacements.size) return saved
  let result = remapView(saved, replacements)
  function set(field, value) {
    if (value === saved[field]) return
    if (result === saved) result = { ...saved }
    result[field] = value
  }
  set('spaces', mapChanged(saved.spaces, space => {
    const members = remapKeys(space.members, replacements)
    return members === space.members ? space : { ...space, members }
  }))
  set('spaceViews', mapChanged(saved.spaceViews, view => remapView(view, replacements)))
  set('spaceLinks', mapChanged(saved.spaceLinks, links => {
    const moved = remapKeys(links, replacements, (from, to) => [...new Set([...to, ...from])])
    return mapChanged(moved, keys => remapList(keys, replacements))
  }))
  set('spaceMemory', mapChanged(saved.spaceMemory, memory => replacements.has(memory.lastKey)
    ? { ...memory, lastKey:replacements.get(memory.lastKey) } : memory))
  if (saved[allLayout]) {
    const base = remapView(saved[allLayout], replacements)
    set(allLayout, result.spaceViews === base.spaceViews ? base : { ...base, spaceViews:result.spaceViews })
  } else if (result.meta !== saved.meta) {
    result = pruneRanks(result, [...replacements.values()])
  }
  return result
}
