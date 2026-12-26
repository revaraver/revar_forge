// Keep Hermes's native ordering and repository/worktree detail. Overview rows
// use the same folder preview, count and expansion rules as other sources.
export function hermesRows({projects, groups, closed, entered, filtered, groupBy, append, appendFolder, rows}) {
  const visible = project => !(filtered || project.messaging) || groups.has(project.key)
  const selected = entered && projects.find(p => p.key === entered && !p.messaging && visible(p))
  if (selected) {
    rows.push({key:'hermes-back',back:true,name:selected.name})
    const lanes = new Map()
    for (const entry of groups.get(entered) || []) {
      const lane = entry.session.hermesLane
      const key = lane?.key || ''
      if (!lanes.has(key)) lanes.set(key,{lane, entries:[]})
      lanes.get(key).entries.push(entry)
    }
    for (const [key,{lane, entries}] of lanes) {
      if (lane) {
        const name = lane.repo && lane.repo !== lane.name ? `${lane.repo} / ${lane.name}` : lane.name
        rows.push({key, name, size:entries.length})
        if (closed[key]) continue
      }
      entries.forEach(append)
    }
    if (!lanes.size) rows.push({key:'hermes-empty', hint:'此项目没有未置顶的对话'})
    return
  }
  if (groupBy === 'project') {
    // Groups are inserted in conversation order. Keep Home first and platforms last.
    const rank = new Map()
    for (const key of groups.keys()) rank.set(key, rank.size)
    const position = p => p.home ? -1 : p.messaging ? rank.size + 1 : rank.get(p.key) ?? rank.size
    projects = projects.slice().sort((a,b) => position(a) - position(b))
  }
  for (const project of projects) if (visible(project)) appendFolder(project)
}
