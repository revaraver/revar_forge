'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { homedir } = require('node:os')
const { fileURLToPath } = require('node:url')
const { randomUUID } = require('node:crypto')
const { execFile } = require('node:child_process')
const { rootPath, directory, readText } = require('./profile-storage.cjs')
const { ProfileError, record } = require('./profile-policy.cjs')

const packages = [
  { key: 'agent', name: 'forge-adapter', field: 'agent', entry: 'forge.agent.mjs' },
  { key: 'compat', name: 'magpie-model-compat', field: 'middleware', entry: 'index.mjs' }
]
const agentVersion = '1.1.0'
const pluginDir = 'magpie-plugins'
const agentHome = 'home/.omp/agent'
const settings = '.config/magpie'
const configFile = settings + '/plugins.json'
const configLimit = 4 * 1024 * 1024
const same = (a, b) => !path.relative(a, b)
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false })
const version = value => typeof value === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(value) ? value : undefined

function local(spec) {
  if (spec.startsWith('file:')) {
    try { spec = fileURLToPath(spec) } catch { return }
  }
  if (!path.isAbsolute(spec) || /[\0\r\n]/.test(spec)) return
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(spec) || /[:*?"<>|]/.test(spec.slice(2)))) return
  return path.resolve(spec)
}

// The unrelated screen magnifier also ships magpie.exe. The desktop gateway
// installs a companion CLI in the same directory. Never run either of them.
function desktop(files) {
  for (const file of files) {
    const exe = local(file)
    if (!exe || path.basename(exe).toLowerCase() !== 'magpie.exe') continue
    try {
      if (stat(exe)?.isFile() && stat(path.join(path.dirname(exe), 'magpie.com'))?.isFile()) return exe
    } catch (error) {
      if (!['EACCES', 'EPERM', 'ENOTDIR', 'UNKNOWN'].includes(error.code)) throw error
    }
  }
  return null
}

async function discover(home) {
  const standard = path.join(home, 'AppData/Local/Programs/magpie/magpie.exe')
  if (process.platform !== 'win32' || !same(home, homedir())) return desktop([standard])
  const env = process.env
  const installed = desktop([standard, path.join(env.LOCALAPPDATA || '', 'Programs/magpie/magpie.exe'),
    path.join(env.ProgramFiles || '', 'magpie/magpie.exe')])
  if (installed || !local(env.SystemRoot || '')) return installed
  const shell = path.join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const script = String.raw`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
    foreach ($p in [Diagnostics.Process]::GetProcessesByName('magpie')) { $p.MainModule.FileName }
    foreach ($hive in 'HKCU:\SOFTWARE','HKLM:\SOFTWARE','HKLM:\SOFTWARE\WOW6432Node') {
      Get-ItemProperty "$hive\Microsoft\Windows\CurrentVersion\Uninstall\*" -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -eq 'Magpie' } | ForEach-Object {
          if ($_.InstallLocation) { [IO.Path]::Combine($_.InstallLocation,'magpie.exe') }
          if ($_.DisplayIcon) { ($_.DisplayIcon -replace ',\d+$','').Trim('"') }
        }
    }`
  const output = await new Promise(resolve => execFile(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, cwd: path.dirname(shell), timeout: 2500, maxBuffer: 65536 }, (_, stdout) => resolve(stdout)))
  return desktop(output.split(/\r?\n/))
}

function configuration(text) {
  if (text === undefined) return { plugins: [] }
  const error = 'Magpie 的 plugins.json 格式无效，请修复或恢复备份后重试。'
  let data
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { throw Error(error) }
  if (!record(data)) throw Error(error)
  if (!Object.hasOwn(data, 'plugins')) data.plugins = []
  if (!Array.isArray(data.plugins) || data.plugins.some(p => !record(p) || typeof p.spec !== 'string' || !p.spec.trim())) throw Error(error)
  return data
}

function adapter(source) {
  return /\bid\s*:\s*['"]revar_forge['"]/.test(source) && source.includes('providers.magpie.models') && source.includes('modelRoles.default')
}

function source(storage) {
  const template = fs.readFileSync(path.join(__dirname, 'magpie-agent.mjs'), 'utf8')
  const marker = "'__FORGE_AGENT_DIR__'"
  if (!template.includes(marker) || !adapter(template)) throw Error('Forge Agent 适配器不完整，请修复或更新 Forge 后重试。')
  const dir = path.join(storage, agentHome).split(path.sep).join('/')
  return template.replace(marker, () => JSON.stringify(dir))
}

// Magpie owns the registrations. Never import an entry point or profile, even
// for a directory created by an older Forge installation.
function identify(row, storage) {
  const file = local(row.spec)
  const name = file ? path.basename(file).toLowerCase() : row.spec.toLowerCase().split('@')[0]
  const single = name === packages[0].entry
  let pkg = single ? packages[0] : packages.find(p => name === p.name)
  const invalid = (row.options != null && !record(row.options)) || (row.off != null && typeof row.off !== 'boolean')
  const result = (status, value) => pkg && { key: pkg.key, status: invalid ? 'conflict' : status, path: file, version: version(value) }
  if (!file) return result('conflict')
  try {
    let info
    if (single) {
      const dir = path.dirname(file)
      const release = same(path.dirname(dir), path.join(storage, pluginDir)) &&
        version(/^v(.+)-[a-z0-9]{6}$/i.exec(path.basename(dir))?.[1])
      const text = readText(rootPath(dir), path.basename(file))
      if (!text) return result('broken')
      if (!adapter(text) || !text.includes('/' + agentHome)) return result(release ? 'broken' : 'conflict')
      const item = result(row.off ? 'disabled' : 'current', release)
      item.managed = !invalid && release === agentVersion && text === source(storage)
      return item
    } else {
      if (!stat(file)?.isDirectory()) return result('broken')
      const raw = readText(rootPath(file), 'package.json')
      if (!raw) return result('broken')
      info = JSON.parse(raw)
      pkg ||= packages.find(p => info?.name === p.name)
      if (!pkg) return
      if (info?.name !== pkg.name || info.main !== './initialize.mjs' || info.magpie?.[pkg.field] !== './' + pkg.entry) return result('conflict')
      for (const entry of ['initialize.mjs', pkg.entry]) {
        const script = stat(path.join(file, entry))
        if (!script?.isFile() || !script.size) return result('broken', info.version)
      }
    }
    return result(row.off ? 'disabled' : 'current', info?.version)
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ProfileError ||
        ['EACCES', 'EPERM', 'UNKNOWN', 'ENOTDIR', 'ENAMETOOLONG', 'ENOENT', 'ELOOP'].includes(error.code)) return result('broken')
    throw error
  }
}

