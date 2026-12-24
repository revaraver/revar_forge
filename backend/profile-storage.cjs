'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { isUtf8 } = require('node:buffer')
const { check, ProfileError, fileLimit } = require('./profile-policy.cjs')

const stamp = text => text === undefined ? null : createHash('sha256').update(text).digest('hex')
const unchanged = (before, now) => check(before === now, '本地目标在预览后发生变化，请重新预览')
const linkError = '路径包含链接、别名、挂载点或非普通文件'
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false, bigint: true })

function rootPath(dir) {
  check(typeof dir === 'string' && path.isAbsolute(dir), '需要绝对配置目录')
  const root = path.resolve(dir)
  check(root !== path.parse(root).root && stat(root)?.isDirectory() && !path.relative(root, fs.realpathSync.native(root)), linkError)
  return root
}

// Only validated relative names from the policy (or fixed, local backup names) reach this layer.
// Check every component again before mutations, including dangling junctions and hard links.
function directory(root, relative, create = false) {
  const device = stat(root)?.dev
  check(device !== undefined && !path.relative(root, fs.realpathSync.native(root)), linkError)
  let dir = root
  for (const part of relative ? relative.split('/') : []) {
    dir = path.join(dir, part)
    let info = stat(dir)
    if (!info) {
      if (!create) return
      fs.mkdirSync(dir, { mode: 0o700 })
      info = stat(dir)
    }
    check(info.isDirectory() && info.dev === device, linkError)
  }
  check(!path.relative(dir, fs.realpathSync.native(dir)), linkError)
  return dir
}
function parent(relative) {
  const last = relative.lastIndexOf('/')
  return last === -1 ? '' : relative.slice(0, last)
}
function readText(root, relative, limit = fileLimit) {
  if (!directory(root, parent(relative))) return
  const file = path.join(root, relative), info = stat(file)
  if (!info) return
  check(info.isFile() && info.nlink === 1n && !path.relative(file, fs.realpathSync.native(file)), linkError)
  check(info.size <= limit, '文件超过安全读取上限')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    const actual = fs.fstatSync(fd, { bigint: true })
    check(actual.dev === info.dev && actual.ino === info.ino && actual.size === info.size && actual.nlink === 1n, linkError)
    const bytes = Buffer.allocUnsafe(Number(info.size))
    let offset = 0
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset)
      check(n > 0, '文件在读取期间发生变化')
      offset += n
    }
    check(isUtf8(bytes), '仅允许 UTF-8 文本文件')
    return bytes.toString('utf8')
  } finally { fs.closeSync(fd) }
}

function backup(dataDir, changes) {
  const base = directory(dataDir, 'profile-backups', true)
  const dir = fs.mkdtempSync(path.join(base, 'profile-'))
  const manifest = { created: [], replaced: [] }
  for (const { root, relative, before } of changes) {
    const name = `${root}/${relative}`
    if (before === undefined) manifest.created.push(name)
    else {
      directory(dir, parent(name), true)
      fs.writeFileSync(path.join(dir, name), before, { flag: 'wx', mode: 0o600 })
      manifest.replaced.push(name)
    }
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  return dir
}

function replace(root, relative, before, after) {
  const dir = directory(root, parent(relative), true)
  const file = path.join(root, relative)
  if (after === undefined) {
    unchanged(before, readText(root, relative, Buffer.byteLength(before)))
    fs.unlinkSync(file)
    return
  }
  const tmp = path.join(dir, `.profile-${randomUUID()}.tmp`)
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    try { fs.writeFileSync(fd, after) } finally { fs.closeSync(fd) }
    unchanged(before, readText(root, relative, before === undefined ? 0 : Buffer.byteLength(before)))
    // For a new file, publishing via a hard link fails atomically if another writer won the race.
    if (before === undefined) fs.linkSync(tmp, file)
    else fs.renameSync(tmp, file)
  } finally { fs.rmSync(tmp, { force: true }) }
}

async function apply(roots, changes, patch, call) {
  const backupDir = backup(roots.data, changes)
  const applied = []
  try {
    // The daemon is the only live writer for scopes.json. Commit its selective patch last.
    for (const change of changes) {
      const { root, relative, before, after } = change
      if (root === 'data' && call) {
        unchanged(before, readText(roots.data, relative, before === undefined ? 0 : Buffer.byteLength(before)))
        await call('scopeUpdate', { scope: 'global', patch })
      } else {
        replace(roots[root], relative, before, after)
        applied.push(change)
      }
    }
    return backupDir
  } catch {
    let complete = true
    for (const { root, relative, before, after } of applied.reverse()) {
      try { replace(roots[root], relative, after, before) } catch { complete = false }
    }
    const reason = complete ? '文件写入已回滚' : '部分文件无法自动恢复'
    throw new ProfileError(`导入失败，${reason}。本地备份位于数据目录的 profile-backups/${path.basename(backupDir)}`)
  }
}

module.exports = { stamp, unchanged, rootPath, directory, readText, apply }
