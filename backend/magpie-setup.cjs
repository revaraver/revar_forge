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
const actions = { status: [], installAgent: ['agent'], installCompat: ['compat'], installBoth: ['agent', 'compat'] }
const common = ['initialize.mjs', 'configure.mjs', 'locate.mjs', 'rescan.mjs', 'picker.ps1', '选择 Forge 目录.cmd', 'LICENSE']
const managed = 'magpie-plugins'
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

function parse(text, message) {
  try { return JSON.parse(text.replace(/^\uFEFF/, '')) } catch { throw Error(message) }
}

function configuration(text) {
  if (text === undefined) return { plugins: [] }
  const error = 'Magpie 的 plugins.json 格式无效，请修复或恢复备份后重试。'
  const data = parse(text, error)
  if (!record(data)) throw Error(error)
  if (!Object.hasOwn(data, 'plugins')) data.plugins = []
  if (!Array.isArray(data.plugins) || data.plugins.some(p => !record(p) || typeof p.spec !== 'string' || !p.spec.trim())) throw Error(error)
  return data
}

function matches(pkg, info) {
  return info?.name === pkg.name && info.main === './initialize.mjs' && info.magpie?.[pkg.field] === './' + pkg.entry
}

function bundled(root, pkg) {
  const dir = directory(root, 'resources/magpie/' + pkg.name)
  const error = `Forge 内置的 ${pkg.name} 不完整，请修复或更新 Forge 后重试。`
  const manifest = dir && readText(dir, 'package.json')
  const info = manifest && parse(manifest, error)
  if (!matches(pkg, info) || !version(info.version)) throw Error(error)
  const files = { 'package.json': manifest }
  function contents() {
    if (files[pkg.entry]) return files
    if (readText(dir, 'profile.mjs')?.trim() !== 'export default {}') throw Error(error)
    for (const name of [...common, pkg.entry]) {
      files[name] = readText(dir, name)
      if (!files[name]) throw Error(error)
    }
    return files
  }
  return { ...pkg, contents, bundledVersion: info.version }
}

// Match the portable plugin's own initializer. Magpie can inspect the agent
// before Bun initializes it, so the first profile must already be usable.
function profile(pkg, storage, agentDir) {
  const value = { option: storage }
  if (pkg.key === 'agent') value.dir = agentDir.split(path.sep).join('/')
  else {
    const text = readText(storage, 'magpie-model-compat.json', 65536)
    if (text !== undefined) {
      const error = '请检查 Forge 数据目录的 magpie-model-compat.json，aliases 应从「供应商/模型」映射到模型名。'
      const aliases = parse(text, error)?.aliases
      if (!record(aliases) || Object.entries(aliases).some(([key, model]) =>
        !/^[^/\s]+\/\S+$/.test(key) || typeof model !== 'string' || !/^\S+$/.test(model))) throw Error(error)
      value.aliases = aliases
    }
  }
  return 'export default ' + JSON.stringify(value) + '\n'
}

