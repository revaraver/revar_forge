'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

const PACKAGE_ROOT = path.resolve(__dirname, '..', 'plugins', 'migrated-omp')
const MANIFEST_NAME = 'migrated-omp-manifest.json'

// Only an explicitly installed local migration kit can select files. Older
// installations may still have managed extensions excluded from profile sharing.
function readResources(dir) {
  const file = path.join(dir, 'resources.json')
  if (!readSourceStat(dir)?.isDirectory() || !readSourceStat(file)?.isFile()) return
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}
const resources = require('../package.json').forgeChannel === 'release' ? undefined : readResources(PACKAGE_ROOT)
const {extensions:DEFAULT_EXTENSIONS, optInExtensions:OPT_IN_EXTENSIONS, protectedExtensions:PROTECTED_EXTENSIONS,
  files:ROOT_RESOURCES, skills:bundledSkills} = resources || {
  extensions: [], optInExtensions: [], files: [],
  protectedExtensions: ['forge-compaction.ts', 'settings-zh.ts', 'strata-native-video.ts', 'krill-gemini-prompt.ts'],
}
const IGNORED_DIRS = new Set(['__pycache__', '.git', 'node_modules', '.cache'])
const IGNORED_EXTENSIONS = new Set(['.pyc', '.pyo', '.tmp', '.log', '.db', '.sqlite', '.sqlite3'])
const CREDENTIAL_NAME = /(?:^|[._-])(?:credential|credentials|secret|secrets|password|passwd|token|tokens|cookie|cookies|auth)(?:[._-]|$)|^\.env(?:\..*)?$|^\.(?:npmrc|netrc)$|^id_(?:rsa|dsa|ecdsa|ed25519).*$/i
const MAX_TEXT_BYTES = 4 * 1024 * 1024

function skillNames(names) {
  if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(name))) {
    throw new Error('迁移技能清单必须是技能目录名组成的 JSON 数组')
  }
  return names
}

function readLocalSkills(dir) {
  const file = path.join(dir, 'skills.local')
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return []
  if (!stat.isFile()) throw new Error('skills.local 必须是普通文件')
  return skillNames(JSON.parse(fs.readFileSync(file, 'utf8')))
}

function migratedSkills() {
  if (!resources) return []
  if (fs.existsSync(path.join(__dirname, '..', '.forge-standalone'))) return skillNames(bundledSkills)
  return readLocalSkills(PACKAGE_ROOT)
}

function isInside(root, file) {
  const relative = path.relative(root, file)
  return !!relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}

function validatePath(label, value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || !path.isAbsolute(value)) {
    throw new Error(`${label} 必须是绝对路径`)
  }
  const resolved = path.resolve(value)
  if (resolved === path.parse(resolved).root) throw new Error(`${label} 不能是磁盘根目录`)
  return resolved
}

