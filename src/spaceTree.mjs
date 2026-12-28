// Workspace membership follows the real project tree. A session may be displayed
// in several folders, but contributes once to each workspace and to global search.
export function spaceIndex(catalog, entries, spaces, activeId, hidden, title) {
  const items = new Map(), children = new Map(), stats = new Map()
  const ids = ['all', 'loose', ...spaces.map(space => space.id)]
  for (const id of ids) stats.set(id, {count:0,busy:0,waiting:0,unread:0})
  const rules = new Map()
  for (const space of spaces) for (const [key, enabled] of Object.entries(space.members)) {
    if (!rules.has(key)) rules.set(key, [])
    rules.get(key).push([space.id,enabled])
  }
  const empty = new Set()
  function add(key, name, kind, parent) {
    const inherited = parent?.spaces || empty
    let included = inherited
    if (rules.has(key)) {
      included = new Set(inherited)
      for (const [id, flag] of rules.get(key)) {
        if (flag) included.add(id)
        else included.delete(id)
      }
    }
    const chain = parent ? [key,...parent.chain] : [key]
    const item = {key, name, kind, chain, depth:chain.length-1, spaces:included}
    items.set(key,item)
    const group = parent?.key || ''
    if (!children.has(group)) children.set(group,[])
    children.get(group).push(item)
    return item
  }
  function folder(project) {
    if (!project || hidden[project.key]) return
    if (items.has(project.key)) return items.get(project.key)
    const parent = project.parentKey && folder(catalog.get(project.parentKey))
    return add(project.key,project.name,'project',parent)
  }
  for (const project of catalog.values()) if (project.projectId || project.listed) folder(project)
  function count(id, entry) {
    const data = stats.get(id)
    data.count++
    if (entry.busy) data.busy++
    if (entry.waiting) data.waiting++
    if (entry.unread) data.unread++
  }
  for (const entry of entries.values()) {
    if ((entry.session.source || 'omp') !== 'omp' || entry.root || items.has(entry.key)) continue
    const name = title(entry)
    if (!name) continue
    const project = entry.project
    const item = add(entry.key,name,'session',project.projectId || project.listed || !entry.data.archived ? folder(project) : null)
    if (entry.data.archived) continue
    count('all',entry)
    if (!item.spaces.size) count('loose',entry)
    for (const id of item.spaces) count(id,entry)
  }
  function has(key, id = activeId) {
    if (id === 'all') return true
    const item = items.get(key)
    return !!item && (id === 'loose' ? !item.spaces.size : item.spaces.has(id))
  }
  function flatten() {
    const rows = []
    function visit(key) {
      for (const item of children.get(key) || []) {
        rows.push(item)
        if (item.kind === 'project') visit(item.key)
      }
    }
    visit('')
    return rows
  }
  return {items,stats,has,flatten}
}

export function visibleSpaceTree(catalog, index) {
  const projects = new Map()
  for (const group of catalog.values()) {
    if (!index.has(group.key)) continue
    const chain = [group.key]
    for (const key of group.chain?.slice(1) || []) {
      if (!index.has(key)) break
      chain.push(key)
    }
    projects.set(group.key, chain.length === group.chain?.length || !group.chain ? group :
      {...group,chain,parentKey:chain[1],depth:chain.length-1})
  }
  return projects
}
