'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { spawn } = require('node:child_process')
const { isUtf8 } = require('node:buffer')

const limit = 2 * 1024 * 1024
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i

function relative(raw) {
  if (typeof raw !== 'string' || !raw.isWellFormed() || raw.length > 4096) throw Error('无效路径')
  const parts = raw.split(/[\\/]/)
  for (const part of parts) {
    if (!part || /[\x00-\x1f<>:"|?*]|[. ]$/.test(part) || device.test(part) || /~\d/.test(part)) {
      throw Error('路径含非法分量或 Windows 别名')
    }
  }
  return parts.join('/')
}

function stat(file, directory) {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!info && !directory) return null
  if (!info || info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n)) {
    throw Error('目录不存在或路径含链接、非普通文件')
  }
  const real = fs.realpathSync.native(file)
  if (path.relative(file, real) !== '') throw Error('路径经链接或别名重定向')
  return info
}

function identity(info) {
  return info && `${info.dev}:${info.ino}`
}

function version(info) {
  return info && `${identity(info)}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

function inspect(root, name) {
  let file = root
  const dirs = [identity(stat(root, true))]
  const parts = name.split('/')
  const leaf = parts.pop()
  for (const part of parts) {
    file = path.join(file, part)
    dirs.push(identity(stat(file, true)))
  }
  file = path.join(file, leaf)
  const info = stat(file, false)
  if (info && info.size > limit) throw Error('原文件超过 2 MiB')
  return { file, info, stamp: JSON.stringify([dirs, version(info)]) }
}

function approved(cwd, paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 16) throw Error('须批准 1 至 16 个文件')
  if (typeof cwd !== 'string' || !cwd) throw Error('无效项目目录')
  const root = path.resolve(cwd)
  const seen = new Set()
  const entries = new Map()
  for (const raw of paths) {
    const name = relative(raw)
    const key = name.toUpperCase()
    if (seen.has(key)) throw Error('重复路径')
    seen.add(key)
    entries.set(name, inspect(root, name))
  }
  return { root, entries }
}

exports.files = function files(cwd, paths) {
  return [...approved(cwd, paths).entries.keys()]
}

function verifyText({ file, info }) {
  if (!info) return
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    if (version(fs.fstatSync(fd, { bigint: true })) !== version(info)) throw Error('原文件已变更')
    const data = Buffer.alloc(Number(info.size))
    let offset = 0
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset)
      if (!count) throw Error('读取原文件失败')
      offset += count
    }
    if (!isUtf8(data) || data.includes(0)) throw Error('原文件不是 UTF-8 文本')
  } finally {
    fs.closeSync(fd)
  }
}

function syntax(data, type) {
  const args = ['--check', '--input-type=' + type, '-']
  return new Promise((resolve, reject) => {
    // Keep project configuration and inherited NODE_OPTIONS out of the checker.
    const child = spawn(process.execPath, args, {
      cwd: path.dirname(process.execPath), env: { ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], timeout: 15000
    })
    child.on('error', reject)
    child.stdin.on('error', reject)
    child.on('close', code => {
      if (code === 0 || code === 1) resolve(code === 0)
      else reject(Error('Node 检查进程异常退出'))
    })
    child.stdin.end(data)
  })
}

exports.deliver = async function deliver(cwd, paths, request, options = {}) {
  if (!request || typeof request !== 'object' || Reflect.ownKeys(request).some(k => !['path', 'content', 'check'].includes(k))) {
    throw Error('无效交付参数')
  }
  const { content, check } = request
  const { beforeCommit } = options
  if (beforeCommit !== undefined && typeof beforeCommit !== 'function') throw Error('无效工单回调')
  const name = relative(request.path)
  const { root, entries } = approved(cwd, paths)
  const target = entries.get(name)
  if (!target) throw Error('路径未获批准')
  if (typeof content !== 'string' || content.length > limit || !content.isWellFormed() || content.includes('\0')) throw Error('无效 UTF-8 文本')
  const data = Buffer.from(content)
  if (data.length > limit) throw Error('内容超过 2 MiB')
  if (check !== undefined && check !== 'node') throw Error('不支持的检查')
  verifyText(target)
  if (check) {
    const ext = path.extname(name).toLowerCase()
    if (!['.js', '.mjs', '.cjs'].includes(ext)) throw Error('node 仅支持 JS/MJS/CJS')
    // A .js file can use either grammar. Do not load the project's package.json.
    const valid = (ext !== '.mjs' && await syntax(data, 'commonjs')) ||
      (ext !== '.cjs' && await syntax(data, 'module'))
    if (!valid) throw Error('Node 语法检查失败')
  }

  function revalidate() {
    if (inspect(root, name).stamp !== target.stamp) throw Error('目标路径已变更')
  }
  revalidate()
  const temp = path.join(path.dirname(target.file), `.fuse-${randomUUID()}.tmp`)
  const fd = fs.openSync(temp, 'wx', 0o600)
  let owned, staged, committed = false
  try {
    try {
      owned = identity(fs.fstatSync(fd, { bigint: true }))
      fs.writeFileSync(fd, data)
      if (target.info && process.platform !== 'win32') fs.fchmodSync(fd, Number(target.info.mode & 0o777n))
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    staged = stat(temp, false)
    if (!staged || identity(staged) !== owned || staged.size !== BigInt(data.length)) throw Error('临时文件已变更')
    if (beforeCommit) {
      const result = beforeCommit()
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {})
        throw Error('工单回调必须同步')
      }
      if (result === false) throw Error('工单已撤权')
    }
    // No await between the ticket check and the same-directory rename.
    revalidate()
    if (version(stat(temp, false)) !== version(staged)) throw Error('临时文件已变更')
    fs.renameSync(temp, target.file)
    committed = true
    return { path: name, bytes: data.length, checked: check ?? null }
  } finally {
    if (!committed && owned) {
      try {
        if (identity(stat(temp, false)) === owned) fs.unlinkSync(temp)
      } catch { /* The parent may have been moved or replaced. */ }
    }
  }
}
