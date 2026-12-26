import { spawnSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const windows = process.platform === 'win32'
const dataName = 'revar_forge-data'
const exeName = 'revar_forge.exe'
const hint = '请先启动目标 Forge 一次，再双击“选择 Forge 目录.cmd”指定位置。'
const key = value => windows ? value.toLowerCase() : value
const unquote = value => value.trim().replace(/^"(.*)"$/, '$1')

function absolute(value) {
  if (!value || !isAbsolute(value) || /[\0\r\n]/.test(value)) return
  // Drive-relative, device and network paths must not trigger a search.
  if (windows && !/^[a-z]:[\\/]/i.test(value)) return
  const path = resolve(value)
  // Win32 can normalize a trailing dot or space after the boundary check.
  if (windows && /[. ](?:\\|$)/.test(path)) return
  return path
}

function metadata(read) {
  try { return read() } catch (error) {
    // libuv reports inaccessible mount points in unrelated PATH entries as UNKNOWN.
    if (windows && error.code === 'UNKNOWN') return null
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'EINVAL', 'ENAMETOOLONG'].includes(error.code)) throw error
    return null
  }
}

const stat = file => metadata(() => lstatSync(file, { throwIfNoEntry: false }))
const file = (dir, name) => dir && stat(join(dir, name))?.isFile()
const entries = dir => metadata(() => readdirSync(dir, { withFileTypes: true })) || []

// Check every link *before* following it in a sandbox. A final realpath check
// alone would already have touched the target of an escaped junction.
export function directories(sandbox) {
  const root = absolute(sandbox)
  if (sandbox && !root) throw Error('测试沙盒路径无效。' + hint)
  const cache = new Map()
  return function directory(input) {
    const path = absolute(input)
    if (!path) return
    if (cache.has(path)) return cache.get(path)
    cache.set(path, null) // A cyclic link is not a usable installation.
    let actual
    let current = path
    if (root) {
      const part = relative(root, path)
      if (isAbsolute(part) || part === '..' || part.startsWith('..' + sep)) return
      if (part) {
        const parent = directory(dirname(path))
        if (!parent) return
        current = join(parent, basename(path))
      }
    }
    // On Windows the junction itself may be readable even when following it
    // with realpath/stat fails (libuv UNKNOWN -4094). Validate its target first.
    const info = stat(current)
    if (info?.isSymbolicLink() && current !== root) {
      const link = metadata(() => readlinkSync(current))
      if (link) actual = directory(isAbsolute(link) ? link : resolve(dirname(current), link))
    } else if (info?.isDirectory()) {
      actual = root ? current : metadata(() => realpathSync.native(current))
    }
    cache.set(path, actual)
    return actual
  }
}

// A normal file remains readable when Windows refuses to traverse commands/package.
export function registeredProgram(commands, directory) {
  if (!commands) return
  const marker = join(commands, 'registration.json')
  const info = stat(marker)
  if (!info?.isFile() || info.size > 65536) return
  const text = metadata(() => readFileSync(marker, 'utf8'))
  if (!text) return
  let record
  try { record = JSON.parse(text) } catch { return }
  if (record?.format === 'revar_forge/commands/1' && typeof record.root === 'string' &&
      Array.isArray(record.names) && record.names.some(name => name === 'rf' || name === 'fomp')) {
    return directory(record.root)
  }
}

// Forge itself rejects redirected home, .omp and agent directories.
function plain(dir, ...parts) {
  for (const part of parts) {
    dir = join(dir, part)
    if (!stat(dir)?.isDirectory()) return
  }
  return dir
}

function profile(dataDir, program) {
  const agentDir = plain(dataDir, 'home', '.omp', 'agent')
  if (!agentDir) return
  for (const name of ['config.yml', 'models.yml']) {
    const info = stat(join(agentDir, name))
    if (info !== undefined && (!info?.isFile() || info.nlink > 1)) return
  }
  const data = plain(dataDir, 'data')
  if (program || file(dataDir, 'forge.agent.mjs') || file(data, 'desktop-options.json') ||
      file(data, 'compaction.sha256') || file(data, 'bundled-omp.json') ||
      file(plain(agentDir, 'extensions'), 'forge-compaction.ts')) return agentDir
}

function runningForge() {
  if (!windows) return []
  const system = absolute(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows')
  if (!system) return []
  const shell = join(system, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const script = `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
    foreach ($p in [Diagnostics.Process]::GetProcessesByName('revar_forge')) {
      [Console]::WriteLine($p.MainModule.FileName)
    }`
  const result = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    cwd: dirname(shell), windowsHide: true, timeout: 1500, maxBuffer: 65536, encoding: 'utf8'
  })
  return result.status === 0 ? result.stdout.split(/\r?\n/) : []
}

