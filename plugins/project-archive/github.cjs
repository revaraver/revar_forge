'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const childProcess = require('node:child_process')

const OWNER_ERROR = '远端分支归属标记不匹配或备份树已被其他人修改，已停止备份'
const SNAPSHOT_ERROR = '快照文件不安全、缺失或内容已变化，请重新生成快照'
const REPO = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i

function commands(cwd, timeoutMs) {
  // In particular, inherit neither the caller's index/object store nor URL
  // rewrites, filters, hooks, tracing or credential helpers from Git config.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GIT_|GH_DEBUG$)/i.test(name)))
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(cwd, 'empty.gitconfig'),
    GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'https', GIT_TERMINAL_PROMPT: '0',
    GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1',
  })
  const deadline = Date.now() + (Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 120000)
  function run(command, args, failure, input, allowMissing) {
    const timeout = deadline - Date.now()
    if (timeout <= 0) throw new Error('GitHub 备份超时')
    const result = childProcess.spawnSync(command, args, {
      cwd, env, timeout, input, encoding: 'utf8', windowsHide: true, shell: false,
    })
    // Never expose child output or argv in errors, including auth failures.
    if (result.error?.code === 'ETIMEDOUT') throw new Error('GitHub 备份超时')
    if (result.error?.code === 'ENOENT') throw new Error(`未找到 ${command}，请先安装并配置 Git 和 GitHub CLI`)
    if (allowMissing && !result.error && result.status === 2) return null
    if (result.error || result.status !== 0) throw new Error(failure)
    return result.stdout.trimEnd()
  }
  function git(args, input, failure = '无法生成 Git 备份对象', allowMissing = false) {
    return run('git', [
      '-c', 'user.name=revar Forge', '-c', 'user.email=project-archive@revar.invalid',
      '-c', 'credential.helper=!gh auth git-credential', '-c', 'http.followRedirects=false', ...args,
    ], failure, input, allowMissing)
  }
  function requirePrivate(repo) {
    const failure = '无法确认 GitHub 私有仓库，请检查仓库名和 gh 登录权限'
    const output = run('gh', ['api', '--hostname', 'github.com', `repos/${repo}`], failure)
    let info
    try { info = JSON.parse(output) } catch { throw new Error(failure) }
    if (info?.full_name?.toLowerCase() !== repo || info.private !== true || info.visibility !== 'private') {
      throw new Error('仅允许备份到指定的现有 GitHub 私有仓库')
    }
    if (info.archived || info.disabled || info.permissions?.push === false) throw new Error('GitHub 仓库不可写')
  }
  return { git, requirePrivate }
}

// Validate the same manifest that snapshot.cjs scanned, then bind the exact
// bytes to the object IDs Git writes. No checkout, pathspecs or git add.
function snapshotTree(git, snapshot) {
  const { files, path: root } = snapshot
  if (typeof root !== 'string' || !path.isAbsolute(root) || /[\r\n]/.test(root) ||
      !Array.isArray(files) || !files.length) throw new Error(SNAPSHOT_ERROR)
  const manifest = createHash('sha256')
  const paths = [], ids = [], index = []
  const dirs = new Set()
  let bytes = 0
  try {
    if (!fs.lstatSync(root).isDirectory()) throw new Error(SNAPSHOT_ERROR)
    for (const file of files) {
      const parts = file.split('/')
      if (parts.some(part => !part || /[\\:\x00-\x1f]|[. ]$|^\.git$/i.test(part))) throw new Error(SNAPSHOT_ERROR)
      let dir = root
      for (let i = 0; i < parts.length - 1; i++) {
        dir = path.join(dir, parts[i])
        if (dirs.has(dir)) continue
        if (!fs.lstatSync(dir).isDirectory()) throw new Error(SNAPSHOT_ERROR)
        dirs.add(dir)
      }
      const absolute = path.join(root, file)
      const stat = fs.lstatSync(absolute)
      if (!stat.isFile() || stat.nlink !== 1 || bytes + stat.size > snapshot.bytes) throw new Error(SNAPSHOT_ERROR)
      const data = fs.readFileSync(absolute)
      bytes += data.length
      const hash = createHash('sha256').update(data).digest('hex')
      manifest.update(JSON.stringify([file, hash]) + '\n')
      const id = createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex')
      ids.push(id)
      paths.push(absolute)
      index.push(`${stat.mode & 0o100 ? '100755' : '100644'} ${id}\t${file}\0`)
    }
  } catch { throw new Error(SNAPSHOT_ERROR) }
  if (bytes !== snapshot.bytes || manifest.digest('hex') !== snapshot.digest) throw new Error(SNAPSHOT_ERROR)
  const stored = git(['hash-object', '-w', '--no-filters', '--stdin-paths'], paths.join('\n') + '\n')
  if (stored !== ids.join('\n')) throw new Error(SNAPSHOT_ERROR)
  git(['update-index', '-z', '--index-info'], index.join(''))
  return git(['write-tree'])
}

