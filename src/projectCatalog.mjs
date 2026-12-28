import { sidebarLayout } from './sidebarSort.mjs'
import { normalizePins, remapSpaces } from './sidebarSpaces.mjs'

export const storageKey = 'forge.sidebar.v1'
export const projectKey = cwd => 'dir:' + (cwd || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
export const folderName = path => path?.split(/[\\/]/).filter(Boolean).at(-1) || path || '未关联目录'

export function loadLayout() {
  const defaults = { source:'omp', projects:[], hiddenProjects:{}, closed:{}, expanded:{}, meta:{},
    spaceId:'all', spaces:[], spaceViews:{} }
  try { return normalizePins(sidebarLayout({ ...defaults, ...JSON.parse(localStorage.getItem(storageKey)) })) }
  catch { return sidebarLayout(defaults) }
}

// A directory key is only a lookup into an older sidebar snapshot. Never
// associate a tree node by its name or cwd: multiple projects may share both.
export function projectCatalog(tree, sessions, layout, defaultWork) {
  const projects = new Map(), nodes = new Map(tree.nodes.map(n => [n.id,n]))
  const directory = (cwd, name) => {
    const key = projectKey(cwd)
    if (!projects.has(key)) projects.set(key, { key, cwd, name:name || folderName(cwd), ids:[] })
    return projects.get(key)
  }
  for (const p of layout.projects) directory(p.cwd,p.name)
  for (const node of tree.nodes) {
    const key = 'project:' + node.id, chain = []
    for (let n = node; n; n = nodes.get(n.parentId)) chain.push('project:' + n.id)
    projects.set(key,{key, name:node.name, title:node.path.join(' / '), directory:node.cwd,
      cwd:node.workDir || defaultWork, projectId:node.id, parentId:node.parentId,
      parentKey:chain[1], chain, depth:chain.length - 1})
  }
  for (const s of sessions) {
    if ((s.source || 'omp') !== 'omp') continue
    const id = s.sid || s.id
    if (tree.members['sid:'+id] || s.projectId) continue
    const meta = layout.meta['session:'+id] || layout.meta['session:'+s.id]
    const item = directory(meta?.cwd || s.cwd)
    if (!meta?.archived) item.listed = true
    item.ids.push(id)
  }
  const names = new Set(), duplicates = new Set()
  for (const item of projects.values()) {
    if (names.has(item.name)) duplicates.add(item.name)
    names.add(item.name)
  }
  for (const p of projects.values()) {
    if (p.projectId) continue
    p.listed ||= layout.projects.some(item => projectKey(item.cwd) === p.key)
    if (duplicates.has(p.name)) p.title = `${p.name} · ${p.cwd}`
  }
  return projects
}

export function projectChoices(projects, hidden) {
  return [...projects.values()].filter(p => p.projectId || (p.listed && p.cwd && !hidden[p.key]))
}

// Keep the user's position, fold state and all per-chat metadata when the
// first committed edit supplies a durable ID for a pre-tree sidebar entry.
export function bindProjectKeys(layout, replacements, members, order = layout.projectOrder.omp || []) {
  let meta = layout.meta
  const hiddenProjects = {...layout.hiddenProjects}
  for (const key of replacements.keys()) delete hiddenProjects[key]
  for (const [key,value] of Object.entries(meta)) {
    if (!value.cwd || !key.startsWith('session:') || !replacements.has(projectKey(value.cwd))) continue
    if (replacements.get(projectKey(value.cwd)) !== 'project:' + members['sid:' + key.slice(8)]) continue
    const {cwd,...rest} = value
    if (meta === layout.meta) meta = {...meta}
    meta[key] = rest
  }
  // The caller opens ancestor folders on the returned layout after placement.
  return remapSpaces({...layout, meta, hiddenProjects, closed:{...layout.closed},
    projectOrder:{...layout.projectOrder, omp:order},
    projects:layout.projects.filter(p => !replacements.has(projectKey(p.cwd)))}, replacements)
}
