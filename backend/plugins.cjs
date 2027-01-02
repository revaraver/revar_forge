'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { execFile, execFileSync } = require('node:child_process')
const { promisify } = require('node:util')
const { catalog, discover, pluginScope, digest, kinds, read } = require('./plugin-catalog.cjs')
const { variables, pluginEnv, setServerDirectory } = require('./plugin-paths.cjs')

const { inspectSource, installCopy } = require('./plugin-install.cjs')
const execute = promisify(execFile)
const history = []
function log(id, message) {
  history.unshift({ id, message, at: Date.now() })
  if (history.length > 100) history.pop()
}
const configArgs = cwd => ['config', 'list', '--json', ...(cwd ? [] : ['--scope', 'global'])]
const configOptions = cwd => ({ env:require('./engine.cjs').engineEnv(), cwd: cwd || undefined, encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 })
function defaultsFrom(stdout) {
  const table = JSON.parse(stdout)
  const lists = ['task.disabledAgents', 'ttsr.disabledRules', 'disabledExtensions', 'enabledExtensions', 'mcp.allowedServers']
  return Object.fromEntries(lists.map(k => [k, Array.isArray(table[k]?.value) ? table[k].value : []]))
}
function runtimeFile(dataDir, id) { return path.join(dataDir, 'plugin-runtime', `${digest(String(id))}.json`) }
function status(dataDir, id) {
  if (!id) return
  const file = runtimeFile(dataDir, id)
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  if (!stat || stat.size > 131072) return
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'))
  const servers = Object.entries(snapshot.servers || {}).filter(([, n]) => Number.isSafeInteger(n))
  return { at: stat.mtimeMs, hidden: Number(snapshot.hidden) || 0, servers }
}

// Catalog source tags are assigned from the selected root, never plugin.json.
// Reject links in the selected path as well as a linked file at the leaf.
function directFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  return !!stat?.isFile() && stat.nlink === 1 && !path.relative(file, fs.realpathSync.native(file))
}
function managedPlugin(plugin) {
  return (plugin.source === 'installed' || plugin.source === 'forge') && !plugin.invalid &&
    plugin.name === plugin.id && directFile(path.join(plugin.path, 'plugin.json'))
}

