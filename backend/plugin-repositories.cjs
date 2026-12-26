'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { promisify } = require('node:util')
const execute = promisify(require('node:child_process').execFile)
const { digest, pluginManifest } = require('./plugin-catalog.cjs')
const { localConfig } = require('./plugin-paths.cjs')

const remote = source => source.startsWith('https://')
function normalize(value, dataDir, base = dataDir) {
  const source = typeof value === 'string' ? value.trim() : ''
  const github = /^https:\/\/github\.com\/([a-z\d-]+)\/([a-z\d._-]+)\/?$/i.exec(source)
  if (github) {
    const repo = github[2].replace(/\.git$/i, '')
    if (repo && repo !== '.' && repo !== '..' && !/\.git$/i.test(repo) && !/^(?:gh[pousr]_|github_pat_)/i.test(repo)) {
      return `https://github.com/${github[1]}/${repo}`.toLowerCase()
    }
  } else if (source && !/^[\\/]{2}|[\x00-\x1f<>"|?*]/.test(source) &&
      !(process.platform === 'win32' ? /^[\\/]|:/.test(source.replace(/^[a-z]:[\\/]/i, '')) : source.includes(':'))) {
    const relative = path.relative(dataDir, path.resolve(base, source))
    return relative.replaceAll(path.sep, '/') || '.'
  }
  throw Error('请填写本地路径或 https://github.com/所有者/仓库，地址中不能包含凭据、参数或令牌')
}

function readSources(file, dataDir) {
  let text
  try { text = fs.readFileSync(file, 'utf8') }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    const seed = localConfig().pluginRepositories
    if (seed === undefined) return []
    if (!Array.isArray(seed)) throw Error('forge.local.json 的 pluginRepositories 需要填写地址数组')
    const base = path.dirname(process.env.FORGE_PRIVATE_ROOT)
    return [...new Set(seed.map(value => normalize(value, dataDir, base)))]
  }
  let data
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')) }
  catch { throw Error('plugin-repositories.json 不是有效的 JSON') }
  if (!Array.isArray(data?.repositories)) throw Error('plugin-repositories.json 需要 repositories 地址数组')
  return [...new Set(data.repositories.map(value => normalize(value, dataDir)))]
}

function saveSources(file, repositories) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temp, JSON.stringify({ repositories }, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, file)
  } finally { fs.rmSync(temp, { force: true }) }
}

// Inspect only direct manifests. Full inspection probes MCP command paths and belongs to import.
function discover(root) {
  const plugins = []
  function scan(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const folder = path.join(dir, entry.name)
      if (dir === root && entry.name === 'plugins') scan(folder)
      if (!fs.lstatSync(path.join(folder, 'plugin.json'), { throwIfNoEntry: false })?.isFile()) continue
      const manifest = pluginManifest(folder, [])
      if (manifest) plugins.push({ id: entry.name, title: manifest.title, path: folder, version: manifest.version })
    }
  }
  scan(root)
  return plugins
}

async function checkout(source, target) {
  const cwd = path.dirname(target)
  const env = { ...process.env, GIT_ALLOW_PROTOCOL: 'https', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GH_PROMPT_DISABLED: '1' }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT']) delete env[key]
  const git = (...args) => execute('git', ['-c', `core.hooksPath=${path.join(cwd, 'no-hooks')}`, ...args],
    { cwd, env, windowsHide: true, timeout: 90000 })
  // Let the configured Git helpers and gh supply credentials without exposing them to Forge.
  await git('-c', 'credential.https://github.com.helper=!gh auth git-credential',
    'clone', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', '--no-checkout', '--template=', '--', source, target)
  // No hooks, submodules or user-defined filters selected by repository attributes.
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = path.join(cwd, 'no-config')
  await git('-C', target, 'checkout', '--quiet', '--no-recurse-submodules', '--detach', 'HEAD')
  await fs.promises.rm(path.join(target, '.git'), { recursive: true, force: true })
}

async function refreshCache(source, root, fetch) {
  const parent = path.dirname(root)
  await fs.promises.mkdir(parent, { recursive: true })
  const stage = await fs.promises.mkdtemp(path.join(parent, '.fetch-'))
  const target = path.join(stage, 'snapshot'), previous = stage + '.previous'
  try {
    await fetch(source, target)
    const replace = fs.existsSync(root)
    if (replace) fs.renameSync(root, previous)
    try { fs.renameSync(target, root) }
    catch (error) {
      if (replace) fs.renameSync(previous, root)
      throw error
    }
    if (replace) await fs.promises.rm(previous, { recursive: true, force: true })
  } finally { await fs.promises.rm(stage, { recursive: true, force: true }) }
}

module.exports = function pluginRepositories(dataDir, fetch = checkout) {
  const file = path.join(dataDir, 'plugin-repositories.json')
  let pending = Promise.resolve()
  async function run({ action, source }) {
    const sources = readSources(file, dataDir)
    if (action !== 'list') {
      if (!['add', 'remove', 'refresh'].includes(action)) throw Error('不支持的插件仓库操作')
      if (action !== 'refresh' || source !== undefined) {
        source = normalize(source, dataDir)
        const index = sources.findIndex(item => item === source ||
          (process.platform === 'win32' && item.toLowerCase() === source.toLowerCase()))
        if (index >= 0) source = sources[index]
        if (action === 'add' && index < 0) {
          sources.push(source)
          saveSources(file, sources)
        } else if (action === 'remove' && index >= 0) {
          sources.splice(index, 1)
          saveSources(file, sources)
        } else if (action === 'refresh' && index < 0) throw Error('未添加此插件仓库')
      }
    }
    const repositories = []
    for (const item of sources) {
      const local = !remote(item)
      const root = local ? path.resolve(dataDir, item) : path.join(dataDir, 'plugin-repositories', digest(item))
      const repo = { source: item, root, plugins: [] }
      if (!local && (action === 'add' || action === 'refresh') && (!source || source === item)) {
        try { await refreshCache(item, root, fetch) }
        catch { repo.error = '拉取失败，请检查 Git、网络和仓库读取权限，私有仓库需先登录 Git 或 gh。' }
      }
      try { repo.plugins = discover(root) }
      catch { repo.error ??= local ? '无法读取本地仓库目录' : '没有可用的本地缓存，请刷新仓库' }
      repositories.push(repo)
    }
    return { repositories }
  }
  return request => {
    if (request.action === 'list') return run(request)
    // A single daemon serves multiple windows. Serialize edits and network fetches.
    const result = pending.then(() => run(request))
    pending = result.catch(() => {})
    return result
  }
}
