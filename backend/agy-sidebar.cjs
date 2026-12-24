'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { fileURLToPath } = require('node:url')

const projectKey = id => 'agy-project:' + id
const outside = 'outside-of-project'

function json(value, fallback) {
  try { return typeof value === 'string' ? JSON.parse(value) : value ?? fallback }
  catch { return fallback }
}
function read(file) {
  try { return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') }
  catch { return '' }
}
function strings(value) {
  const list = json(value, [])
  return Array.isArray(list) ? list.filter(id => typeof id === 'string' && id) : []
}
function rank(value) {
  return new Map(strings(value).map((id, i) => [id, i]))
}

// Ignore quoted text (including escaped quotes) before interpreting boolean fields.
function annotations(root) {
  const dir = path.join(root, 'annotations'), result = new Map()
  let files
  try { files = fs.readdirSync(dir) } catch { return result }
  for (const file of files) {
    if (!/^[\w-]+\.pbtxt$/.test(file)) continue
    const text = read(path.join(dir, file)).replace(/"(?:[^"\\]|\\.)*"|#[^\n]*/g, ' ')
    const flags = {}
    for (const [, field, value] of text.matchAll(/\b(pinned|archived)\s*:\s*(true|false)\b/g)) flags[field] = value === 'true'
    result.set(file.slice(0, -6), flags)
  }
  return result
}

function projects(root) {
  const dir = path.resolve(root, '../config/projects'), result = new Map()
  let files
  try { files = fs.readdirSync(dir) } catch { return result }
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const p = json(read(path.join(dir, file)), null)
    if (!p || typeof p.id !== 'string' || !p.id || typeof p.name !== 'string' || !p.name.trim() || p.sidecar) continue
    const resources = p.projectResources?.resources
    const uri = Array.isArray(resources) && resources.find(r => /^file:/i.test(r?.folderUri))?.folderUri
    let cwd = ''
    if (uri) try { cwd = fileURLToPath(uri) } catch { /* A project can exist without a local folder. */ }
    result.set(p.id, { key:projectKey(p.id), name:p.name.trim(), cwd, archived:!!p.archived, coordinator:!!p.coordinator })
  }
  return result
}

// A detached archive must never inherit pins or preferences from an unrelated live profile.
function userStorage(root) {
  const home = process.env.USERPROFILE || require('node:os').homedir()
  if (!process.env.APPDATA || path.relative(path.join(home, '.gemini', 'antigravity'), root)) return ''
  return path.join(process.env.APPDATA, 'antigravity', 'app_storage.json')
}
function sidebarState(root, storageFile = userStorage(root)) {
  const state = json(storageFile && read(storageFile), {}) || {}
  const dirs = projects(root), flags = annotations(root)
  const pins = rank(state.pinned_conversations_order), order = rank(state.projectsConversationOrder)
  const display = json(state.sidebar_section_display, {})?.onlyShowFirstFewConvos
  const closed = Object.fromEntries(strings(state.sidebar_collapsed_sections).map(id => [projectKey(id), true]))
  const headers = strings(state.sidebar_collapsed_section_headers)
  if (headers.includes('pinned')) closed.pinned = true
  if (headers.includes('standalone')) closed[projectKey(outside)] = true
  if (headers.includes('main-section-header')) closed['agy-main'] = true
  const expanded = {}
  for (const [id, few] of Object.entries(display || {})) if (typeof few === 'boolean') expanded[projectKey(id)] = !few
  const sort = value => ['custom','last_updated','last_user_prompt','created'].includes(value) ? value : 'last_updated'
  return {
    view: {
      groupBy: ['none','default','project'].includes(state.projectsGroupBy) ? state.projectsGroupBy : 'project',
      sortBy: sort(state.projectsSortBy), pinSortBy: sort(state.pinned_conversations_sort),
      folderSort: ['last_updated','last_user_prompt'].includes(state.projectsFolderSortBy) ? state.projectsFolderSortBy : 'custom',
      order: strings(state.projectsOrder).map(projectKey), closed, expanded,
      archivedOnly: json(state.projectsArchivedOnlyView, false) === true,
      projects: [...dirs.values()],
    },
    row(row, info = {}) {
      const id = row.conversation_id, note = flags.get(id)
      const project = row.project_id || info.projectId || outside
      const known = dirs.get(project)
      // Order arrays can contain stale IDs. Only annotation flags establish membership.
      const agyMeta = { pinned:note?.pinned ?? !!info.pinned, archived:note?.archived ?? !!info.archived }
      if (pins.has(id)) agyMeta.pinOrder = pins.get(id)
      if (order.has(id)) agyMeta.order = order.get(id)
      const standalone = project === outside || (!known && !row.workspace_uris?.match(/file:/i) && project !== 'default-cli-project')
      let key = projectKey(standalone ? outside : project)
      if (!standalone && !known && project !== 'default-cli-project') {
        const uri = strings(row.workspace_uris)[0]
        if (uri) key = 'agy-uri:' + uri
      }
      return {
        agyMeta, agyProject:key, agyStandalone:standalone,
        agyName: standalone ? '对话' : known?.name || (project === 'default-cli-project' ? 'CLI Project' : undefined),
        agyHidden: !agyMeta.pinned && !!(row.nesting_depth > 0 || row.parent_conversation_id || info.hidden || info.coordinator ||
          known?.coordinator || (info.cloud && !known) || (known?.archived && !agyMeta.archived)),
      }
    },
  }
}

module.exports = { sidebarState }