function publish(project, snapshot, options = {}) {
  const { id, branch, repo: name, policy } = project
  if (policy !== 'github' || typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) ||
      branch !== `forge-archive/${id}`) throw new Error('仅允许明确授权的 GitHub 项目备份分支 forge-archive/<id>')
  if (typeof name !== 'string' || !REPO.test(name) || /(?:\/\.{1,2}|\.git)$/i.test(name)) {
    throw new Error('GitHub 仓库名必须为 owner/name')
  }
  const repo = name.toLowerCase()
  const url = `https://github.com/${repo}`
  const remote = `${url}.git`, ref = `refs/heads/${branch}`
  const result = (sha, unchanged) => ({ ref: sha, url: `${url}/commit/${sha}`, unchanged })
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archive-'))
  try {
    const { git, requirePrivate } = commands(cwd, options.timeoutMs)
    function head() {
      const failure = '无法核对 GitHub 备份分支'
      const out = git(['ls-remote', '--exit-code', '--refs', remote, ref], undefined, failure, true)
      if (out === null) return null
      const sha = out.slice(0, 40)
      if (!/^[0-9a-f]{40}$/.test(sha) || out !== `${sha}\t${ref}`) throw new Error(failure)
      return sha
    }
    // Bind the marker to this project and the complete snapshot subtree.
    // Rebuilding the root also catches unrelated files beside the marker.
    function archiveTree(tree) {
      const marker = JSON.stringify({ format: 'revar-forge/project-archive/1', repo, id, tree }) + '\n'
      const blob = git(['hash-object', '-w', '--stdin'], marker)
      return git(['mktree'], `100644 blob ${blob}\t.forge-archive.json\n040000 tree ${tree}\tsnapshot\n`, OWNER_ERROR)
    }
    git(['init', '--bare', '--quiet', '--template=', '--object-format=sha1', '.'])
    const tree = snapshotTree(git, snapshot)
    requirePrivate(repo)
    const previous = head()
    if (previous) {
      git(['fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', remote, ref], undefined, '读取 GitHub 备份分支失败')
      if (git(['rev-parse', '--verify', 'FETCH_HEAD']) !== previous) throw new Error('远端备份分支已变化，请重试')
      const old = git(['rev-parse', '--verify', `${previous}:snapshot`], undefined, OWNER_ERROR)
      if (archiveTree(old) !== git(['rev-parse', '--verify', `${previous}^{tree}`])) throw new Error(OWNER_ERROR)
      if (old === tree) return result(previous, true)
    }
    const commit = git(['commit-tree', archiveTree(tree), ...(previous ? ['-p', previous] : [])], `Archive ${id}\n`)
    git(['push', '--quiet', remote, `${commit}:${ref}`], undefined, 'GitHub 推送失败，请检查写权限或远端分支变化')
    if (head() !== commit) throw new Error('GitHub 推送后的远端提交校验失败')
    return result(commit, false)
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
}

module.exports = { publish }