function assertTarget(targetAgent) {
  let stat
  try {
    stat = fs.lstatSync(targetAgent)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('目标 AGENT_DIR 必须是实际目录，不能是链接或文件')
}

function readSourceStat(file) {
  try {
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink()) return null
    return stat
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

function isTextBuffer(buffer) {
  if (buffer.length > MAX_TEXT_BYTES) return false
  const limit = Math.min(buffer.length, 8192)
  for (let i = 0; i < limit; i++) if (buffer[i] === 0) return false
  return true
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

// The original extension writes to os.homedir()/.omp/agent even inside the
// standalone runtime, where PI_CODING_AGENT_DIR points at the real profile.
function adaptSettingsZh(text) {
  if (text.includes('PI_CODING_AGENT_DIR')) return { text, adapted: false }
  const original = /const\s+AGENT_DIR\s*=\s*path\.join\(\s*os\.homedir\(\)\s*,\s*["']\.omp["']\s*,\s*["']agent["']\s*\)\s*;?/
  if (!original.test(text)) return { text, adapted: false }
  const replacement = [
    '// Resolve the active OMP agent directory. Forge standalone sets',
    '// PI_CODING_AGENT_DIR; never fall back to the host profile when it is present.',
    'const AGENT_DIR = (() => {',
    '  const explicit = process.env.PI_CODING_AGENT_DIR?.trim();',
    '  if (explicit) return path.resolve(explicit);',
    '  return path.join(os.homedir(), process.env.PI_CONFIG_DIR || ".omp", "agent");',
    '})();',
  ].join('\n')
  return { text: text.replace(original, replacement), adapted: true }
}

// Migrated skill text is user-authored. Drop obvious credentials instead of
// carrying tokens or private keys into the new agent directory or manifest.
function redactCredentials(text) {
  let count = 0
  const replace = (pattern, replacer) => {
    text = text.replace(pattern, (...args) => {
      count++
      return replacer(...args)
    })
  }
  replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, () => '[REDACTED PRIVATE KEY]')
  replace(/\b(Bearer[ \t]+)(?!<[^>]*>|\[?REDACTED\]?)[A-Za-z0-9._~+/=-]{3,}/gi, (_, prefix) => `${prefix}<REDACTED>`)
  replace(/((?:authorization|x-api-key|api[_-]?key)["']?\s*[:=]\s*["'])(?!<[^>]*>)[^"'\r\n]{3,}(["'])/gi, (_, prefix, quote) => `${prefix}<REDACTED>${quote}`)
  replace(/\b((?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD))\s*=\s*(["']?)(?!<[^>]*>)[^\s"'`]+\2/g, (_, key, quote) => `${key}=${quote}<REDACTED>${quote}`)
  replace(/\b((?:x-)?api[-_]key\s*:\s*)(?!<)[\w.-]{3,}/gi, (_, prefix) => `${prefix}<REDACTED>`)
  replace(/((?:"|')?(?:apiKey|api_key|accessToken|access_token|secret|password|token)(?:"|')?\s*[:=]\s*)(["'])(?!<[^>]*>)[^"'\r\n]{3,}\2/gi, (_, prefix, quote) => `${prefix}${quote}<REDACTED>${quote}`)
  replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, () => '<REDACTED>')
  replace(/(\|\s*\*\*API Key\*\*\s*\|\s*`)(?!<[^>]*>)[^`]+(`\s*\|)/gi, (_, prefix, suffix) => `${prefix}<REDACTED>${suffix}`)
  return { text, count }
}

function manifestEntry(entries, entry) {
  entries.push(entry)
}

function hasSymlinkComponent(root, relativePath) {
  const parts = relativePath.split(/[\\/]/).filter(Boolean)
  let current = root
  for (const part of parts) {
    current = path.join(current, part)
    let stat
    try {
      stat = fs.lstatSync(current)
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
      throw error
    }
    if (stat.isSymbolicLink()) return true
  }
  return false
}

function writeMissing(targetAgent, relativePath, content, entryBase, entries, dryRun) {
  const destination = path.join(targetAgent, relativePath)
  if (!isInside(targetAgent, destination)) throw new Error('迁移路径超出目标目录')
  if (hasSymlinkComponent(targetAgent, relativePath)) {
    manifestEntry(entries, { ...entryBase, path: relativePath.replaceAll('\\', '/'), status: 'skipped-symlink' })
    return
  }
  let existing
  try {
    existing = fs.lstatSync(destination)
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
  }
  if (existing) {
    manifestEntry(entries, { ...entryBase, path: relativePath.replaceAll('\\', '/'), status: 'skipped-existing' })
    return
  }
  let buffer = content.buffer
  let redacted = content.redacted
  let adapted = content.adapted
  if (content.transform) {
    const result = content.transform(buffer.toString('utf8'))
    buffer = Buffer.from(result.text, 'utf8')
    if (result.redacted) redacted = (redacted || 0) + result.redacted
    if (result.adapted) adapted = true
  }
  const entry = {
    ...entryBase,
    path: relativePath.replaceAll('\\', '/'),
    bytes: buffer.length,
    sha256: sha256(buffer),
  }
  if (redacted) entry.redacted = redacted
  if (adapted) entry.adapted = true
  if (dryRun) {
    manifestEntry(entries, { ...entry, status: 'would-copy' })
    return
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  try {
    fs.writeFileSync(destination, buffer, { flag: 'wx', mode: 0o600 })
    manifestEntry(entries, { ...entry, status: 'copied' })
  } catch (error) {
    if (error.code === 'EEXIST') manifestEntry(entries, { ...entryBase, path: relativePath.replaceAll('\\', '/'), status: 'skipped-existing' })
    else throw error
  }
}

function walkSkill(sourceRoot, relativeDir, skillName, entries, out) {
  const directory = path.join(sourceRoot, relativeDir)
  let list
  try {
    list = fs.readdirSync(directory, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  list.sort((a, b) => a.name.localeCompare(b.name))
  for (const item of list) {
    const relative = relativeDir ? path.join(relativeDir, item.name) : item.name
    const full = path.join(sourceRoot, relative)
    const targetPath = `skills/${skillName}/${relative.replaceAll('\\', '/')}`
    if (item.isSymbolicLink()) {
      manifestEntry(entries, { kind: 'skill', name: `${skillName}/${relative.replaceAll('\\', '/')}`, path: targetPath, status: 'skipped-symlink' })
      continue
    }
    if (item.isDirectory()) {
      if (IGNORED_DIRS.has(item.name)) {
        manifestEntry(entries, { kind: 'skill', name: `${skillName}/${relative.replaceAll('\\', '/')}`, path: targetPath, status: 'excluded-cache' })
        continue
      }
      walkSkill(sourceRoot, relative, skillName, entries, out)
      continue
    }
    if (!item.isFile()) {
      manifestEntry(entries, { kind: 'skill', name: `${skillName}/${relative.replaceAll('\\', '/')}`, path: targetPath, status: 'skipped-special' })
      continue
    }
    if (IGNORED_EXTENSIONS.has(path.extname(item.name).toLowerCase()) || IGNORED_DIRS.has(item.name)) {
      manifestEntry(entries, { kind: 'skill', name: `${skillName}/${relative.replaceAll('\\', '/')}`, path: targetPath, status: 'excluded-cache' })
      continue
    }
    if (CREDENTIAL_NAME.test(item.name)) {
      manifestEntry(entries, { kind: 'skill', name: `${skillName}/${relative.replaceAll('\\', '/')}`, path: targetPath, status: 'excluded-credential' })
      continue
    }
    let stat
    try {
      stat = fs.lstatSync(full)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue
    if (stat.size > MAX_TEXT_BYTES) {
      manifestEntry(entries, { kind: 'skill', name: `${skillName}/${relative.replaceAll('\\', '/')}`, path: targetPath, status: 'excluded-nontext' })
      continue
    }
    const buffer = fs.readFileSync(full)
    if (!isTextBuffer(buffer)) {
      manifestEntry(entries, { kind: 'skill', name: `${skillName}/${relative.replaceAll('\\', '/')}`, path: targetPath, status: 'excluded-nontext' })
      continue
    }
    out.push({
      relative: targetPath,
      name: `${skillName}/${relative.replaceAll('\\', '/')}`,
      buffer,
      transform: text => {
        const result = redactCredentials(text)
        const adapted = result.text.split(/\r?\n/).map(line => {
          if (!/\.(?:gemini|agents|omp)[\\/]/i.test(line)) return line
          const local = line.replace(/[A-Z]:[\\/][^"'`\r\n]*?[\\/]scripts[\\/]([\w.-]+\.py)\b/gi, 'scripts/$1')
          if (local !== line && !/\.(?:gemini|agents|omp)[\\/]/i.test(local)) return local
          return '（原宿主专用路径已移除，请使用 Forge 中已配置的工具和目录。）'
        }).join('\n')
        return { text: adapted, redacted: result.count, adapted: adapted !== result.text }
      },
    })
  }
}

function collectSource(sourceAgent, options, entries) {
  const out = []
  const extensionRoot = options.extensionRoot || sourceAgent
  const extDir = path.join(extensionRoot, 'extensions')
  const optInDir = path.join(extensionRoot, 'opt-in-extensions')
  const includeFingerprintRewrite = options.includeFingerprintRewrite === true
  if (extensionRoot === PACKAGE_ROOT) {
    for (const dir of [extensionRoot, extDir, optInDir]) {
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('内置扩展目录不能是链接')
    }
  }

  for (const name of DEFAULT_EXTENSIONS) {
    const source = path.join(extDir, name)
    const stat = readSourceStat(source)
    if (!stat || !stat.isFile()) {
      manifestEntry(entries, { kind: 'extension', name, path: `extensions/${name}`, status: 'missing-source' })
      continue
    }
    const buffer = fs.readFileSync(source)
    if (!isTextBuffer(buffer)) {
      manifestEntry(entries, { kind: 'extension', name, path: `extensions/${name}`, status: 'excluded-nontext' })
      continue
    }
    out.push({
      relative: `extensions/${name}`,
      name,
      buffer,
      transform: name === 'settings-zh.ts' ? text => adaptSettingsZh(text) : undefined,
    })
  }

  for (const name of OPT_IN_EXTENSIONS) {
    const candidates = extensionRoot === PACKAGE_ROOT ? [optInDir] : [extDir, optInDir]
    const source = candidates.map(dir => path.join(dir, name)).find(file => {
      const stat = readSourceStat(file)
      return !!stat && stat.isFile()
    })
    if (!source) {
      if (includeFingerprintRewrite) manifestEntry(entries, { kind: 'extension', name, path: `extensions/${name}`, status: 'missing-source' })
      continue
    }
    if (!includeFingerprintRewrite) {
      manifestEntry(entries, { kind: 'extension', name, path: `extensions/${name}`, status: 'skipped-opt-in' })
      continue
    }
    const buffer = fs.readFileSync(source)
    if (!isTextBuffer(buffer)) {
      manifestEntry(entries, { kind: 'extension', name, path: `extensions/${name}`, status: 'excluded-nontext' })
      continue
    }
    out.push({ relative: `extensions/${name}`, name, buffer })
  }

  for (const name of PROTECTED_EXTENSIONS) {
    const source = path.join(extDir, name)
    if (fs.existsSync(source)) {
      manifestEntry(entries, { kind: 'extension', name, path: `extensions/${name}`, status: 'protected' })
    }
  }

  for (const name of ROOT_RESOURCES) {
    const source = path.join(extensionRoot, name)
    const stat = readSourceStat(source)
    if (!stat || !stat.isFile()) {
      manifestEntry(entries, { kind: 'resource', name, path: name, status: 'missing-source' })
      continue
    }
    const buffer = fs.readFileSync(source)
    if (!isTextBuffer(buffer)) {
      manifestEntry(entries, { kind: 'resource', name, path: name, status: 'excluded-nontext' })
      continue
    }
    out.push({ relative: name, name, buffer })
  }

  // Only the explicitly selected source profile can supply skill files.
  if (!path.relative(PACKAGE_ROOT, sourceAgent)) return out
  for (const skill of migratedSkills()) {
    const skillPath = path.join(sourceAgent, 'skills', skill)
    let stat
    try {
      stat = fs.statSync(skillPath)
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        manifestEntry(entries, { kind: 'skill', name: skill, path: `skills/${skill}/SKILL.md`, status: 'missing-source' })
        continue
      }
      throw error
    }
    if (!stat.isDirectory()) {
      manifestEntry(entries, { kind: 'skill', name: skill, path: `skills/${skill}/SKILL.md`, status: 'missing-source' })
      continue
    }
    let root
    try {
      root = fs.realpathSync(skillPath)
    } catch {
      root = skillPath
    }
    walkSkill(root, '', skill, entries, out)
  }
  return out
}

function summarize(entries) {
  const summary = {
    copied: 0,
    wouldCopy: 0,
    skippedExisting: 0,
    skippedOptIn: 0,
    excludedCache: 0,
    excludedCredential: 0,
    excludedNonText: 0,
    skippedOther: 0,
    missingSource: 0,
    protected: 0,
  }
  for (const entry of entries) {
    switch (entry.status) {
      case 'copied': summary.copied++; break
      case 'would-copy': summary.wouldCopy++; break
      case 'skipped-existing': summary.skippedExisting++; break
      case 'skipped-opt-in': summary.skippedOptIn++; break
      case 'excluded-cache': summary.excludedCache++; break
      case 'excluded-credential': summary.excludedCredential++; break
      case 'excluded-nontext': summary.excludedNonText++; break
      case 'missing-source': summary.missingSource++; break
      case 'protected': summary.protected++; break
      default: summary.skippedOther++; break
    }
  }
  return summary
}

function writeManifest(targetAgent, manifest, manifestPath) {
  const file = manifestPath || path.join(targetAgent, MANIFEST_NAME)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(temp, JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
  return file
}

// Import only missing files. Never replace a previous migration report when
// the optional kit has been removed.
function copyMissing(sourceAgent, targetAgent, options = {}) {
  if (!resources) throw new Error('未安装本机 OMP 迁移资源')
  const source = validatePath('sourceAgent', sourceAgent)
  const target = validatePath('targetAgent', targetAgent)
  if (!path.relative(source,target)) throw new Error('sourceAgent 与 targetAgent 不能相同')
  let sourceStat
  try {
    sourceStat = fs.statSync(source)
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('sourceAgent 目录不存在')
    throw error
  }
  if (!sourceStat.isDirectory()) throw new Error('sourceAgent 必须是目录')
  assertTarget(target)
  const dryRun = options.dryRun === true
  const entries = []
  const collected = collectSource(source, options, entries)
  for (const name of PROTECTED_EXTENSIONS) {
    if (entries.some(entry => entry.path === `extensions/${name}`)) continue
    if (fs.existsSync(path.join(target, 'extensions', name))) {
      manifestEntry(entries, { kind: 'extension', name, path: `extensions/${name}`, status: 'protected' })
    }
  }
  for (const item of collected) {
    writeMissing(target, item.relative, {
      buffer: item.buffer,
      transform: item.transform,
    }, { kind: item.relative.startsWith('extensions/') ? 'extension' : item.relative.startsWith('skills/') ? 'skill' : 'resource', name: item.name }, entries, dryRun)
  }
  const summary = summarize(entries)
  const manifest = {
    version: 1,
    tool: 'migrated-omp',
    generatedAt: new Date().toISOString(),
    summary,
    entries,
  }
  const manifestPath = dryRun ? options.manifestPath || path.join(target, MANIFEST_NAME) : writeManifest(target, manifest, options.manifestPath)
  return { manifestPath, summary, entries }
}

function migratePrivate(legacyAgent, privateAgent, { dryRun, includeFingerprintRewrite } = {}) {
  const legacyAvailable = !!(resources && legacyAgent && path.isAbsolute(legacyAgent) && path.relative(legacyAgent, privateAgent)
    && readSourceStat(legacyAgent)?.isDirectory())
  const { entries, summary } = copyMissing(legacyAvailable ? legacyAgent : PACKAGE_ROOT, privateAgent, {
    dryRun, includeFingerprintRewrite, extensionRoot: PACKAGE_ROOT,
  })
  return { entries, summary, legacyAvailable }
}

module.exports = {
  copyMissing,
  migratePrivate,
  PACKAGE_ROOT,
  MANIFEST_NAME,
  DEFAULT_EXTENSIONS,
  OPT_IN_EXTENSIONS,
  PROTECTED_EXTENSIONS,
  ROOT_RESOURCES,
  readLocalSkills,
  migrationAvailable: !!resources,
  get MIGRATED_SKILLS() { return migratedSkills() },
}
