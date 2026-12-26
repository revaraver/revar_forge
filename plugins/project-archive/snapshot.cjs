'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

const MAX_FILE = 16 * 1024 * 1024
const MAX_TOTAL = 256 * 1024 * 1024
const MAX_FILES = 10000
const windows = process.platform === 'win32'
const key = value => windows ? value.toLowerCase() : value
const ignored = new Set([
  '.git', '.hg', '.svn', '.revar', '.worktrees', 'node_modules', 'bower_components',
  '.venv', 'venv', 'env', '__pycache__', 'cache', 'caches', '.cache', '.pytest_cache',
  '.mypy_cache', '.ruff_cache', '.tox', '.nox', '.gradle', '.next', '.nuxt', '.turbo',
  '.parcel-cache', 'dist', 'dist-v2', 'build', 'target', 'out', 'coverage', 'tmp', 'temp',
  'logs', 'output', 'outputs', 'backups', '.idea', '.vs', '.ds_store', 'thumbs.db',
])
const sensitive = new Set([
  '.ssh', '.aws', '.azure', '.gnupg', '.docker', '.kube', '.config', '.npmrc', '.pypirc',
  'revar_forge-data', '.omp', '.claude', '.gemini', '.codex', 'browser_data', 'chrome-profile',
  '.netrc', '_netrc', '.gitconfig', '.git-credentials', '.envrc', '.vscode', '.history',
  'user', 'users', 'userdata', 'user_data', 'user-data', 'user data', 'profiles', 'sessions',
  'local state', 'login data', 'web data', 'local storage', 'session storage', 'indexeddb',
  'auth.json', 'auth.yaml', 'auth.yml', 'config.local', 'local.settings.json', 'keystore', 'wallet',
  'user_settings.json', 'user.default.json', 'history', 'session.json', 'sessions.json', 'profile.json',
])

function blocked(name) {
  const lower = name.toLowerCase()
  if (ignored.has(lower) || /^\.forge-runtime-|\.(?:py[co]|log|tmp|bak|swp|safetensors|ckpt|gguf)$/i.test(name)) return 'ignored'
  if (sensitive.has(lower) || /(?:^|\.)env(?:$|[._-])|^id_(?:rsa|dsa|ecdsa|ed25519)/i.test(name) ||
    /(?:^|[. _-])(?:secrets?|credentials?|passwords?|passwd|tokens?|cookies?|(?:api[ _-]?)?keys?|private(?:[ _-]?key)?|service[ _-]?account|user[ _-]?data)(?:$|[. _-])/i.test(name) ||
    /\.(?:local(?:\.[^.]+)?|pem|key|p12|pfx|jks|keystore|kdbx|ppk|sqlite3?|db)(?:$|-(?:wal|shm|journal)$)/i.test(name) ||
    /密码|凭据|密钥|私钥|私密|用户数据/.test(name)) return 'sensitive'
  return null
}

// Match common provider tokens as well as secrets in config, headers and URLs.
// Keep matches and their surrounding text out of errors and preview results.
const secretPatterns = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i,
  /\b(?:gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|sk-(?:proj-)?[\w-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,}|xox[baprs]-[\w-]{10,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/,
  /\b(?:Bearer|Authorization\s*:\s*Basic)\s+[\w.+/=~-]{6,}|\b(?:Set-Cookie|Cookie)\s*:\s*[^\s;]+=/i,
  /\b[a-z][\w+.-]{0,31}:\/\/[^\s/:@]+:[^\s/@]+@/i,
  /(?:(?:\b|_)(?:password|passwd|pwd|(?:api|access|private|secret(?:[_-]?access)?)[_-]?key|(?:(?:api|access|refresh|auth|id)[_-]?)?token|(?:client[_-]?)?secret|authorization|cookie)|密码|密钥|令牌)["'`]?\s*[:=：]\s*(?:["'`][^"'`\r\n]+["'`]|(?!process\.env\b|os\.getenv\b|os\.environ\b|null\b|undefined\b)[\w./+~-]{4,})/i,
]

function scan(text) {
  if (secretPatterns.some(pattern => pattern.test(text))) throw new Error('检测到疑似密钥、令牌或敏感文本，已阻止 GitHub 备份')
}

// Reject Windows aliases, device names and alternate streams on every platform.
function safeName(name) {
  return typeof name === 'string' && !!name && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)
}

function absolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || (windows && !/^(?:[a-z]:[\\/]|[\\/]{2}[^?.\\/])/i.test(value))) {
    throw new Error('快照需要绝对路径')
  }
  return path.resolve(value)
}

