'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const clean = value => typeof value === 'string' ? value.trim() : ''
const segments = value => value.split(/[/\\]+/).filter(Boolean)
const basename = value => segments(value).at(-1) || value
const windows = /^(?:[a-z]:[/\\]|\\|\/\/)/i

// Only comparison keys fold Windows case. Native ids (including branch case)
// must match the strings stored by the desktop sidebar.
function pathKey(value) {
  const key = segments(value).join('/').normalize('NFC')
  return windows.test(value) ? key.toLowerCase() : key
}

function nearest(index, key) {
  if (!index.size) return
  while (key) {
    const match = index.get(key)
    if (match) return match
    const slash = key.lastIndexOf('/')
    if (slash < 0) break
    key = key.slice(0, slash)
  }
}

function readProjects(home) {
  let db
  try {
    const { DatabaseSync } = require('node:sqlite')
    db = new DatabaseSync(path.join(home, 'projects.db'), {readOnly:true})
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN')
    const columns = table => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name))
    const projects = new Map(), repos = new Map()
    const fields = columns('projects')
    if (fields.has('id') && fields.has('name')) {
      const primary = fields.has('primary_path') ? ', primary_path' : ''
      const where = fields.has('archived') ? ' WHERE archived=0' : ''
      const order = fields.has('created_at') ? ' ORDER BY created_at' : ''
      for (const p of db.prepare(`SELECT id, name${primary} FROM projects${where}${order}`).iterate()) {
        const id = clean(p.id)
        if (id) projects.set(id, {id, name:clean(p.name) || id, cwd:clean(p.primary_path), folders:[]})
      }
    }
    const folders = columns('project_folders')
    if (projects.size && folders.has('project_id') && folders.has('path')) {
      const order = [folders.has('is_primary') && 'is_primary DESC', folders.has('added_at') && 'added_at'].filter(Boolean)
      const sql = 'SELECT project_id,path FROM project_folders' + (order.length ? ' ORDER BY ' + order.join(',') : '')
      for (const row of db.prepare(sql).iterate()) {
        const folder = clean(row.path)
        if (folder) projects.get(row.project_id)?.folders.push(folder)
      }
    }
    // A cached root can identify the repo of an older cwd-only row. Never
    // display discoveries on their own or use scan times as session activity.
    if (columns('discovered_repos').has('root')) {
      for (const {root} of db.prepare('SELECT root FROM discovered_repos').iterate()) {
        if (clean(root)) repos.set(pathKey(root), root)
      }
    }
    const meta = columns('project_meta')
    const active = meta.has('key') && meta.has('value') && db.prepare("SELECT value FROM project_meta WHERE key='active_id'").get()?.value
    return {projects, repos, active}
  } catch (error) {
    if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE' && !error.code?.startsWith('ERR_SQLITE')) throw error
    return {projects:new Map(), repos:new Map()}
  } finally { db?.close() }
}

// Check only candidate auto roots. Remote paths and paths beyond the per-list
// probe budget retain the gateway's unprobed behavior. Never walk directories.
function autoRootPolicy(home) {
  const user = os.homedir(), data = pathKey(home)
  const excluded = new Set(['', 'home', 'Users', data, pathKey(user), pathKey(path.dirname(user))])
  const drive = value => path.parse(value).root.replaceAll('\\', '/').toLowerCase()
  const localDrives = new Set([home, user, process.execPath].map(drive))
  const checked = new Map()
  return (root, key, git) => {
    if (excluded.has(key) || /^[a-z]:$/i.test(key) || !/^(?:[a-z]:[/\\]|[/\\])/i.test(root)) return false
    if (git && key.startsWith(data + '/')) return false
    if (checked.has(key)) return checked.get(key)
    if (checked.size >= 256 || /^[/\\]{2}/.test(root) || !localDrives.has(drive(root))) return true
    let exists
    try { exists = fs.statSync(root, {throwIfNoEntry:false})?.isDirectory() === true }
    catch (error) {
      if (!error.syscall && error.code !== 'ERR_INVALID_ARG_VALUE') throw error
      exists = false
    }
    checked.set(key, exists)
    return exists
  }
}

function placement(row, cached) {
  const cwd = clean(row.cwd), cwdKey = pathKey(cwd)
  const recorded = clean(row.hermesRepo) || nearest(cached, cwdKey)
  const branch = clean(row.hermesBranch)
  // The desktop live overlay recognizes a nested cwd within a linked
  // checkout. Only generated task slugs collapse into the kanban lane.
  const tree = cwd.match(/^(.+)[/\\]\.worktrees[/\\]([^/\\]+)/)
  const sibling = !tree && cwd.match(/^(.*[/\\][^/\\]+)-wt-([^/\\]+)/)
  const linked = tree || sibling
  const root = recorded || linked?.[1] || cwd
  const key = pathKey(root)
  if (linked && key !== pathKey(linked[0])) {
    const kanban = tree && /^t_[0-9a-f]+$/.test(tree[2])
    const id = kanban ? root + '::kanban' : linked[0]
    return {cwdKey, root, key, git:true, id, name:kanban ? 'kanban' : linked[2], laneKey:pathKey(id)}
  }
  const git = Boolean(recorded || branch)
  const suffix = '::branch::' + (branch || 'main')
  return {cwdKey, root, key, git, id:root + suffix, name:git ? branch || 'main' : basename(root), laneKey:key + suffix}
}

