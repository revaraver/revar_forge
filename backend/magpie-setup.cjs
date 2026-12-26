'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { homedir } = require('node:os')
const { fileURLToPath } = require('node:url')
const { execFile } = require('node:child_process')
const { rootPath, directory, readText } = require('./profile-storage.cjs')
const { ProfileError, record } = require('./profile-policy.cjs')

const packages = [
  { key: 'agent', name: 'forge-adapter', field: 'agent', entry: 'forge.agent.mjs' },
  { key: 'compat', name: 'magpie-model-compat', field: 'middleware', entry: 'index.mjs' }
]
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

function registrations(text) {
  if (text === undefined) return []
  const error = 'Magpie 的 plugins.json 格式无效，请修复或恢复备份后重试。'
  let data
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { throw Error(error) }
  if (!record(data)) throw Error(error)
  if (!Object.hasOwn(data, 'plugins')) return []
  if (!Array.isArray(data.plugins) || data.plugins.some(p => !record(p) || typeof p.spec !== 'string' || !p.spec.trim())) throw Error(error)
  return data.plugins
}

function adapter(source) {
  return /\bid\s*:\s*['"]revar_forge['"]/.test(source) && source.includes('providers.magpie.models') && source.includes('modelRoles.default')
}

// Magpie owns the registrations. Never import an entry point or profile, even
// for a directory created by an older Forge installation.
function identify(row) {
  const file = local(row.spec)
  const name = file ? path.basename(file).toLowerCase() : row.spec.toLowerCase().split('@')[0]
  const single = name === 'forge.agent.mjs'
  let pkg = single ? packages[0] : packages.find(p => name === p.name)
  const result = (status, value) => pkg && { key: pkg.key, status, path: file, version: version(value) }
  if (!file) return result('conflict')
  try {
    let info
    if (single) {
      const text = readText(rootPath(path.dirname(file)), path.basename(file))
      if (!text) return result('broken')
      if (!adapter(text) || !text.includes('/home/.omp/agent')) return result('conflict')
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
    if ((row.options != null && !record(row.options)) || (row.off != null && typeof row.off !== 'boolean')) return result('conflict')
    return result(row.off ? 'disabled' : 'current', info?.version)
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ProfileError ||
        ['EACCES', 'EPERM', 'UNKNOWN', 'ENOTDIR', 'ENAMETOOLONG', 'ENOENT', 'ELOOP'].includes(error.code)) return result('broken')
    throw error
  }
}

module.exports = async function magpieSetup({ storage, action, home }, discoverDesktop = discover) {
  if (['installAgent', 'installCompat', 'installBoth'].includes(action)) throw Error('Forge 不再随附 Magpie 插件。请在 Magpie 中安装或管理插件。')
  if (action !== 'status') throw Error('未知的 Magpie 插件操作。')
  if (![storage, home].every(v => typeof v === 'string' && local(v))) throw Error('请使用本地绝对路径。')
  home = rootPath(home)
  const agentDir = path.join(rootPath(storage), 'home/.omp/agent')
  const exe = await discoverDesktop(home)
  const config = path.join(home, configFile)
  const view = { found: !!exe || !!directory(home, settings), exe, config, agentDir }
  const candidates = registrations(readText(home, configFile, configLimit)).map(identify)
  for (const { key } of packages) {
    const matches = candidates.filter(item => item?.key === key)
    view[key] = matches.length > 1 ? { status: 'conflict' } : matches[0] || { status: 'missing' }
  }
  return view
}