// Publish a fresh local agent before switching the registration. Old scripts
// stay intact for Magpie processes still using them and for backup restores.
function install(home, storage, view, before, data, index) {
  if (!view.found) throw Error('未检测到 Magpie，请先安装并启动一次 Magpie。')
  if (view.agent.status === 'conflict') throw Error('无法唯一确认 Forge Agent。请在 Magpie 插件管理中检查同名、重复登记或无效选项。')
  if (view.agent.managed) return
  const script = source(storage)
  const row = data.plugins[index] || { addedAt: new Date().toISOString() }
  const options = { flag: 'wx', mode: 0o600 }
  let base, temp, backup, published = false
  try {
    const agentDir = directory(storage, agentHome, true)
    for (const name of ['config.yml', 'models.yml']) {
      const info = stat(path.join(agentDir, name))
      if (info && (!info.isFile() || info.nlink !== 1)) throw Error(`请检查 Forge 的 ${name}，不能使用链接或目录。`)
    }
    const parent = directory(storage, pluginDir, true)
    base = fs.mkdtempSync(path.join(parent, `v${agentVersion}-`))
    row.spec = path.join(base, packages[0].entry)
    if (row.options && Object.hasOwn(row.options, 'forgeRoot')) row.options.forgeRoot = storage
    if (index < 0) data.plugins.push(row)
    const text = JSON.stringify(data, null, 2) + '\n'
    if (Buffer.byteLength(text) > configLimit) throw Error('Magpie 插件配置超过 4 MiB，请精简 plugins.json 后重试。')
    fs.writeFileSync(row.spec, script, options)
    const dir = directory(home, settings, true)
    const id = randomUUID()
    temp = path.join(dir, `.forge-${id}.tmp`)
    fs.writeFileSync(temp, text, options)
    if (before !== undefined) {
      backup = view.config + `.forge-${id}.bak`
      fs.writeFileSync(backup, before, options)
    }
    if (readText(home, configFile, configLimit) !== before) throw Error('Magpie 插件配置刚被修改，请刷新后重试。')
    if (backup) fs.renameSync(temp, view.config)
    else fs.linkSync(temp, view.config)
    published = true
    view.changed = true
    view.backup = backup
    view.agent = { key: 'agent', status: row.off ? 'disabled' : 'current', path: row.spec, version: agentVersion, managed: true }
  } catch (error) {
    if (['EBUSY', 'EACCES', 'EROFS', 'EPERM'].includes(error.code)) throw Error('请完全退出 Magpie，并检查用户配置和 Forge 数据目录的写入权限后重试。')
    if (error.code === 'ENOSPC') throw Error('磁盘空间不足，请清理空间后重新安装 Forge Agent。')
    throw error
  } finally {
    if (temp) fs.rmSync(temp, { force: true })
    if (!published) {
      if (backup) fs.rmSync(backup, { force: true })
      if (base) fs.rmSync(base, { recursive: true, force: true })
    }
  }
}

module.exports = async function magpieSetup({ storage, action, home }, discoverDesktop = discover) {
  if (['installCompat', 'installBoth'].includes(action)) throw Error('Forge 已内置模型兼容功能。外部插件请在 Magpie 中安装或管理插件。')
  if (action !== 'status' && action !== 'installAgent') throw Error('未知的 Magpie 插件操作。')
  if (![storage, home].every(v => typeof v === 'string' && local(v))) throw Error('请使用本地绝对路径。')
  home = rootPath(home)
  storage = rootPath(storage)
  // Keep the read/modify/write sequence synchronous after desktop discovery.
  const exe = await discoverDesktop(home)
  const config = path.join(home, configFile)
  const agentDir = path.join(storage, agentHome)
  const view = { found: !!exe || !!directory(home, settings), exe, config, agentDir, changed: false }
  const before = readText(home, configFile, configLimit)
  const data = configuration(before)
  const candidates = data.plugins.map(row => identify(row, storage))
  for (const { key } of packages) {
    const matches = candidates.filter(item => item?.key === key)
    view[key] = matches.length > 1 ? { status: 'conflict' } : matches[0] || { status: 'missing' }
  }
  view.agent.managed ??= false
  if (action === 'installAgent') install(home, storage, view, before, data, candidates.findIndex(item => item?.key === 'agent'))
  return view
}
