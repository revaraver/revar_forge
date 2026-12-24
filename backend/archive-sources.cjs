'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { validId } = require('../plugins/conversation-memo/archive.cjs')

// These are optional sources. A missing or inaccessible marker must not block startup.
function file(name) {
  try { return fs.statSync(name, {throwIfNoEntry:false})?.isFile() === true }
  catch { return false }
}

function someEntry(dir, matches) {
  let entries
  try {
    entries = fs.opendirSync(dir)
    for (let entry; (entry = entries.readSync());) if (matches(entry)) return true
    return false
  } catch { return false }
  finally { entries?.closeSync() }
}

function localAppData(env, home) {
  return env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
}

function hermesHome(env = process.env, home = os.homedir()) {
  const override = env.HERMES_HOME?.trim()
  if (override) {
    const expanded = override.replace(/%([^%]+)%|\$\{([^}]+)\}|\$(\w+)/g,
      (full, win, braced, key) => env[win || braced || key] ?? full)
    return path.resolve(expanded.replace(/^~(?=[\\/]|$)/, () => home))
  }
  if (env.HERMES_DESKTOP_USER_DATA_DIR) return path.resolve(env.HERMES_DESKTOP_USER_DATA_DIR, 'hermes-home')
  const suffix = env.HERMES_DATA_DIR_SUFFIX || ''
  const local = path.resolve(localAppData(env, home), 'hermes' + suffix)
  const dot = path.resolve(home, '.hermes' + suffix)
  const [primary, alternate] = process.platform === 'win32' || env.LOCALAPPDATA ? [local, dot] : [dot, local]
  return !file(path.join(primary, 'state.db')) && file(path.join(alternate, 'state.db')) ? alternate : primary
}

function legacyJournals(agent) {
  const root = path.join(agent, 'sessions')
  // Match the read-only index's two-level layout and exclusion of redirected roots.
  try { if (path.relative(root, fs.realpathSync.native(root))) return false }
  catch { return false }
  return someEntry(root, project => project.isDirectory() && someEntry(path.join(root, project.name),
    entry => entry.isFile() && entry.name.endsWith('.jsonl')))
}

function agyHistory(root) {
  if (file(path.join(root, 'conversation_summaries.db'))) return true
  if (someEntry(path.join(root, 'conversations'), entry => entry.isFile() &&
    /\.(db|pb)$/.test(entry.name) && validId('agy:' + path.parse(entry.name).name))) return true
  const brain = path.join(root, 'brain')
  return someEntry(brain, entry => {
    if (!entry.isDirectory() || !validId('agy:' + entry.name)) return false
    const dir = path.join(brain, entry.name)
    return file(path.join(dir, 'memo.json')) || someEntry(path.join(dir, 'memo_files'), item => item.isFile())
  })
}

function detectArchiveSources({legacyAgent, env = process.env, home = os.homedir()} = {}) {
  const local = localAppData(env, home)
  const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming')
  const agy = env.FORGE_AGY_ARCHIVE || path.join(home, '.gemini', 'antigravity')
  const hermes = hermesHome(env, home)
  const config = env.FORGE_CONFIG_ROOT || (env.FORGE_PRIVATE_ROOT && path.join(env.FORGE_PRIVATE_ROOT, 'home', '.omp'))
  const external = legacyAgent && path.isAbsolute(legacyAgent) && (!config || path.relative(path.join(config, 'agent'), legacyAgent))

  // Probe exact launchers only. Empty/relative PATH entries would search the working directory.
  const bins = new Set([path.join(home, '.local', 'bin')])
  for (const item of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    const dir = item.trim().replace(/^"(.*)"$/, '$1')
    if (path.isAbsolute(dir) && !/^[\\/]{2}/.test(dir)) bins.add(dir)
  }
  function installed(name, ...extra) {
    const names = [name + '.exe', name + '.cmd', name + '.bat']
    if (process.platform !== 'win32') names.push(name)
    const hasLauncher = dir => names.some(exe => file(path.join(dir, exe)))
    if (extra.some(hasLauncher)) return true
    for (const dir of bins) if (hasLauncher(dir)) return true
    return false
  }
  const programs = [path.join(local, 'Programs'), env.ProgramFiles].filter(Boolean)
  return {
    'omp-legacy': Boolean(external && (legacyJournals(legacyAgent) || installed('omp',
      path.join(local, 'omp'), path.join(home, '.bun', 'bin'), path.join(roaming, 'npm')))),
    agy: agyHistory(agy) || programs.some(dir => ['Antigravity', 'Antigravity IDE'].some(name =>
      file(path.join(dir, name, name + '.exe')))) || installed('agy', path.join(agy, 'bin')) || installed('antigravity'),
    hermes: file(path.join(hermes, 'state.db')) || file(path.join(hermes, 'hermes-agent', 'hermes_cli', 'main.py')) ||
      installed('hermes', path.join(hermes, 'bin'), path.join(hermes, 'venv', 'Scripts')),
  }
}

module.exports = {detectArchiveSources, hermesHome}