// Check each ancestor before accessing its children. Recursive mkdir would
// otherwise follow an existing junction anywhere in the destination chain.
function checkPath(target, create = false) {
  let current = path.parse(target).root
  let stat = fs.lstatSync(current)
  for (const name of target.slice(current.length).split(path.sep)) {
    if (!name) continue
    if (!safeName(name)) throw new Error('快照路径包含不安全的名称')
    current = path.join(current, name)
    stat = fs.lstatSync(current, { throwIfNoEntry: !create })
    if (!stat) {
      fs.mkdirSync(current, { mode: 0o700 })
      stat = fs.lstatSync(current)
    }
    if (stat.isSymbolicLink()) throw new Error('快照路径不能经过符号链接或目录联接')
    if ((create || current !== target) && !stat.isDirectory()) throw new Error('快照路径需要目录')
  }
  return stat
}

function filters(values = []) {
  if (!Array.isArray(values)) throw new Error('快照范围需要路径数组')
  return values.map(value => {
    if (typeof value !== 'string' || !value.trim() || /^[\\/]/.test(value)) throw new Error('快照范围需要字面相对路径')
    const parts = value.split(/[\\/]+/).filter(part => part && part !== '.')
    if (parts.some(part => !safeName(part) || /[\[\]{}]/.test(part))) throw new Error('快照范围不允许越界路径或通配符')
    return key(parts.join('/'))
  })
}

const covers = (filter, file) => !filter || file === filter || file.startsWith(filter + '/')

function readSource(file, stat) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    const opened = fs.fstatSync(fd)
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || opened.nlink !== 1) {
      throw new Error('快照期间源文件发生变化')
    }
    const data = fs.readFileSync(fd)
    if (data.length !== stat.size || fs.fstatSync(fd).mtimeMs !== stat.mtimeMs) throw new Error('快照期间源文件发生变化')
    return data
  } finally {
    fs.closeSync(fd)
  }
}

function snapshot(project, { root, preview = false, privatePaths = [] }) {
  if (!safeName(project.id)) throw new Error('无效的快照项目 ID')
  const storage = path.join(absolute(root), '.revar', 'snapshots')
  const base = path.join(storage, project.id)
  const source = absolute(project.path)
  if (key(source) === key(storage) || key(source).startsWith(key(storage) + path.sep)) throw new Error('不能将快照目录作为源项目')
  const sourceStat = checkPath(source)
  const directory = sourceStat.isDirectory()
  const github = project.policy === 'github'
  const include = filters(project.include)
  const exclude = filters(project.exclude)
  if (github && directory && (!include.length || include.includes(''))) {
    throw new Error('GitHub 目录备份必须在 include 中明确指定文件或子目录，不能选择整棵目录树')
  }
  const privateSet = new Set(privatePaths.map(value => key(absolute(value))))
  const files = []
  const skipped = {}
  const manifest = createHash('sha256')
  let bytes = 0
  let staging = null

  function skip(reason) {
    skipped[reason] = (skipped[reason] || 0) + 1
  }

  function visit(file, relative, stat) {
    const name = path.basename(file)
    const match = key(relative)
    if (!safeName(name)) return skip('unsafe')
    if (privateSet.has(key(file))) return skip('private')
    if (exclude.some(item => covers(item, match))) return skip('excluded')
    const selected = !include.length || include.some(item => covers(item, match))
    if (!selected && !include.some(item => covers(match, item))) return skip('notIncluded')
    const reason = blocked(name)
    if (reason) return skip(reason)
    stat ??= fs.lstatSync(file)
    if (stat.isSymbolicLink()) return skip('symlink')
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) {
        visit(path.join(file, child), relative ? `${relative}/${child}` : child)
      }
      return
    }
    if (!selected) return skip('notIncluded')
    if (!stat.isFile() || stat.nlink !== 1) return skip('unsafe')
    if (stat.size > MAX_FILE) return skip('large')
    if (files.length >= MAX_FILES || bytes + stat.size > MAX_TOTAL) throw new Error('快照超过 10000 个文件或 256 MiB，请缩小范围')
    if (github) scan(relative)
    const data = readSource(file, stat)
    if (github) scan(data.toString('utf8').replace(/\0+/g, ''))
    if (!preview) {
      if (!staging) {
        checkPath(base, true)
        staging = fs.mkdtempSync(path.join(base, '.tmp-'))
      }
      const target = path.join(staging, relative)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, data, { flag: 'wx', mode: stat.mode & 0o777 })
    }
    const hash = createHash('sha256').update(data).digest('hex')
    manifest.update(JSON.stringify([relative, hash]) + '\n')
    files.push(relative)
    bytes += data.length
  }

  try {
    visit(source, directory ? '' : path.basename(source), sourceStat)
    if (!preview && !files.length) throw new Error('没有可归档的源文件，请检查包含和排除范围')
    const digest = manifest.digest('hex')
    let destination = null
    if (staging) {
      // Publish a fresh version even for identical content. An old copy may
      // have been modified externally since it was created.
      destination = path.join(base, `${Date.now()}-${randomUUID()}`)
      fs.renameSync(staging, destination)
      staging = null
    }
    return { path: destination, files, bytes, digest, skipped }
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true })
  }
}

module.exports = { snapshot }
