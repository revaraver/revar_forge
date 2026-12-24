// The overview previews recent conversations across all folders. Entering a project
// exposes its repository/worktree lanes without changing the user's Forge tree.
export function hermesRows({projects, list, groups, closed, expanded, active, entered, filtered, groupBy, append, rows}) {
  const overview = [], platforms = []
  for (const item of list) {
    const key = item.project.key
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(item)
  }
  for (const project of projects) {
    const members = groups.get(project.key) || []
    if (!members.length && (filtered || project.messaging)) continue
    const group = {...project, members, size:members.length}
    if (project.messaging) platforms.push(group)
    else overview.push(group)
  }
  if (groupBy === 'project') {
    const rank = new Map()
    list.forEach(({project}, index) => { if (!rank.has(project.key)) rank.set(project.key,index) })
    overview.sort((a,b) => Number(!!b.home) - Number(!!a.home) || (rank.get(a.key) ?? Infinity) - (rank.get(b.key) ?? Infinity))
  }
  function preview(project) {
    const {key, members} = project
    rows.push({...project, overview:!project.messaging})
    if (closed[key]) return
    const limit = project.messaging ? 5 : 3
    const count = expanded[key] ? members.length : Math.min(limit, members.length)
    for (let i=0; i<count; i++) append(members[i])
    if (count < members.length && active?.project.key === key && members.indexOf(active) >= count) append(active)
    if (members.length > limit) rows.push({key:'more:'+key, more:key, size:members.length, limit})
  }
  const selected = entered && overview.find(group => group.key === entered)
  if (selected) {
    rows.push({key:'hermes-back',back:true,name:selected.name})
    const lanes = new Map()
    for (const entry of selected.members) {
      const lane = entry.session.hermesLane
      const key = lane?.key || ''
      if (!lanes.has(key)) lanes.set(key,{lane, entries:[]})
      lanes.get(key).entries.push(entry)
    }
    for (const [key,{lane, entries}] of lanes) {
      if (lane) {
        const name = lane.repo && lane.repo !== lane.name ? `${lane.repo} / ${lane.name}` : lane.name
        rows.push({key, name, lane:true, size:entries.length})
        if (closed[key]) continue
      }
      entries.forEach(append)
    }
    if (!lanes.size) rows.push({key:'hermes-empty', hint:'此项目没有未置顶的对话'})
    return
  }
  if (overview.length) {
    rows.push({key:'hermes-main',name:'项目',heading:true,size:overview.length})
    if (!closed['hermes-main']) overview.forEach(preview)
  }
  platforms.forEach(preview)
}
