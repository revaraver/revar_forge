'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createHash, randomUUID } = require('node:crypto')
const { diffArrays } = require('diff')
const limit = 1024 * 1024
const hash = value => createHash('sha256').update(value).digest('hex')
const keyOf = file => process.platform === 'win32' ? path.normalize(file).toLowerCase() : path.normalize(file)
const inside = (target, root) => {
  const rel = path.relative(root, target)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

function local(cwd, raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096 || /[\0\r\n]|^[\\/]{2}|^[a-z][\w+.-]*:\/\//i.test(raw)) return
  const name = raw.replace(/^~[\\/]/, os.homedir() + path.sep)
  if (process.platform === 'win32' && (/^[a-z]:[^\\/]|^[\\/](?![\\/])/i.test(name) || /[:*?"<>|]/.test(name.replace(/^[a-z]:/i, '')) || name.split(/[\\/]/).some(p => p !== '.' && p !== '..' && /[. ]$/.test(p)))) return
  const file = path.resolve(cwd, name)
  if (!/^[\\/]{2}/.test(file)) return file
}

// Resolve the existing prefix even for a file which the tool is about to create.
// A dangling link is not a missing path, and must not be followed on restore.
function real(file) {
  let dir = file
  while (true) {
    const info = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (info) {
      if (info.isSymbolicLink() || (dir === file && info.isFile() && info.nlink !== 1)) throw Error('链接文件不参与恢复或受限写入')
      const resolved = fs.realpathSync.native(dir)
      if (keyOf(resolved) !== keyOf(dir)) throw Error('路径经链接或别名重定向')
      return path.resolve(resolved, path.relative(dir, file))
    }
    if (dir === path.dirname(dir)) throw Error('找不到路径所在磁盘')
    dir = path.dirname(dir)
  }
}

function targets(cwd, args) {
  const paths = new Map()
  let deletion = false, unknown = false
  function add(name) {
    if (name?.startsWith('"')) {
      try { name = JSON.parse(name) } catch { unknown = true; return }
    }
    const file = local(cwd, name)
    if (!file) unknown = true
    else paths.set(keyOf(file), file)
  }
  if (args?.path) add(args.path)
  if (Array.isArray(args?.edits)) for (const change of args.edits) {
    if (change.rename) add(change.rename)
    if (change.op === 'delete' || change.rename) deletion = true
  }
  const input = typeof args === 'string' ? args : args?.input
  if (typeof input === 'string') {
    const syntax = input.trimStart()
    if (syntax.startsWith('@@:open')) {
      for (const [, name] of input.matchAll(/^@@:open[ \t]+(.+)$/gm)) add(name.trim())
    } else if (/^(?:\*\*\* Begin Patch\s*)?\[.+#[\da-f]{4}\]/i.test(syntax)) {
      for (const [, name] of input.matchAll(/^\[(.+)#[0-9a-f]{4}\]\s*$/gim)) add(name)
      for (const [, name] of input.matchAll(/^MV[ \t]+(.+)$/gm)) add(name.trim())
      deletion = /^REM\s*$|^MV[ \t]/m.test(input)
    } else if (syntax.startsWith('# ')) {
      let fenced = false
      for (const line of input.split(/\r?\n/)) {
        if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
        if (!fenced && line.startsWith('# ')) add(line.slice(2).trim())
      }
    } else {
      for (const [, op, name] of input.matchAll(/^\*\*\* (Add File|Update File|Delete File|Move to):[ \t]*(.+)$/gm)) {
        add(name.trim())
        if (op === 'Delete File' || op === 'Move to') deletion = true
      }
    }
  }
  return { paths: [...paths.values()], deletion, unknown: unknown || !paths.size }
}

function snapshot(file) {
  real(file)
  const info = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!info) return { hash: null, size: 0 }
  if (!info.isFile() || info.size > limit) throw Error('仅保留不超过 1 MiB 的普通文件快照')
  const fd = fs.openSync(file, 'r')
  try {
    const data = Buffer.allocUnsafe(info.size)
    let offset = 0
    while (offset < info.size) {
      const n = fs.readSync(fd, data, offset, info.size - offset, offset)
      if (!n) throw Error('文件正在变化')
      offset += n
    }
    const end = fs.fstatSync(fd)
    if (info.ino !== end.ino || info.dev !== end.dev || info.size !== end.size || info.mtimeMs !== end.mtimeMs) throw Error('读取期间文件已变化')
    return { hash: hash(data), mode: info.mode & 0o777, size: info.size, data }
  } finally { fs.closeSync(fd) }
}

function text(data) {
  if (data == null) return ''
  if (data.includes(0)) return null
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data) } catch { return null }
}
const lines = s => s.match(/[^\n]*\n|[^\n]+$/g) || []
function chunks(a, b) {
  if (a.length + b.length > 60000) return
  const parts = diffArrays(a, b, { maxEditLength: 1800, timeout: 45 })
  if (!parts) return
  const list = []
  let old = 0, next = 0, h
  for (const part of parts) {
    if (part.added || part.removed) {
      if (!h) { h = { old, next, removed: 0, added: 0 }; list.push(h) }
      if (part.added) h.added += part.count
      else h.removed += part.count
    } else h = null
    if (!part.added) old += part.count
    if (!part.removed) next += part.count
  }
  return list
}

function compare(before, after) {
  const a = text(before), b = text(after)
  if (a == null || b == null) return { reason: '二进制文件，仅可整份恢复' }
  const left = lines(a), right = lines(b)
  const list = chunks(left, right)
  if (!list || list.length > 350) return { reason: '改动较大，仅可整份恢复' }
  return { left, right, list }
}

function viewDiff(diff) {
  if (diff.reason) return { reason: diff.reason, hunks: [] }
  const { left, right, list } = diff
  let budget = 192 * 1024, truncated = false
  function snip(source, from, size) {
    let value = ''
    for (let i = from; i < from + size; i++) {
      const part = source[i].slice(0, Math.min(12000 - value.length, budget))
      value += part
      budget -= part.length
      if (part.length !== source[i].length) { truncated = true; break }
    }
    return value
  }
  return { hunks: list.map((h, index) => {
    const first = Math.max(0, h.next - 2, index ? list[index - 1].next + list[index - 1].added : 0)
    const end = h.next + h.added
    return { ...h, lead: snip(right, first, h.next - first), minus: snip(left, h.old, h.removed), plus: snip(right, h.next, h.added),
      tail: snip(right, end, Math.min(2, (list[index + 1]?.next ?? right.length) - end)) }
  }), truncated }
}

// Map inverse edits through the changes made since the tool finished. No fuzzy
// patching: reject overlapping ranges, including ambiguous insertion anchors.
function reverse(before, after, current, chosen) {
  const exact = current.hash === after.hash
  if (chosen == null && exact) return before
  if (!before.hash || !after.hash || !current.hash) throw Error('文件存在状态或内容已经改变，无法安全恢复')
  const diff = compare(before.data, after.data)
  const content = text(current.data)
  if (!diff.list || content == null) throw Error('无法合并当前文件，请手动核对')
  const { left, right, list } = diff
  const result = exact ? right : lines(content)
  const intervening = exact ? [] : chunks(right, result)
  if (!intervening) throw Error('后续改动过大，无法安全定位')
  const selection = chosen == null ? list.map((_, i) => i) : [...new Set(chosen)]
  if (!selection.length || !selection.every(i => Number.isInteger(i) && list[i])) throw Error('请选择有效的差异块')
  for (const i of selection.sort((a, b) => b - a)) {
    const h = list[i]
    let offset = 0
    for (const edit of intervening) {
      const boundary = edit.old + edit.removed
      if (boundary < h.next || (boundary === h.next && h.added)) offset += edit.added - edit.removed
      else if (edit.old > h.next + h.added || (edit.old === h.next + h.added && h.added)) break
      else throw Error(`第 ${h.next + 1} 行附近已有其他改动，请取消勾选冲突块`)
    }
    result.splice(h.next + offset, h.added, ...left.slice(h.old, h.old + h.removed))
  }
  const data = Buffer.from(result.join(''))
  if (data.length > limit) throw Error('合并结果超出恢复点容量')
  return { data, size: data.length, hash: hash(data), mode: current.mode }
}

// Move the current entry aside and verify it again. link() installs a staged
// file only if the name is still free, so a concurrent save cannot be replaced.
function install(file, current, desired) {
  if (snapshot(file).hash !== current.hash) throw Error('确认期间文件已变化，请刷新预览')
  const prefix = path.join(path.dirname(file), `.forge-${randomUUID()}`)
  const backup = prefix + '.bak', stage = prefix + '.tmp'
  let moved = false, staged = false
  try {
    if (desired.hash) {
      const fd = fs.openSync(stage, 'wx', current.mode ?? desired.mode ?? 0o600)
      staged = true
      try { fs.writeFileSync(fd, desired.data); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    }
    if (current.hash) {
      fs.renameSync(file, backup)
      moved = true
      if (snapshot(backup).hash !== current.hash) throw Error('写入前检测到并发修改')
    }
    if (staged) fs.linkSync(stage, file)
    if (moved) fs.unlinkSync(backup)
  } catch (error) {
    if (moved) {
      try { fs.linkSync(backup, file); fs.unlinkSync(backup) }
      catch { throw Error(`路径在恢复期间发生变化，已保留原文件 ${backup}。${error.message}`) }
    }
    throw error
  } finally { if (staged) fs.unlinkSync(stage) }
}

function restoreToken(plans) {
  return hash(JSON.stringify(plans.map(({ row, current, desired }) => [row.id, current.hash, desired.hash])))
}

module.exports = { hash, keyOf, inside, local, real, targets, snapshot, compare, viewDiff, reverse, install, limit, restoreToken }
