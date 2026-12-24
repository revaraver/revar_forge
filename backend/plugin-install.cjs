'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { inspect, pluginRoots } = require('./plugin-catalog.cjs')

function inspectSource(dir, dataDir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw Error('请选择包含 plugin.json 的本地文件夹')
  const entry = inspect(path.resolve(dir), 'import')
  if (entry.invalid) throw Error(entry.diagnostics.join(' · '))
  const target = path.join(pluginRoots(dataDir).installed, entry.id)
  return { id: entry.id, path: entry.path, title: entry.title, target, exists: fs.existsSync(target) }
}

function contains(root, dir) {
  const relative = path.relative(root, dir)
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}

// Stage in a hidden directory ignored by discovery. Publish only a complete, validated tree.
async function installCopy(dir, dataDir) {
  const source = inspectSource(dir, dataDir)
  const { id, target } = source
  if (id.startsWith('.')) throw Error('安装目录名称不能以点开头')
  if (source.exists) throw Error(`已安装 ${id}，未覆盖现有文件`)
  const from = await fs.promises.realpath(source.path)
  const root = path.dirname(target)
  await fs.promises.mkdir(root, { recursive: true })
  if (contains(from, await fs.promises.realpath(root))) {
    throw Error('源目录不能包含安装目录')
  }
  const stage = await fs.promises.mkdtemp(path.join(root, '.install-'))
  try {
    const copy = path.join(stage, id)
    await fs.promises.cp(from, copy, { recursive: true, force: false, errorOnExist: true,
      async filter(file) {
        if (file !== from && path.basename(file) === '.git') return false
        const stat = await fs.promises.lstat(file)
        if (!stat.isDirectory() && !stat.isFile()) throw Error(`不能独立复制链接或特殊文件：${path.relative(from, file)}`)
        return true
      },
    })
    const check = inspect(copy, 'installed')
    if (check.invalid) throw Error(check.diagnostics.join(' · '))
    if (fs.existsSync(target)) throw Error(`已安装 ${id}，未覆盖现有文件`)
    await fs.promises.rename(copy, target)
    return { id, path: target, title: check.title }
  } finally {
    await fs.promises.rm(stage, { recursive: true, force: true })
  }
}

function checkedDirectory(dir, expected) {
  const stat = fs.lstatSync(dir, { bigint: true })
  if (!stat.isDirectory()) throw Error('安装路径必须是实际目录，不能是链接')
  const real = fs.realpathSync.native(dir)
  if (path.relative(dir, real) || path.basename(real) !== path.basename(dir)) {
    throw Error('安装路径不能包含链接或路径别名')
  }
  if (expected && (stat.dev !== expected.dev || stat.ino !== expected.ino)) {
    throw Error(`安装副本已变化，未删除：${dir}`)
  }
  return stat
}

// Check before inspect(), which would otherwise follow links to manifests and resources.
async function checkCopyTree(dir, device) {
  for (const name of await fs.promises.readdir(dir)) {
    const file = path.join(dir, name)
    const stat = await fs.promises.lstat(file, { bigint: true })
    if (stat.dev !== device || !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1n))) {
      throw Error(`安装副本包含链接、挂载点或特殊文件，不能删除：${file}`)
    }
    if (stat.isDirectory()) await checkCopyTree(file, device)
  }
}

// Keep the configured path pinned. Discovery must not inherit grants at a different source.
async function uninstallCopy(dir, dataDir, inUse) {
  for (const p of [dir, dataDir]) {
    if (typeof p !== 'string' || !path.isAbsolute(p) || (process.platform === 'win32' && path.parse(p).root.length === 1) ||
        p.includes('\0') || p.split(/[\\/]/).some(part => part === '.' || part === '..')) {
      throw Error('卸载插件需要明确的绝对路径')
    }
  }
  const { installed, forge } = pluginRoots(path.resolve(dataDir))
  const target = path.resolve(dir)
  const id = path.basename(target)
  if (path.dirname(target) !== installed || contains(forge, installed) || id.startsWith('.') ||
      (process.platform === 'win32' && /:|[. ]$/.test(id))) {
    throw Error('只能卸载 Forge 安装目录下的直接插件副本')
  }

  const root = checkedDirectory(installed)
  const copy = checkedDirectory(target)
  if (root.dev !== copy.dev) throw Error('不能删除挂载到安装目录的插件')
  await checkCopyTree(target, root.dev)
  checkedDirectory(installed, root)
  checkedDirectory(target, copy)
  const entry = inspect(target, 'installed')
  if (entry.invalid) throw Error(entry.diagnostics.join(' · '))

  // Detach the checked directory atomically. A concurrent reinstall at the same
  // path must never become the target of recursive deletion.
  if (inUse?.(target)) throw Error('仍有会话进程使用此插件，请在任务结束后释放对应会话再卸载')
  const staged = path.join(installed, `.uninstall-${randomUUID()}`)
  fs.renameSync(target, staged)
  checkedDirectory(staged, copy)
  await fs.promises.rm(staged, { recursive: true, maxRetries: 3 })
  return { id, path: target, title: entry.title }
}

module.exports = { inspectSource, installCopy, uninstallCopy }