// OMP supports command-backed values for headers and environment fields. Store
// only a JSON location in the package. No credentials enter argv, the daemon
// protocol, worker environment, logs or persistent copies of the MCP file.
function valueRef(item, field, key) {
  const ref = Buffer.from(JSON.stringify([item.path, item.name, field, key])).toString('base64url')
  return `!node -e "const [p,s,f,k]=JSON.parse(Buffer.from('${ref}','base64url'));const value=JSON.parse(require('fs').readFileSync(p,'utf8').replace(/^\\uFEFF/,'')).mcpServers[s][f][k];process.stdout.write(value.replaceAll('$'+'{PLUGIN_ROOT}',()=>require('path').dirname(p)))"`
}
function packageServer(item, pluginId, paths, { cwd, sid, id, dataDir }) {
  const server = { ...item.server }
  for (const field of ['headers', 'env']) if (server[field]) {
    server[field] = Object.fromEntries(Object.keys(server[field]).map(k => [k, valueRef(item, field, k)]))
  }
  if (server.command) {
    setServerDirectory(server, path.dirname(item.path), paths.work)
    const env = pluginEnv(paths, pluginId)
    if ((pluginId === 'local-comfyui-agent' || pluginId === 'local-comfyui') && item.name === 'comfy') {
      env.COMFY_SESSION_ID = sid || id
      env.COMFY_WORKSPACE = paths.work || cwd
      if (pluginId === 'local-comfyui') env.FORGE_COMFY_DATA_DIR = path.join(dataDir, 'plugin-data', pluginId)
    }
    if (Object.keys(env).length) server.env = { ...server.env, ...env }
  }
  return server
}
function ruleContent(body) {
  const header = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)
  if (!header) return `---\nalwaysApply: true\n---\n${body}`
  if (/^(alwaysApply|globs|condition|astCondition|ttsr_trigger|scope):/m.test(header[1])) return body
  const trigger = /^trigger:\s*(.+)$/m.exec(header[1])?.[1]?.trim()
  if (trigger && trigger !== 'always_on') return body
  return body.replace(/^---/, '---\nalwaysApply: true')
}
function materialize(dataDir, files) {
  // Immutable package roots let two workers keep different scopes, even if a
  // later edit changes the settings while one worker is reloading extensions.
  const parent = path.join(dataDir, 'plugin-runtime')
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
  const root = path.join(parent, digest(JSON.stringify(files)))
  if (fs.existsSync(root)) return root
  const temp = fs.mkdtempSync(path.join(parent, 'prepare-'))
  try {
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(temp, file)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, content, { encoding: 'utf8', mode: 0o600 })
    }
    fs.renameSync(temp, root)
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
  return root
}
function workerOptions(options) {
  const { id, dataDir, ompPath } = options
  const scoped = pluginScope(options)
  const { cwd, config, paths } = scoped
  const args = [], env = {}
  // Skills and shell scripts also run with no MCP enabled. Undefined entries
  // clear inherited settings at spawn without creating output directories.
  for (const [key, variable] of Object.entries(variables)) env[variable] = paths[key]
  // Model roots are session inputs, not panel URLs or media output directories.
  // Don't create folders when a worker starts, particularly on removable drives.
  const roots = config.modelDirs
  env.FORGE_MODEL_DIR = roots?.[0]?.path
  env.FORGE_MODEL_DIRS = roots?.length ? JSON.stringify(roots) : undefined
  if (!kinds.some(k => Object.keys(config[k] || {}).length) && !Object.values(config.plugins || {}).some(p => typeof p?.ai === 'boolean')) return { args, env }
  const needsLists = ['rules', 'agents', 'skills'].some(k => Object.keys(config[k] || {}).length)
  let defaults = {}
  if (needsLists && ompPath) {
    try { defaults = defaultsFrom(execFileSync(ompPath, configArgs(cwd), configOptions(cwd))) }
    catch { throw new Error('无法读取 OMP 原有能力设置，未覆盖原有列表。请检查 OMP 路径。') }
  }
  const { plugins, native, optional, diagnostics } = scoped.catalog(defaults)
  const files = {}, overlay = {}
  const servers = Object.create(null)
  const hidden = native.mcp.filter(s => !s.active && s.defaultOn).map(s => s.name)
  const watched = new Set(native.mcp.filter(s => s.active && s.owner).map(s => s.name))
  for (const item of native.skills) {
    if (item.active === item.defaultOn) continue
    const field = item.active ? 'enabledExtensions' : 'disabledExtensions'
    ;(overlay[field] ||= []).push('skill:' + item.name)
  }
  for (const [kind, section, field] of [['rules', 'ttsr', 'disabledRules'], ['agents', 'task', 'disabledAgents']]) {
    const changed = native[kind].filter(item => item.defaultOn !== item.active)
    if (!changed.length) continue
    const blocked = new Set(defaults[`${section}.${field}`])
    for (const item of changed) item.active ? blocked.delete(item.name) : blocked.add(item.name)
    overlay[section] = { [field]: [...blocked] }
  }
  let rules = 0, agents = 0, skills = 0
  for (const bundle of [...plugins, optional]) {
    const selected = kind => bundle[kind].filter(item => item.active && !item.external)
    if (bundle.id && bundle.ai) for (const message of bundle.diagnostics) log(id, `${bundle.id} · ${message}`)
    for (const item of selected('skills')) { args.push('--skill', item.path); skills++ }
    const mcp = selected('mcp')
    const packaged = mcp.length && (bundle.source === 'installed' || bundle.source === 'forge')
    const validPath = !packaged || directFile(path.join(bundle.path, 'plugin.json'))
    const pluginId = packaged && bundle.name === bundle.id ? bundle.id : undefined
    for (const item of mcp) {
      if (!validPath || (packaged && !directFile(item.path))) {
        log(id, `${bundle.id} · MCP 清单路径包含链接或已变化，已跳过`)
        continue
      }
      servers[item.name] = packageServer(item, pluginId, paths, options)
      watched.add(item.name)
    }
    for (const kind of ['rules', 'agents']) for (const item of selected(kind)) {
      const body = read(item.path, diagnostics)
      if (!body) continue
      if (kind === 'agents') {
        files[`agents/${digest(item.key)}.md`] = body
        agents++
      } else {
        const label = item.key.replace(/[^\p{L}\p{N}_.-]+/gu, '-').slice(0, 80)
        files[`rules/forge-${label}-${digest(item.key).slice(0, 8)}.md`] = ruleContent(body)
        rules++
      }
    }
  }
  for (const message of diagnostics) log(id, message)
  if (Object.keys(servers).length) files['mcp.json'] = JSON.stringify({ mcpServers: servers })
  if (Object.keys(overlay).length) files['scope.yml'] = JSON.stringify(overlay)
  if (Object.keys(files).length || hidden.length || watched.size) {
    const register = Object.keys(servers).length || rules || agents || hidden.length || watched.size
    if (register) files['index.mjs'] = fs.readFileSync(path.join(__dirname, 'forge-plugins.mjs'), 'utf8')
    const dir = materialize(dataDir, files)
    if (files['scope.yml']) args.push('--config', path.join(dir, 'scope.yml'))
    if (register) {
      args.push('--extension', dir)
      env.FORGE_PLUGIN_RUNTIME = JSON.stringify({ blocked: hidden, watched: [...watched], status: runtimeFile(dataDir, id) })
    }
  }
  if (watched.has('local-comfyui')) {
    env.COMFY_SESSION_ID = options.sid || id
    env.COMFY_WORKSPACE = paths.work || cwd
  }
  log(id, `已生成启动配置 · 新增 ${Object.keys(servers).length} 个 MCP、${skills} 个技能、${rules} 条规则、${agents} 个子代理，限制 ${hidden.length} 个外部服务的工具`)
  const pluginPaths = plugins.filter(p => kinds.some(k => p[k].some(item => item.active && !item.external))).map(p => p.path)
  return { args, env, pluginPaths }
}