function adapter(source) {
  return /\bid\s*:\s*['"]revar_forge['"]/.test(source) && source.includes('providers.magpie.models') && source.includes('modelRoles.default')
}

// Only read metadata and text. Neither an installed package nor its profile
// is a trusted module. A name alone can signal a collision, never ownership.
function identify(row, storage) {
  const file = local(row.spec)
  const name = file ? path.basename(file).toLowerCase() : row.spec.toLowerCase().split('@')[0]
  const single = name === 'forge.agent.mjs'
  let pkg = single ? packages[0] : packages.find(p => name === p.name)
  const conflict = () => pkg && { key: pkg.key, row, conflict: true }
  if (!file) return conflict()
  try {
    if (single) {
      const text = readText(rootPath(path.dirname(file)), path.basename(file))
      if (!text || !adapter(text) || !text.includes('/home/.omp/agent')) return conflict()
      return { key: pkg.key, row, file }
    }
    const base = path.dirname(file)
    const owned = pkg && same(path.dirname(base), path.join(storage, managed)) && /^v[\w.+-]+-[a-z0-9]{6}$/i.test(path.basename(base))
    if (owned) {
      const raw = readText(storage, path.relative(storage, file).split(path.sep).join('/') + '/package.json')
      let info
      if (raw) {
        try { info = JSON.parse(raw) } catch { /* An interrupted or damaged installation can be replaced. */ }
        if (info?.name && info.name !== pkg.name) return conflict()
      }
      return { key: pkg.key, row, file, owned: true, version: version(info?.version) }
    }
    if (!stat(file)?.isDirectory()) return conflict()
    const dir = rootPath(file)
    const raw = readText(dir, 'package.json')
    if (!raw) return conflict()
    const info = JSON.parse(raw)
    pkg ||= packages.find(p => info?.name === p.name)
    if (!pkg) return
    if (!matches(pkg, info)) return conflict()
    const source = readText(dir, pkg.entry)
    if (!source || !(pkg.key === 'agent' ? adapter(source) :
      source.includes('function onProvider(') && source.includes('needsLeadingInstructions') && source.includes('moveInstructions'))) return conflict()
    return { key: pkg.key, row, file, version: version(info.version) }
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ProfileError ||
        ['EACCES', 'EPERM', 'UNKNOWN', 'ENOTDIR', 'ENAMETOOLONG', 'ENOENT', 'ELOOP'].includes(error.code)) return conflict()
    throw error
  }
}

function inspect(pkg, candidates, storage, agentDir) {
  const { key, bundledVersion } = pkg
  const matches = candidates.filter(item => item?.key === key)
  if (!matches.length) return { status: 'missing', bundledVersion }
  const { row, file, owned, version, conflict } = matches[0]
  if (matches.length !== 1 || conflict || (row.options != null && !record(row.options)) ||
      (row.off != null && typeof row.off !== 'boolean')) return { status: 'conflict', bundledVersion }
  pkg.row = row
  let status = 'legacy'
  if (owned) {
    status = 'outdated'
    if (version === bundledVersion && row.options?.forgeRoot === storage) {
      const dir = rootPath(file)
      const files = pkg.contents()
      if (Object.entries(files).every(([name, text]) => readText(dir, name) === text)) {
        // A broken optional alias file should not prevent installing the agent.
        try { pkg.profile = profile(pkg, storage, agentDir) } catch (error) { pkg.profileError = error }
        if (!pkg.profileError && readText(dir, 'profile.mjs') === pkg.profile) status = 'current'
      }
    }
  }
  pkg.ready = status === 'current'
  return { status: row.off ? 'disabled' : status, path: file, version, bundledVersion }
}

function save(home, before, data, created) {
  const text = JSON.stringify(data, null, 2) + '\n'
  if (Buffer.byteLength(text) > configLimit) throw Error('Magpie 插件配置超过 4 MiB，请精简 plugins.json 后重试。')
  const dir = directory(home, settings, true)
  const file = path.join(dir, 'plugins.json')
  const id = randomUUID()
  const temp = path.join(dir, `.forge-${id}.tmp`)
  const backup = before === undefined ? undefined : file + `.forge-${Date.now()}-${id}.bak`
  const options = { flag: 'wx', mode: 0o600 }
  try {
    fs.writeFileSync(temp, text, options)
    if (backup) fs.writeFileSync(backup, before, options)
    if (readText(home, configFile, configLimit) !== before) throw Error('Magpie 插件配置刚被修改，请刷新后重试。')
    if (backup) fs.renameSync(temp, file)
    else fs.linkSync(temp, file)
    created.length = 0 // Once published, the config owns these directories even if temp cleanup fails.
    return backup
  } finally { fs.rmSync(temp, { force: true }) }
}