// Grow every duplicate basename in a bucket by the same number of parents.
function distinguish(nodes) {
  const names = new Map()
  for (const node of nodes) {
    const group = names.get(node.name)
    if (group) group.push(node)
    else names.set(node.name, [node])
  }
  for (const group of names.values()) {
    if (group.length < 2) continue
    const parts = group.map(node => segments(node.cwd))
    for (let depth = 2; parts.some(p => p.length >= depth); depth++) {
      const used = new Set()
      group.forEach((node, i) => used.add(node.name = parts[i].slice(-depth).join('/')))
      if (used.size === group.length) break
    }
  }
}

function repoFor(project, key, cwd) {
  let repo = project.repos.get(key)
  if (!repo) {
    repo = {cwd, name:basename(cwd), lanes:new Map()}
    project.repos.set(key, repo)
  }
  return repo
}

function assignLanes(project, open) {
  const multi = project.repos.size > 1
  if (multi) distinguish(project.repos.values())
  for (const repo of project.repos.values()) {
    for (const lane of repo.lanes.values()) {
      if (!multi && !lane.git && repo.lanes.size === 1) continue
      const closed = (multi && open[repo.cwd] === false) || !(open[lane.id] ?? lane.visible)
      const key = 'hermes-lane:' + JSON.stringify([project.id, lane.id])
      const info = {key, name:lane.name, repo:repo.name, closed}
      for (const row of lane.rows) row.hermesLane = info
    }
  }
}

function hermesProjects(home, rows, prefs = {}) {
  const {projects, repos, active} = readProjects(home)
  const open = prefs.workspaceNodeOpen || {}
  const dismissed = new Set((prefs.dismissedAutoProjects || []).map(pathKey))
  const allowAuto = autoRootPolicy(home)
  const folders = new Map(), automatic = new Map(), all = []
  function add(id, name, cwd, auto = false) {
    const node = {key:'hermes-project:' + id, name, cwd, home:id === '__no_project__', auto, closed:open[id] === false}
    const project = {id, node, active:!auto && id === active, visible:false, updated:0, repos:new Map()}
    all.push(project)
    return project
  }
  for (const {id, name, cwd, folders:paths} of projects.values()) {
    const project = add(id, name, cwd || paths[0] || '')
    if (cwd && !paths.length) paths.push(cwd)
    for (const folder of paths) {
      const key = pathKey(folder)
      if (!key) continue
      if (!folders.has(key)) folders.set(key, {project, depth:segments(folder).length})
      repoFor(project, key, folder)
    }
  }

  let unassigned
  for (const row of rows) {
    const place = placement(row, repos)
    const byCwd = nearest(folders, place.cwdKey)
    const byRepo = place.key === place.cwdKey ? byCwd : nearest(folders, place.key)
    // Longest folder wins, with the cwd first on ties. Explicit projects
    // remain valid even for deleted folders and normally ignored roots.
    let project = (byRepo && (!byCwd || byRepo.depth > byCwd.depth) ? byRepo : byCwd)?.project
    if (!project && !dismissed.has(place.key) && allowAuto(place.root, place.key, place.git)) {
      project = automatic.get(place.key)
      if (!project) {
        project = add(place.root, basename(place.root), place.root, true)
        automatic.set(place.key, project)
      }
    }
    // Keep dismissed and unplaceable sessions reachable from Home in Forge.
    if (!project) project = unassigned ??= add('__no_project__', '主页', '')
    row.hermesProject = project.node.key
    if (row.hermesLane) delete row.hermesLane
    const visible = !row.hermesMeta?.pinned
    project.visible ||= visible
    project.updated = Math.max(project.updated, row.updated || 0)
    if (project.node.home) continue
    const repo = repoFor(project, place.key, place.root)
    let lane = repo.lanes.get(place.laneKey)
    if (!lane) {
      lane = {id:place.id, name:place.name, git:place.git, rows:[], visible:false}
      repo.lanes.set(place.laneKey, lane)
    }
    lane.rows.push(row)
    lane.visible ||= visible
  }

  distinguish(Array.from(automatic.values(), p => p.node))
  for (const project of all) assignLanes(project, open)
  const order = new Map()
  for (const id of prefs.projectOrder || []) if (!order.has(id)) order.set(id, order.size)
  // Fresh projects with sessions precede the manual list. Empty ones follow.
  const rank = p => order.get(p.id) ?? (p.visible ? -1 : order.size)
  const names = new Intl.Collator(undefined, {sensitivity:'base'})
  all.sort((a, b) => b.node.home - a.node.home || (order.size && rank(a) - rank(b)) ||
    b.active - a.active || a.node.auto - b.node.auto || b.visible - a.visible ||
    b.updated - a.updated || names.compare(a.node.name, b.node.name))
  return all.map(p => p.node)
}

module.exports = { hermesProjects }