export function locateForge({ manual = '', base = import.meta.dirname, env = process.env, processPaths } = {}) {
  const sandbox = process.env.MAGPIE_TEST_SANDBOX || env.MAGPIE_TEST_SANDBOX
  const directory = directories(sandbox)
  let found
  function consider(path, source, program) {
    const dataDir = directory(path)
    if (!dataDir || (found && key(found.dataDir) === key(dataDir))) return
    if (!program && key(basename(dataDir)) === dataName) program = directory(join(dirname(dataDir), 'revar_forge'))
    const standalone = file(program, exeName) && (file(program, 'fomp.cjs') || file(program, '.forge-standalone'))
    const agentDir = profile(dataDir, standalone)
    if (!agentDir) return
    if (found) throw Error('检测到多份 Forge 数据，无法自动确定要使用哪一份。' + hint)
    found = { agentDir, dataDir, source }
  }
  function fromProgram(path, source) {
    const program = directory(path)
    if (file(program, exeName)) consider(join(dirname(program), dataName), source, program)
  }
  function fromExe(path, source) {
    if (absolute(path) && key(basename(path)) === exeName) fromProgram(dirname(path), source)
  }
  function fromProfile(path, source) {
    if (key(basename(path)) === '.omp' && key(basename(dirname(path))) === 'home') {
      consider(dirname(dirname(path)), source)
    }
  }

  // Explicit selections are authoritative, including after a move. Never
  // silently fall back to somebody else's working installation.
  if (manual.trim()) {
    const path = absolute(unquote(manual))
    if (path && key(basename(path)) === exeName) fromExe(path, 'manual')
    else {
      const selected = directory(path)
      if (selected) {
        fromProgram(selected, 'manual')
        consider(selected, 'manual')
        consider(join(selected, dataName), 'manual')
        if (key(basename(selected)) === 'agent') fromProfile(dirname(selected), 'manual')
      }
    }
    if (!found) throw Error('指定的 Forge 目录无效或已移动。' + hint)
    return found
  }
  if (env.FORGE_PRIVATE_ROOT) {
    consider(unquote(env.FORGE_PRIVATE_ROOT), 'FORGE_PRIVATE_ROOT')
    if (!found) throw Error('FORGE_PRIVATE_ROOT 未指向有效的 Forge 数据根目录。' + hint)
    return found
  }

  for (const path of processPaths ?? (sandbox ? [] : runningForge())) fromExe(path, 'process')
  const home = env.USERPROFILE || (!sandbox && windows && homedir())
  const local = absolute(env.LOCALAPPDATA || (home && join(home, 'AppData/Local')))
  const forge = local && directory(join(local, 'revar_forge'))
  if (forge) {
    const commands = directory(join(forge, 'commands'))
    if (commands) {
      const installed = registeredProgram(commands, directory)
      if (installed) fromProgram(installed, 'commands')
      fromProgram(join(commands, 'package'), 'commands')
    }
  }
  for (const path of (env.PATH || env.Path || '').split(delimiter)) {
    const bin = directory(unquote(path))
    if (!file(bin, 'rf.cmd') && !file(bin, 'fomp.cmd')) continue
    fromProgram(bin, 'PATH')
    fromProgram(join(bin, 'package'), 'PATH')
  }
  if (forge) {
    for (const entry of entries(forge)) {
      if (!entry.isSymbolicLink() || !/^fomp-/i.test(entry.name)) continue
      const config = directory(join(forge, entry.name))
      if (config) fromProfile(config, 'junction')
    }
  }

  // The plugin may be under <app>/<unpacked plugins>/forge-adapter.
  // Probe only known names, without enumerating a user's folders or drive.
  let nearby = directory(base)
  for (let up = 0; nearby && up <= 3; up++) {
    consider(join(nearby, dataName), 'nearby')
    if (up <= 1) {
      consider(join(nearby, 'revar_forge', dataName), 'nearby')
      consider(join(nearby, 'revar_forge', 'revar_forge', dataName), 'nearby')
    }
    if (up === 3 || dirname(nearby) === nearby) break
    nearby = directory(dirname(nearby))
  }
  if (!found) throw Object.assign(Error('没有找到可用的 Forge 数据目录。' + hint), { code: 'FORGE_NOT_FOUND' })
  return found
}
