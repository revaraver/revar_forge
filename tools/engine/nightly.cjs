'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { join } = path
const { createDelta, applyDelta, inventory, DIRECTORY, outside, withInput } = require('../../backend/update-delta.cjs')
const { digestTree } = require('../../backend/update-helper.cjs')
const { isVersion, nightlyBase } = require('../../backend/update-fetch.cjs')
const { unpackBase, checkBusiness, metadata, runtimePath } = require('../../backend/nightly-tree.cjs')
const pack = require('./release.cjs')
const root = path.resolve(__dirname, '../..')
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n')

// The Linux builder never installs Windows artifacts. Pin their source inputs
// alongside the exact installed bytes, including transitive npm resolutions.
function inputs() {
  const hash = createHash('sha256')
  for (const file of ['package-lock.json', 'tools/engine/lock.json', 'tools/engine/primary-lock.json',
    'tools/engine/forge-sql.patch', 'tools/engine/release-engine.mjs', 'tools/engine/elevation-manifest.cjs',
    'tools/windows/build.cjs']) {
    hash.update(file).update('\0').update(fs.readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n')).update('\0')
  }
  for (const select of [pack.windows, pack.runtimeFile]) hash.update(select.toString().replaceAll('\r\n', '\n')).update('\0')
  return hash.update(fs.readFileSync(join(root, 'artwork/brand/revar_forge.ico'))).digest('hex')
}

function checkSource(base) {
  const upstream = read(join(__dirname, 'lock.json')), primary = read(join(__dirname, 'primary-lock.json'))
  const { managedRoots, ...engine } = base.fixed.engine
  const pkg = read(join(root, 'package.json'))
  if (pkg.version !== base.from || base.inputs !== inputs() || !isDeepStrictEqual(pkg.dependencies, base.fixed.dependencies) ||
      !isDeepStrictEqual(pkg.devDependencies, base.fixed.devDependencies) || !isDeepStrictEqual(pkg.optionalDependencies, base.fixed.optionalDependencies) ||
      !isDeepStrictEqual(engine, { ...upstream, ...primary, sha256: primary.releaseSha256 }) ||
      primary.revision !== upstream.revision || primary.upstreamSha256 !== upstream.sha256 ||
      sha(join(__dirname, 'forge-sql.patch')) !== primary.patchSha256) {
    throw Error('运行环境或依赖与正式基线不一致，请重新发布正式版')
  }
}

// Input is the clean assembled release, never a live user installation.
async function splitRelease(source, target, from) {
  const files = [], buffer = Buffer.allocUnsafe(1024 * 1024)
  const immutable = new Set(['THIRD_PARTY_NOTICES.txt'])
  pack.windows((src, dest) => immutable.add(dest.split(path.sep)[0]))
  const required = new Set(immutable)
  for (const [name, entry] of await inventory(source)) {
    const top = name.split('/')[0]
    if (!runtimePath(name)) {
      if (immutable.has(top) || /(?:^|\/)(?:\.(?!forge-standalone$)|revar_forge-data(?:\/|$))|\.(?:test\.[cm]?js|pem|key|log|local|sqlite|jsonl)$/i.test(name)) {
        throw Error('正式版目录含非发布文件 ' + name)
      }
      const file = join(target, name)
      if (entry.size === DIRECTORY) fs.mkdirSync(file)
      else fs.copyFileSync(entry.file, file, fs.constants.COPYFILE_EXCL)
      continue
    }
    if (top !== 'runtime' && !immutable.has(top)) throw Error('未知运行环境文件 ' + name)
    required.delete(name)
    if (entry.size === DIRECTORY) files.push({ name, size: null })
    else {
      const hash = createHash('sha256')
      await withInput(entry, async input => {
        for (;;) {
          const { bytesRead } = await input.read(buffer)
          if (!bytesRead) break
          hash.update(buffer.subarray(0, bytesRead))
        }
      })
      files.push({ name, size: entry.size, sha256: hash.digest('hex') })
    }
  }
  if (required.size) throw Error('缺少运行环境 ' + [...required].join('、'))
  const lock = read(join(root, 'package-lock.json')).packages
  if (fs.readFileSync(join(source, 'version'), 'utf8').trim() !== lock['node_modules/electron'].version) {
    throw Error('Electron 与正式版锁文件不符')
  }
  for (const dep of ['diff', 'node-addon-api', 'node-pty', 'yaml']) {
    const dir = 'node_modules/' + dep
    if (read(join(source, dir, 'package.json')).version !== lock[dir].version) throw Error('已安装依赖与正式版锁文件不符 ' + dep)
  }
  fs.writeFileSync(join(target, metadata), JSON.stringify({ from, inputs: inputs(), files }), { flag: 'wx' })
}

async function assemble(stable, target, { version, notes, previous }, base) {
  const { build } = await import('vite')
  const outDir = join(target, 'dist-v2')
  await build({ root, base: './', configFile: false, envFile: false, envPrefix: [], publicDir: false, build: { outDir } })
  const copy = pack.copier(root, target)
  for (const file of ['desktop.cjs', 'preload.cjs', 'panel-preload.cjs', 'artwork/brand/revar_forge.ico',
    'src/attachmentPaths.mjs', 'LICENSE', 'Notice', 'README.md']) copy(file)
  for (const license of ['GoogleSansFlex-OFL.txt', 'SmileySans-OFL.txt']) copy('src/fonts/' + license, 'dist-v2/assets/' + license)
  copy('src/node_modules/katex/LICENSE', 'dist-v2/assets/KaTeX-LICENSE.txt')
  copy('src/node_modules/mermaid/LICENSE', 'dist-v2/assets/Mermaid-LICENSE.txt')
  copy('src/node_modules/mermaid/THIRD_PARTY_NOTICES', 'dist-v2/assets/Mermaid-NOTICES.txt')
  copy('src/node_modules/@mermaid-js/core/THIRD_PARTY_NOTICES', 'dist-v2/assets/Mermaid-Core-NOTICES.txt')
  const pkg = pack.application(root, target, copy, true)
  write(join(target, 'package.json'), { ...pkg, version, forgeBase: base.from, forgeNotes: notes, forgePreviousNotes: previous })
  fs.writeFileSync(join(target, 'backend/locations.cjs'), "'use strict'\nmodule.exports=require('./engine.cjs').activate()\n")
  copy('tools/engine/launch.cjs', 'resources/app/launch.cjs')
  const shell = read(join(stable, 'resources/app/package.json'))
  write(join(target, 'resources/app/package.json'), { ...shell, version })
  for (const name of ['fomp.cmd', 'fomp.cjs']) copy('tools/engine/' + name, name)
  copy('tools/engine/fomp.cmd', 'rf.cmd')
  const policy = copy('tools/engine/pinned.yml', 'runtime/pinned.yml')
  const extension = join(target, 'runtime/forge-compaction.ts')
  require('esbuild').buildSync({ absWorkingDir: root, entryPoints: [join(root, 'backend/forge-compaction.ts')],
    platform: 'node', format: 'esm', external: ['@oh-my-pi/*'], bundle: true, outfile: extension })
  fs.writeFileSync(join(target, '.forge-standalone'), base.fixed.engine.revision + '\n')
  const lock = { ...base.fixed.engine, policySha256: sha(policy), extensionSha256: sha(extension),
    bundledResources: {},
    managedRoots: [...fs.readdirSync(target), ...base.roots].sort() }
  write(join(target, 'runtime/lock.json'), lock)
}

async function main(args) {
  const [action, input, planFile] = args
  if (!((action === 'base' && args.length === 3) || (action === 'build' && args.length === 4))) {
    throw Error('用法：nightly.cjs base <正式版目录> <基线文件> 或 build <基线文件> <发布计划 JSON> <差分文件>')
  }
  const source = path.resolve(input), dest = path.resolve(args.at(-1))
  const from = read(join(root, 'package.json')).version
  const plan = action === 'build' ? read(planFile) : null
  const version = plan?.version
  if (!isVersion(from) || (action === 'build' && nightlyBase(version) !== from)) throw Error('Nightly 版本与源码基线不匹配')
  await outside(dest, source)
  const work = fs.mkdtempSync(join(path.dirname(dest), '.nightly-'))
  const empty = join(work, 'empty'), stable = join(work, 'stable'), target = join(work, 'target'), restored = join(work, 'restored')
  let created = false
  try {
    fs.mkdirSync(target)
    if (action === 'base') {
      await splitRelease(source, target, from)
      fs.mkdirSync(empty)
      await createDelta({ base: empty, target, dest })
      created = true
      const base = await unpackBase({ empty: join(work, 'verify'), baseFile: dest, dir: restored, from })
      checkSource(base)
      fs.unlinkSync(join(target, metadata))
    } else {
      const base = await unpackBase({ empty, baseFile: source, dir: stable, from })
      checkSource(base)
      await assemble(stable, target, plan, base)
      await createDelta({ base: stable, target, dest })
      created = true
      await applyDelta({ base: stable, dest, root: restored })
      await checkBusiness(restored, version, base)
      pack.checkProgram(restored)
    }
    if (await digestTree(target) !== await digestTree(restored)) throw Error('重建的业务文件与目标不一致')
    console.log('已完成重建校验', dest, fs.statSync(dest).size, 'bytes')
  } catch (error) {
    if (created) fs.unlinkSync(dest)
    throw error
  } finally { fs.rmSync(work, { recursive: true, force: true }) }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1 })
module.exports = { main, splitRelease }
