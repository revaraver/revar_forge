'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { isVersion, nightlyBase } = require('./update-fetch.cjs')
const { applyDelta, directory, outside, regular, withInput, treeValidator, DIRECTORY } = require('./update-delta.cjs')

// This record exists only inside the Stable asset. Neither the business delta
// nor the installed application can supply paths to read from the old tree.
const metadata = '.nightly-base.json'
const sha = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const runtimePath = name => /^(?:node_modules|locales|runtime\/(?:node|omp))(?:\/|$)/.test(name) ||
  /^(?:revar_forge\.exe|[^/]+\.(?:pak|dll|bin|dat)|vk_swiftshader_icd\.json|version|LICENSE\.electron|LICENSES\.chromium\.html|THIRD_PARTY_NOTICES\.txt)$/.test(name)

async function json(dir, name, limit = 1024 * 1024) {
  const file = path.join(dir, name)
  const stat = await fs.lstat(file, { bigint: true })
  regular(stat, limit)
  return withInput({ file, stat }, async handle => JSON.parse(await handle.readFile('utf8')))
}

function checkPackage(pkg, from, version) {
  if (pkg.name !== 'revar_forge' || pkg.main !== 'desktop.cjs' || pkg.forgeChannel !== 'release' || pkg.version !== version ||
      (version === from ? pkg.forgeBase !== undefined : nightlyBase(version) !== from || pkg.forgeBase !== from)) {
    throw Error('程序版本或 Nightly 基线不匹配')
  }
}

function checkFiles(files) {
  if (!Array.isArray(files)) throw Error('Nightly 运行环境清单缺失')
  const add = treeValidator(), roots = [], hashes = new Map()
  add('runtime', DIRECTORY) // Shared parent of the engine and the business policy.
  for (const { name, size, sha256 } of files) {
    if (typeof name !== 'string' || !runtimePath(name) ||
        (size === null ? sha256 !== undefined : !Number.isSafeInteger(size) || size < 0 || size > 1024 ** 3 || !sha(sha256))) {
      throw Error('Nightly 运行环境清单无效')
    }
    add(name, size === null ? DIRECTORY : size)
    if (!name.includes('/')) roots.push(name)
    if (size !== null) hashes.set(name, sha256)
  }
  for (const name of ['revar_forge.exe', 'runtime/node/node.exe', 'runtime/omp/fomp.exe']) {
    if (!hashes.has(name)) throw Error('Nightly 运行环境清单缺少 ' + name)
  }
  return { roots, hashes }
}

async function checkBusiness(dir, version, base) {
  const pkg = await json(dir, 'package.json', 16 * 1024 * 1024)
  checkPackage(pkg, base.from, version)
  const shell = await json(dir, 'resources/app/package.json')
  if (shell.name !== pkg.name || shell.version !== version || shell.main !== 'launch.cjs') throw Error('桌面版本或入口不符')
  const lock = await json(dir, 'runtime/lock.json')
  const { policySha256, extensionSha256, bundledResources, ...engine } = lock
  const top = await fs.readdir(dir)
  const runtime = await fs.readdir(path.join(dir, 'runtime'))
  if (top.includes(metadata) || top.some(runtimePath) ||
      !isDeepStrictEqual(runtime.sort(), ['forge-compaction.ts', 'lock.json', 'pinned.yml']) ||
      !isDeepStrictEqual([...top, ...base.roots].sort(), lock.managedRoots) ||
      lock.nodeSha256 !== base.hashes.get('runtime/node/node.exe') || lock.sha256 !== base.hashes.get('runtime/omp/fomp.exe') ||
      (await fs.readFile(path.join(dir, '.forge-standalone'), 'utf8')).trim() !== lock.revision ||
      !sha(policySha256) || !sha(extensionSha256) || !bundledResources) throw Error('Nightly 运行环境与程序清单不符')
  const fixed = { engine, dependencies: pkg.dependencies, devDependencies: pkg.devDependencies, optionalDependencies: pkg.optionalDependencies }
  if (base.fixed && !isDeepStrictEqual(base.fixed, fixed)) throw Error('运行环境变更需要重新发布正式版')
  return fixed
}

async function unpackBase({ empty, baseFile, dir, from, signal }) {
  await fs.mkdir(empty)
  await applyDelta({ base: empty, dest: baseFile, root: dir, signal })
  try {
    const record = await json(dir, metadata, 16 * 1024 * 1024)
    if (!isVersion(from) || record.from !== from || !sha(record.inputs)) throw Error('Nightly 基线版本或构建信息不符')
    await fs.unlink(path.join(dir, metadata))
    const base = { from, inputs: record.inputs, files: record.files, ...checkFiles(record.files) }
    base.fixed = await checkBusiness(dir, from, base)
    return base
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true })
    throw error
  }
}

// Walk only signed names, including every parent. Stream a single open input
// through SHA-256 and into an exclusive output, never linking a running image.
async function copyRuntime(root, dir, files, signal) {
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  await directory(path.join(root, 'runtime'))
  for (const { name, size, sha256 } of files) {
    signal?.throwIfAborted()
    const file = path.join(root, name), output = path.join(dir, name)
    await directory(path.dirname(file))
    await directory(path.dirname(output))
    if (size === null) {
      await directory(file)
      await fs.mkdir(output)
      continue
    }
    const stat = await fs.lstat(file, { bigint: true })
    if (regular(stat) !== size) throw Error('原安装运行环境大小不符 ' + name)
    await withInput({ file, stat }, async input => {
      const target = await fs.open(output, 'wx')
      try {
        const hash = createHash('sha256')
        for (let remaining = size; remaining > 0;) {
          signal?.throwIfAborted()
          const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, remaining))
          if (!bytesRead) throw Error('原安装文件意外结束 ' + name)
          const bytes = buffer.subarray(0, bytesRead)
          hash.update(bytes)
          await target.writeFile(bytes)
          remaining -= bytesRead
        }
        if (hash.digest('hex') !== sha256 || regular(await target.stat({ bigint: true })) !== size) {
          throw Error('原安装运行环境校验失败 ' + name)
        }
      } finally { await target.close() }
    })
  }
}

async function rebuildNightly({ root, baseFile, dest, dir, version, from, signal }) {
  signal?.throwIfAborted()
  if (!isVersion(from) || (dest === null ? version !== from : nightlyBase(version) !== from)) throw Error('Nightly 目标版本与基线不匹配')
  root = path.resolve(root)
  dir = path.resolve(dir)
  await directory(root)
  await outside(dir, root)
  const current = await json(root, 'package.json', 16 * 1024 * 1024)
  checkPackage(current, from, current.version)
  const work = await fs.mkdtemp(path.join(path.dirname(dir), '.nightly-'))
  const stable = dest === null ? dir : path.join(work, 'stable')
  let created = false
  try {
    const base = await unpackBase({ empty: path.join(work, 'empty'), baseFile, dir: stable, from, signal })
    if (dest !== null) await applyDelta({ base: stable, dest, root: dir, signal })
    created = true
    if (dest !== null) await checkBusiness(dir, version, base)
    await copyRuntime(root, dir, base.files, signal)
    signal?.throwIfAborted()
    return dir
  } catch (error) {
    if (created) await fs.rm(dir, { recursive: true, force: true })
    throw error
  } finally { await fs.rm(work, { recursive: true, force: true }) }
}

module.exports = { rebuildNightly, unpackBase, checkBusiness, metadata, runtimePath }