module.exports = function plugins({ dataDir, broadcast, call, ompPath }) {
  let repositories
  return {
    pluginRepositories(request) {
      repositories ??= require('./plugin-repositories.cjs')(dataDir)
      return repositories(request)
    },
    async pluginCatalog({ id, cwd, projectId, config, scope }) {
      let defaults, warning
      if (ompPath) {
        const dir = scope === 'global' ? undefined : cwd
        try { defaults = defaultsFrom((await execute(ompPath, configArgs(dir), configOptions(dir))).stdout) }
        catch { warning = '未能读取 OMP 的有效设置，以下仅显示本地清单状态。' }
      }
      const data = catalog({ cwd, config, defaults, dataDir, id, projectId, scope })
      data.standalone = !!process.env.FORGE_PRIVATE_ROOT
      if (warning) data.diagnostics.push(warning)
      try { data.runtime = status(dataDir, id) }
      catch { data.diagnostics.push('上次运行的插件状态无法读取') }
      data.logs = history.filter(row => row.id === id).slice(0, 40)
      return data
    },
    pluginImport({ id, path: dir }) {
      const entry = inspectSource(dir, dataDir)
      log(id, `导入检查通过 · ${entry.id}`)
      return entry
    },
    async pluginInstall({ id, path: dir }) {
      const entry = await installCopy(dir, dataDir)
      log(id, `已安装独立副本 · ${entry.id}`)
      return entry
    },
    async pluginReload({ id, sid, cwd, projectId }) {
      const current = (await call('workers')).find(w => w.id === id)
      if (!current) { log(id, '尚未连接，下一次打开会话时加载'); return { reloading: false } }
      if (current.busy) throw Error('会话仍在运行，请等待完成后重新加载')
      const wrongProject = projectId && require('./scopes.cjs')({ dataDir }).scopeGet({ id: current.sid || id }).projectId !== projectId
      const wrongDirectory = cwd ? !current.cwd || path.relative(current.cwd, cwd) : !projectId
      if ((sid && sid !== current.sid) || wrongProject || wrongDirectory) throw Error('会话已更改，请重新打开设置')
      // release repeats its own busy/snapshot check before stopping the worker.
      await call('release', { id })
      log(current.sid || id, '已释放空闲会话，正在按最新配置重新连接')
      broadcast({ type: 'reload', id })
      return { reloading: true }
    }
  }
}
module.exports.workerOptions = workerOptions
module.exports.discover = discover
module.exports.directFile = directFile
module.exports.managedPlugin = managedPlugin