function install(home, storage, view, data, before, changes) {
  if (!view.found) throw Error('未检测到 Magpie，请先安装并启动一次 Magpie。')
  for (const pkg of changes) {
    if (view[pkg.key].status === 'conflict') throw Error(`无法唯一确认 ${pkg.name}。请在 Magpie 插件管理中核对同名或重复的登记后重试。`)
    if (pkg.profileError) throw pkg.profileError
    if (!pkg.ready) pkg.contents()['profile.mjs'] = pkg.profile ?? profile(pkg, storage, view.agentDir)
  }
  if (changes.some(p => p.key === 'agent')) {
    if (!directory(storage, 'home/.omp/agent')) throw Error('请先启动独立版 Forge，完成独立模型目录的初始化。')
    for (const name of ['config.yml', 'models.yml']) {
      const info = stat(path.join(view.agentDir, name))
      if (info && (!info.isFile() || info.nlink !== 1)) throw Error(`请检查独立模型目录中的 ${name}，不能使用链接或目录。`)
    }
  }
  // Publish both new directories with one config change. Older registrations
  // and their files remain usable if the user restores the byte-for-byte backup.
  const created = []
  try {
    for (const pkg of changes) {
      const row = pkg.row || { addedAt: new Date().toISOString() }
      if (!pkg.ready) {
        const parent = directory(storage, managed, true)
        const base = fs.mkdtempSync(path.join(parent, `v${pkg.bundledVersion}-`))
        created.push(base)
        row.spec = directory(base, pkg.name, true)
        for (const [name, text] of Object.entries(pkg.contents())) {
          fs.writeFileSync(path.join(row.spec, name), text, { flag: 'wx', mode: 0o600 })
        }
        row.options = { ...row.options, forgeRoot: storage }
      }
      delete row.off
      if (!pkg.row) data.plugins.push(row)
      view[pkg.key] = { status: 'current', path: row.spec, version: pkg.bundledVersion, bundledVersion: pkg.bundledVersion }
    }
    view.backup = save(home, before, data, created)
  } catch (error) {
    for (const dir of created) fs.rmSync(dir, { recursive: true, force: true })
    if (['EBUSY', 'EACCES', 'EROFS', 'EPERM'].includes(error.code)) throw Error('请完全退出 Magpie，并检查用户配置和 Forge 数据目录的写入权限后重试。')
    if (error.code === 'ENOSPC') throw Error('磁盘空间不足，请清理空间后重新安装 Magpie 插件。')
    throw error
  }
  view.changed = true
  view.message = '已写入插件配置。请在 Magpie 中重新加载插件，或完全退出后重新打开 Magpie，再到 Agents 确认 revar_forge 的模型选择。'
}

module.exports = async function magpieSetup({ root, storage, action, home }, discoverDesktop = discover) {
  if (typeof action !== 'string' || !Object.hasOwn(actions, action)) throw Error('未知的 Magpie 插件操作。')
  if (![root, storage, home].every(v => typeof v === 'string' && local(v)) || /\$/.test(storage)) throw Error('请使用本地绝对路径，Forge 数据目录不能包含 $。')
  home = rootPath(home)
  root = rootPath(root)
  storage = rootPath(storage)
  // Discovery is the only asynchronous step. Concurrent calls in the desktop
  // process always read the latest configuration before making a change.
  const exe = await discoverDesktop(home)
  const config = path.join(home, configFile)
  const agentDir = path.join(storage, 'home/.omp/agent')
  const view = { found: !!exe || !!directory(home, settings), exe, config, agentDir, changed: false }
  const before = readText(home, configFile, configLimit)
  const data = configuration(before)
  const candidates = data.plugins.map(row => identify(row, storage))
  const items = packages.map(pkg => bundled(root, pkg))
  for (const pkg of items) view[pkg.key] = inspect(pkg, candidates, storage, agentDir)
  const changes = items.filter(pkg => actions[action].includes(pkg.key) && view[pkg.key].status !== 'current')
  if (changes.length) install(home, storage, view, data, before, changes)
  else if (action !== 'status') view.message = '所选插件已启用，版本和目标目录均为最新。'
  return view
}
