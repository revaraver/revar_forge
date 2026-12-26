'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { install, snapshot, real } = require('./change-files.cjs')

// Derive the lock from the staged tree alone, even on a developer machine
// with a local migration kit. An empty object is part of the v0.4.0 format.
function bundledDigests(base) {
  const dir = path.join(base, 'plugins', 'migrated-omp')
  const manifest = snapshot(path.join(dir, 'resources.json')).data
  if (!manifest) return {}
  const { files, extensions, protectedExtensions, optInExtensions } = JSON.parse(manifest)
  const digests = {}
  function add(name) {
    const data = snapshot(path.join(dir, name))
    if (!data.size) throw Error('缺少内置资源 ' + name)
    digests[name] = data.hash
  }
  for (const name of files) {
    if (!/^[a-z][\w-]*\.json$/.test(name)) throw Error('无效的内置资源文件名')
    add(name)
  }
  for (const name of extensions) {
    if (!/^[a-z][\w-]*\.ts$/.test(name) || protectedExtensions.includes(name) || optInExtensions.includes(name)) {
      throw Error('无效的默认扩展文件名')
    }
    add(`extensions/${name}`)
  }
  return digests
}

function writeStamp(file, text) {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temp, text, {flag:'wx', mode:0o600, flush:true})
    fs.renameSync(temp, file)
  } finally { fs.rmSync(temp, {force:true}) }
}

// Share the original mutex and compression stamp with older launchers. The
// previous default extensions and bundled-omp.json now belong to the user.
function installBundled(agent, dataDir, ext, digest) {
  const next = snapshot(ext)
  if (!next.size || next.hash !== digest) throw Error('固定版本校验失败 ' + ext)
  const mutex = real(path.join(dataDir, 'bundled-omp.lock'))
  const db = new (require('node:sqlite').DatabaseSync)(mutex)
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
    const target = path.join(agent, 'extensions', 'forge-compaction.ts')
    const stamp = path.join(dataDir, 'compaction.sha256')
    const previous = snapshot(stamp).data?.toString()
    const current = snapshot(target)
    if (current.hash !== digest) {
      if (current.hash && current.hash !== previous) throw Error('固定版本校验失败，保留原文件 ' + target)
      install(target, current, next)
    }
    if (previous !== digest) writeStamp(stamp, digest)
  } finally { db.close() }
}

module.exports = { bundledDigests, installBundled }
