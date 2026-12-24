'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { DEFAULT_EXTENSIONS, ROOT_RESOURCES, PROTECTED_EXTENSIONS, OPT_IN_EXTENSIONS } = require('./omp-resources.cjs')
const { install, snapshot, real, limit } = require('./change-files.cjs')

// Only the packaged allowlist can select executable files. The runtime lock
// supplies digests, never additional filenames or a source agent directory.
const defaults = [
  ...ROOT_RESOURCES.map(name => {
    if (!/^[a-z][\w-]*\.json$/.test(name)) throw Error('无效的内置资源文件名')
    return name
  }),
  ...DEFAULT_EXTENSIONS.map(name => {
    if (!/^[a-z][\w-]*\.ts$/.test(name) || PROTECTED_EXTENSIONS.includes(name) || OPT_IN_EXTENSIONS.includes(name)) {
      throw Error('无效的默认扩展文件名')
    }
    return `extensions/${name}`
  }),
]

function source(base, name) {
  const file = path.join(base, 'plugins', 'migrated-omp', name)
  const data = snapshot(file)
  if (!data.size) throw Error('缺少内置资源 ' + name)
  return data
}

function bundledDigests(base) {
  return Object.fromEntries(defaults.map(name => [name, source(base, name).hash]))
}

function writeStamp(file, text) {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temp, text, {flag:'wx', mode:0o600, flush:true})
    fs.renameSync(temp, file)
  } finally { fs.rmSync(temp, {force:true}) }
}

// Keep the original stamp readable by older installations sharing this data
// directory. Unlike optional user customizations, modified compaction is fatal.
function compaction(agent, dataDir, ext, digest) {
  const target = path.join(agent, 'extensions', 'forge-compaction.ts')
  const stamp = path.join(dataDir, 'compaction.sha256')
  const previous = snapshot(stamp).data?.toString()
  const current = snapshot(target)
  if (current.hash !== digest) {
    if (current.hash && current.hash !== previous) throw Error('固定版本校验失败，保留原文件 ' + target)
    const next = snapshot(ext)
    if (!next.hash || next.hash !== digest) throw Error('固定版本校验失败 ' + ext)
    install(target, current, next)
  }
  if (previous !== digest) writeStamp(stamp, digest)
}

// An exact packaged copy can be adopted after a crash or an earlier manual
// install. Null marks a user-owned file until it is removed. Manual migration
// reports can refer to external code and never confer ownership.
function syncDefaults(base, agent, dataDir, digests) {
  const stamp = path.join(dataDir, 'bundled-omp.json')
  const raw = snapshot(stamp).data
  const prior = raw ? JSON.parse(raw) : {}
  const files = {}, pending = []
  let changed = Object.keys(prior).length !== defaults.length
  for (const name of defaults) {
    const file = path.join(agent, name), expected = digests[name]
    const stat = fs.lstatSync(file, {throwIfNoEntry:false})
    // On an unchanged package, existence alone suffices. Always recheck
    // the actual bytes against the last managed digest before replacement.
    let managed = prior[name]
    if (!stat || (managed !== null && managed !== expected)) {
      managed = null
      if (!stat || (stat.isFile() && stat.nlink === 1 && stat.size <= limit)) {
        const current = snapshot(file)
        if (current.hash === expected) managed = expected
        else if (!current.hash || current.hash === prior[name]) {
          const next = source(base, name)
          if (next.hash !== expected) throw Error('内置资源校验失败 ' + name)
          pending.push({file, current, next})
          managed = expected
        }
      }
    }
    files[name] = managed
    if (managed !== prior[name]) changed = true
  }
  // Do not upgrade the dictionary if its companion extension failed validation.
  for (const {file, current, next} of pending) install(file, current, next)
  if (changed) writeStamp(stamp, JSON.stringify(files, null, 2) + '\n')
}

function installBundled(base, agent, dataDir, ext, lock) {
  const digests = lock.bundledResources
  if (!digests || Object.keys(digests).length !== defaults.length ||
      defaults.some(name => !/^[0-9a-f]{64}$/.test(digests[name]))) throw Error('内置扩展清单与校验信息不符')

  // Desktop, daemon and both CLI aliases can launch together. Use only the
  // OS file lock, released automatically on exit. No tables or data are written.
  const mutex = real(path.join(dataDir, 'bundled-omp.lock'))
  const db = new (require('node:sqlite').DatabaseSync)(mutex)
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
    compaction(agent, dataDir, ext, lock.extensionSha256)
    syncDefaults(base, agent, dataDir, digests)
  } finally { db.close() }
}

module.exports = { bundledDigests, installBundled }
