'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { basename, dirname, join, resolve } = path
const { pluginPaths } = require('./plugin-paths.cjs')

const kinds = ['mcp', 'skills', 'rules', 'agents']
const safeName = name => typeof name === 'string' && !!name.trim() && !['__proto__', 'prototype', 'constructor', '.', '..'].includes(name) && !/[\x00-\x1f/\\]/.test(name)
const str = s => typeof s === 'string' ? s.trim() : ''
const record = o => o && typeof o === 'object' && !Array.isArray(o)
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 20)
const same = (a, b) => !path.relative(a, b)
const settings = () => process.env.ANTIGRAVITY_GEMINI_DIR || join(os.homedir(), '.gemini')
const agentDir = () => require('./engine.cjs').paths().agent

function entries(dir, notes) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter(e => !e.name.startsWith('.')) }
  catch (e) {
    if (e.code !== 'ENOENT') notes.push(`无法读取目录 ${dir}（${e.code}）`)
    return []
  }
}
const directories = (dir, notes) => entries(dir, notes).filter(e => e.isDirectory() || e.isSymbolicLink()).map(e => join(dir, e.name))
function read(file, notes) {
  try {
    if (fs.statSync(file).size > 2 * 1024 * 1024) { notes.push(`${file} 超过 2 MiB，已跳过`); return }
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch (e) { notes.push(`无法读取 ${file}（${e.code}）`) }
}
function json(file, notes) {
  const raw = read(file, notes)
  if (raw === undefined) return
  try {
    const value = JSON.parse(raw)
    if (record(value)) return value
  } catch { /* JSON.parse error messages can contain credentials. */ }
  notes.push(`JSON 格式不正确 · ${file}`)
}
function canonical(file) {
  try { return fs.realpathSync.native(file) } catch { return file }
}
function markdown(dir, type, notes) {
  const items = []
  const isSkill = type === 'skills' || type === 'managed-skills'
  for (const e of entries(join(dir, type), notes)) {
    if (isSkill ? !(e.isDirectory() || e.isSymbolicLink()) : !/\.mdc?$/i.test(e.name) || !e.isFile()) continue
    const file = join(dir, type, e.name, ...(isSkill ? ['SKILL.md'] : []))
    if (isSkill && !fs.existsSync(file)) { notes.push(`找不到 ${file}`); continue }
    const body = read(file, notes)
    if (body === undefined) continue
    const front = /^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)?.[1] || ''
    const field = key => str(new RegExp(`^${key}:[ \\t]*(.+)$`, 'm').exec(front)?.[1]).replace(/^(['"])(.*)\1$/, '$2')
    const name = (type !== 'rules' && field('name')) || (isSkill ? e.name : e.name.replace(/\.mdc?$/i, ''))
    if (!safeName(name)) { notes.push(`名称无效 · ${file}`); continue }
    if (!body.trim() || (isSkill && !field('description')) || (type === 'agents' && !field('name'))) {
      notes.push(`缺少内容或必要的元数据 · ${file}`); continue
    }
    const bytes = Buffer.byteLength(body)
    // Rough cost of reading the whole source, not a claim about live usage.
    const item = { name, path: file, bytes, estimatedTokens: Math.ceil(bytes / 3.5), disabled: field('enabled') === 'false' }
    if (type === 'rules') item.always = !front || field('alwaysApply') === 'true'
    items.push(item)
  }
  return items
}
function rooted(s, root) { return s.replaceAll('${PLUGIN_ROOT}', () => root).replaceAll('${CLAUDE_PLUGIN_ROOT}', () => root) }
function serverConfig(raw, dir) {
  if (!record(raw)) return
  const url = str(raw.url || raw.serverUrl || raw.httpUrl)
  const command = str(raw.command)
  if (!!url === !!command) return
  const type = raw.type || (url ? 'http' : 'stdio')
  if (url ? !['http', 'sse'].includes(type) : type !== 'stdio') return
  const cfg = { type }
  if (command) {
    if (raw.args != null && (!Array.isArray(raw.args) || raw.args.some(a => typeof a !== 'string'))) return
    cfg.command = rooted(command, dir)
    if (/^\.{1,2}[/\\]/.test(cfg.command)) cfg.command = resolve(dir, cfg.command)
    cfg.args = (raw.args || []).map(arg => rooted(arg, dir))
    if (str(raw.cwd)) cfg.cwd = resolve(dir, rooted(raw.cwd, dir))
    if (raw.env != null) cfg.env = raw.env
  } else {
    cfg.url = url
    if (raw.headers != null) cfg.headers = raw.headers
  }
  for (const data of [cfg.env, cfg.headers]) {
    if (data != null && (!record(data) || Object.values(data).some(v => typeof v !== 'string'))) return
  }
  if (Number.isFinite(raw.timeout) && raw.timeout >= 0) cfg.timeout = raw.timeout
  if (typeof raw.instructions === 'boolean') cfg.instructions = raw.instructions
  return cfg
}
// Only the non-enumerable worker record contains server arguments or headers.
function servers(file, notes, native = false) {
  if (!fs.existsSync(file)) return []
  const doc = json(file, notes)
  if (!doc) return []
  if (!record(doc.mcpServers)) { if (!native) notes.push(`缺少 mcpServers · ${file}`); return [] }
  const list = []
  for (const [name, raw] of Object.entries(doc.mcpServers)) {
    const cfg = serverConfig(raw, dirname(file))
    if (!safeName(name) || !cfg) { notes.push(`MCP 名称或传输配置无效 · ${file}`); continue }
    const item = { name, path: file, type: cfg.type, disabled: raw.disabled === true || raw.enabled === false || doc.disabledServers?.includes?.(name) === true }
    if (!native) {
      if (raw.auth || raw.oauth || (cfg.url && !/^https?:\/\//i.test(cfg.url))) item.reason = '需要在 OMP 中单独配置认证或传输协议'
      if (cfg.url && /[?@#]/.test(cfg.url) || cfg.args?.some(a => /(?:password|token|api[-_]?key|authorization|secret)(?:\s|=|$)/i.test(a))) item.reason = 'URL 或命令行可能包含凭据，请改用请求头或环境变量'
      if (raw.tools) notes.push(`${name} 的工具预加载选项由 OMP 控制`)
      for (const p of [cfg.command, ...(cfg.args || []).filter(a => /\.(py|m?js|cjs)$/i.test(a))]) {
        if (p && path.isAbsolute(p) && !fs.existsSync(p)) item.reason = '本地命令或入口脚本不存在'
      }
      if (item.reason) notes.push(`${name} · ${item.reason}`)
    }
    Object.defineProperty(item, 'server', { value: cfg })
    list.push(item)
  }
  return list
}

function pluginManifest(dir, diagnostics) {
  const manifest = json(join(dir, 'plugin.json'), diagnostics)
  if (!manifest || !safeName(basename(dir)) || !str(manifest.name)) {
    diagnostics.push('插件目录或 plugin.json 中的 name 无效')
    return
  }
  const name = str(manifest.name)
  const title = str(manifest.displayName) || str(manifest.title) || name
  return { name, title, description: str(manifest.description), version: str(manifest.version), author: str(manifest.author?.name || manifest.author) }
}

function inspect(dir, source) {
  const id = basename(dir)
  const diagnostics = []
  const base = { id, path: dir, source, title: id, diagnostics, panels: [], skills: [], rules: [], mcp: [], agents: [] }
  const manifest = pluginManifest(dir, diagnostics)
  if (!manifest) return { ...base, invalid: true }
  for (const p of directories(join(dir, 'sidecars'), diagnostics)) {
    const s = json(join(p, 'sidecar.json'), diagnostics)
    if (!s) continue
    if (s.has_web_ui === false || !(s.has_web_ui || s.ui_config?.views?.length)) { diagnostics.push(`${basename(p)} 没有声明网页面板`); continue }
    // Older development trees still contain a manifest-only shortcut to the native view.
    if (source === 'forge' && id === 'conversation-memo' && basename(p) === 'memo_panel' &&
        s.native === 'memo' && !s.command && !s.args) {
      base.legacyMemo = true
      continue
    }
    base.panels.push({ id: basename(p), path: p, title: str(s.ui_config?.display_name) || str(s.display_name) || basename(p) })
  }
  for (const file of ['mcp_config.json', 'mcp.json', '.mcp.json']) base.mcp.push(...servers(join(dir, file), diagnostics))
  for (const kind of ['skills', 'rules', 'agents']) base[kind] = markdown(dir, kind, diagnostics)
  for (const key of ['hooks.json', 'commands', 'workflows']) if (fs.existsSync(join(dir, key))) diagnostics.push(`${key} 属于原宿主，未自动执行`)
  if (!base.panels.length && !kinds.some(k => base[k].length)) diagnostics.push('未发现可加载的面板、MCP、技能、规则或子代理')
  return { ...base, ...manifest }
}

// Standalone sync may leave the retired Studio bundle and its path pin behind.
// Keep independent installations and external references discoverable.
function retiredStudio(forge, id, dir) {
  return id === 'local-comfyui-agent' && same(dir, join(forge, id)) &&
    fs.existsSync(join(forge, 'local-comfyui', 'mcp.json')) &&
    fs.existsSync(join(forge, 'local-comfyui', 'sidecars', 'comfy_monitor', 'sidecar.json'))
}

function pluginRoots(dataDir = require('./locations.cjs').dataDir) {
  return { installed: join(dataDir, 'plugins'), forge: resolve(__dirname, '..', 'plugins') }
}

// Project lookup may need the session ID even when session overrides must be
// excluded. Check grants against individual layers, never a merged path/flag.
function pluginScope({ dataDir, id, cwd, projectId, scope, config }) {
  const global = scope === 'global'
  let stored, layers
  const snapshot = () => stored ??= require('./scopes.cjs')({ dataDir }).scopeGet({ id, cwd, projectId })
  if (!config && dataDir) config = snapshot()[global ? 'global' : scope === 'project' ? 'projectConfig' : 'config']
  config ||= {}
  function grant(pluginId, key) {
    const state = config.plugins?.[pluginId]
    if (state?.[key] !== true || !state.path || !dataDir || global || !(cwd || id || projectId)) return state?.[key]
    if (!layers) {
      const { session, projectLayers, global: base } = snapshot()
      layers = scope === 'project' ? [...projectLayers, base] : [session, ...projectLayers, base]
    }
    for (const layer of layers) {
      const local = layer?.plugins?.[pluginId]
      if (!local) continue
      if (local[key] !== undefined) return local[key] === true && !!local.path && same(local.path, state.path)
      if (local.path && !same(local.path, state.path)) return false
    }
    return state[key]
  }
  const scoped = { cwd: global ? undefined : cwd, config, dataDir, grant, paths: pluginPaths(config) }
  return { ...scoped, catalog: defaults => buildCatalog(scoped, defaults) }
}

// All consumers (catalog, OMP worker and panel host) use this same selection.
// An explicit path stays pinned even if unavailable. Never silently substitute
// a different executable for a missing referenced package.
function discover(target = {}) {
  return selectPlugins(pluginScope(target), target.notes || [])
}
function selectPlugins({ cwd, config, dataDir, grant, paths }, notes) {
  const { installed, forge } = pluginRoots(dataDir)
  const installedRoot = fs.lstatSync(installed, { throwIfNoEntry:false })
  const usable = !installedRoot || installedRoot.isDirectory()
  const roots = usable ? [[installed, 'installed']] : []
  // An in-place extraction may leave the previous distribution's plugin tree.
  if (!fs.existsSync(join(__dirname, '..', '.forge-standalone')) || require('../package.json').forgeChannel !== 'release') roots.push([forge, 'forge'])
  if (!process.env.FORGE_PRIVATE_ROOT) {
    const gem = settings()
    roots.push([join(gem, 'config', 'plugins'), 'global'], [join(gem, 'plugin-pool'), 'pool'])
    if (cwd) roots.push([join(cwd, '.agents', 'plugins'), 'workspace'])
  }
  const candidates = new Map()
  for (const [root, source] of roots) for (const dir of directories(root, notes)) {
    const id = basename(dir)
    if (!safeName(id) || !fs.existsSync(join(dir, 'plugin.json'))) continue
    if (retiredStudio(forge, id, dir)) continue
    if (!candidates.has(id)) candidates.set(id, [])
    candidates.get(id).push({ path: dir, source })
  }
  for (const [id, state] of Object.entries(config.plugins || {})) {
    if (!safeName(id) || !str(state?.path)) continue
    const dir = state.path
    if (!path.isAbsolute(dir) || basename(dir) !== id) { candidates.delete(id); notes.push(`${id} 的目录与标识不匹配，已跳过`); continue }
    if (retiredStudio(forge, id, dir)) { candidates.delete(id); continue }
    const list = candidates.get(id) || []
    const match = list.findIndex(item => same(item.path, dir))
    list.unshift(match < 0 ? { path: dir, source: 'import' } : list.splice(match, 1)[0])
    candidates.set(id, list)
  }
  const plugins = []
  for (const [id, [winner, ...alternatives]] of candidates) {
    // A stale junction must not prevent other plugins or settings from loading.
    if (same(winner.path, join(installed, id)) && (!usable || fs.lstatSync(winner.path, { throwIfNoEntry:false })?.isSymbolicLink())) {
      notes.push(`${id} 的安装目录无效或包含链接，已跳过`)
      continue
    }
    const plugin = inspect(winner.path, winner.source)
    if (plugin.legacyMemo && !plugin.panels.length && !kinds.some(k => plugin[k].length)) continue
    plugin.alternatives = alternatives
    plugin.paths = paths
    const state = config.plugins?.[id]
    plugin.pinned = !!state?.path
    // A same-ID package must never inherit the old native memo switch, even in a legacy root.
    plugin.independent = id === 'conversation-memo' || ['installed', 'forge', 'import'].includes(plugin.source)
    plugin.needsSelection = plugin.independent && !plugin.pinned
    plugin.panel = !plugin.invalid && !plugin.needsSelection && grant(id, 'panel') === true
    plugin.ai = plugin.invalid || plugin.needsSelection ? false : grant(id, 'ai')
    if (!plugin.needsSelection && ((state?.panel && !plugin.panel) || (state?.ai && !plugin.ai))) {
      plugin.diagnostics.push('同名插件的旧开关与此目录不匹配。请核对路径后重新开启或恢复继承。')
    }
    if (alternatives.length) plugin.diagnostics.push(`发现 ${alternatives.length} 个同名来源，当前仅选用 ${winner.path}`)
    plugins.push(plugin)
  }
  // The slash reserves this key for the application. A plugin directory cannot claim it.
  const id = 'builtin/memo', title = '会话备忘录'
  const legacy = config.plugins?.['conversation-memo']
  const panel = config.plugins?.[id]?.panel ?? (!!legacy?.path || legacy?.panel !== false)
  plugins.push({ id, title, source: 'builtin', nativeMemo: true, path: '', panel, ai: false,
    panels: [{ id: 'memo_panel', title }], diagnostics: [], skills: [], rules: [], mcp: [], agents: [] })
  return plugins
}

function localRoots(cwd) {
  const roots = []
  if (cwd) for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (process.env.FORGE_PRIVATE_ROOT && same(dir, os.homedir())) break
    roots.push(dir)
    if (fs.existsSync(join(dir, '.git')) || dir === dirname(dir) || same(dir, os.homedir())) break
  }
  return roots
}
function nativeResources(cwd, notes) {
  const user = agentDir()
  const roots = localRoots(cwd)
  const profiles = [...(roots.length ? [join(cwd, '.omp')] : []), user]
  const result = Object.fromEntries(kinds.map(k => [k, []]))
  const seen = new Set()
  function add(key, items, source) {
    for (const item of items) {
      const token = `${key}:${item.name}`
      if (seen.has(token)) continue
      seen.add(token)
      result[key].push(Object.assign(item, { source }))
    }
  }
  const legacy = !process.env.FORGE_PRIVATE_ROOT
  for (const dir of [...profiles, ...(cwd && legacy ? [join(cwd, '.claude'), cwd] : [])]) {
    for (const file of ['mcp.json', '.mcp.json']) add('mcp', servers(join(dir, file), notes, true), dir === user ? 'user' : 'project')
  }
  const agentRoot = roots.map(d => join(d, '.omp')).find(d => fs.existsSync(join(d, 'agents')))
  const sticky = roots.map(d => join(d, '.omp')).find(d => entries(d, notes).length)
  for (const dir of profiles) add('rules', markdown(dir, 'rules', notes), dir === user ? 'user' : 'project')
  for (const dir of [user, sticky].filter(Boolean)) {
    const file = join(dir, 'RULES.md')
    if (fs.existsSync(file)) add('rules', [{ name: dir === user ? 'RULES' : 'RULES@project', path: file }], dir === user ? 'user' : 'project')
  }
  for (const dir of [...roots.map(d => join(d, '.omp')), user]) add('skills', markdown(dir, 'skills', notes), dir === user ? 'user' : 'project')
  if (legacy) for (const dir of [...roots, os.homedir()]) for (const folder of ['.agents', '.agent']) {
    for (const key of ['skills', 'rules']) add(key, markdown(join(dir, folder), key, notes), dir === os.homedir() ? 'user' : 'project')
  }
  add('skills', markdown(user, 'managed-skills', notes), 'user')
  if (agentRoot) add('agents', markdown(agentRoot, 'agents', notes), 'project')
  add('agents', markdown(user, 'agents', notes), 'user')
  add('agents', ['scout', 'reviewer', 'security-reviewer', 'task', 'sonic'].map(name => ({ name })), 'builtin')
  return result
}
function equivalent(a, b) {
  if (a.type !== b.type) return false
  if (a.url) return a.url === b.url && isDeepStrictEqual(a.headers, b.headers)
  return a.command === b.command && a.cwd === b.cwd && isDeepStrictEqual(a.args, b.args) && isDeepStrictEqual(a.env, b.env)
}

function catalog(target) {
  return pluginScope(target).catalog(target.defaults)
}
function buildCatalog(scoped, defaults = {}) {
  const { cwd, config } = scoped
  const diagnostics = []
  const plugins = selectPlugins(scoped, diagnostics)
  const native = nativeResources(cwd, diagnostics)
  let ag
  const optional = { mcp: [], skills: [], rules: [], agents: [] }
  if (!process.env.FORGE_PRIVATE_ROOT) {
    const gem = join(settings(), 'config')
    const agFile = join(gem, 'config.json')
    if (fs.existsSync(agFile)) ag = json(agFile, diagnostics)?.plugins
    optional.mcp = servers(join(gem, 'mcp_config.json'), diagnostics)
    optional.skills = markdown(gem, 'skills', diagnostics)
    optional.rules = markdown(gem, 'rules', diagnostics)
  }
  const blocked = { rules: defaults['ttsr.disabledRules'], agents: defaults['task.disabledAgents'] }
  for (const k of kinds) {
    for (const item of native[k]) {
      const id = item.name
      item.key = id
      item.defaultOn = !item.disabled && !blocked[k]?.includes(id)
      if (k === 'skills' && defaults.disabledExtensions?.includes('skill:' + id) && !defaults.enabledExtensions?.includes('skill:' + id)) item.defaultOn = false
      if (k === 'mcp' && defaults['mcp.allowedServers']?.length && !defaults['mcp.allowedServers'].includes(id)) {
        item.defaultOn = false
        item.reason = '不在 OMP 的服务允许列表内'
        item.disabled = true
      }
      item.active = !item.disabled && (config[k]?.[id] ?? item.defaultOn)
    }
    for (const item of optional[k]) item.key = 'gemini:' + item.name
  }
  const taken = new Map()
  function mapItem(item, kind, plugin) {
    if (plugin?.independent) {
      item.key = `${plugin.id}@${digest(plugin.path)}:${item.name}`
      if (plugin.ai !== true) {
        item.active = false
        return
      }
    }
    const ext = native[kind].find(n => kind === 'mcp' ? equivalent(n.server, item.server) : n.path && same(canonical(n.path), canonical(item.path)))
    if (ext) {
      item.external = ext.name
      item.defaultOn = ext.defaultOn
      if (plugin && !ext.owner) ext.owner = plugin.id
    }
    const key = item.key || `${plugin.id}:${item.name}`
    item.key = key
    if (item.disabled) item.reason = '原清单已停用'
    const group = plugin?.ai
    const on = group === false ? false : config[kind]?.[key] ?? group ?? !!ext?.active
    item.active = !!on && !item.reason
    if (ext) {
      if (plugin && !item.reason && (group !== undefined || config[kind]?.[key] !== undefined)) ext.active = item.active && !ext.disabled
      item.active = ext.active
      if (ext.disabled) item.reason = '原 OMP 配置已停用'
      return
    }
    if (kind === 'mcp' && defaults['mcp.allowedServers']?.length && !defaults['mcp.allowedServers'].includes(item.name)) {
      item.reason = '不在 OMP 的服务允许列表内'
      item.active = false
    }
    if (kind === 'mcp' && native.mcp.some(n => n.name === item.name)) {
      item.reason = 'OMP 已有同名服务，保持原配置'
      item.active = false
    }
    if (!item.active || kind === 'rules') return
    const token = kind + ':' + item.name
    if (taken.has(token)) {
      item.active = false
      item.conflict = `已由 ${taken.get(token)} 提供`
    } else taken.set(token, plugin?.id || 'Gemini')
  }
  for (const p of plugins) {
    p.original = ag?.[p.id]?.enabled ?? ag?.[p.name]?.enabled
    const items = kinds.flatMap(k => p[k].map(item => { mapItem(item, k, p); return item }))
    p.ai ??= items.some(i => i.active)
    p.partial = p.ai && items.some(i => !i.active)
    for (const i of items) if (i.conflict) p.diagnostics.push(`${i.name} · ${i.conflict}`)
  }
  for (const k of kinds) for (const item of optional[k]) mapItem(item, k)
  return { plugins, native, optional, diagnostics }
}

module.exports = { pluginRoots, pluginScope, catalog, discover, inspect, pluginManifest, digest, kinds, read, rooted, agentDir }
