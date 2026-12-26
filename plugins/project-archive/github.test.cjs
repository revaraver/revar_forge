'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const childProcess = require('node:child_process')
const { snapshot } = require('./snapshot.cjs')
const { publish } = require('./github.cjs')

const spawn = childProcess.spawnSync
const repo = 'example/archives', branch = 'forge-archive/demo', ref = `refs/heads/${branch}`
const project = { id: 'demo', policy: 'github', repo, branch, include: ['src'] }
const visible = { full_name: repo, private: true, visibility: 'private' }

// Real Git, with the transport restricted to local files even if a URL differs.
// No invocation of gh, no credentials, and no access to a user's Git config.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-github-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const bare = path.join(root, 'remote.git'), source = path.join(root, 'project')
  fs.mkdirSync(bare)
  fs.mkdirSync(path.join(source, 'src'), { recursive: true })
  const file = path.join(source, 'src', '示例 文件.txt')
  fs.writeFileSync(file, 'hello\r\n')
  const take = () => snapshot({ ...project, path: source }, { root })
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'empty'), GIT_ALLOW_PROTOCOL: 'file' })
  function git(args, input) {
    const result = spawn('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
      cwd: bare, env, encoding: 'utf8', input, windowsHide: true,
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  git(['init', '--bare', '--quiet', '--template=', '--object-format=sha1', '.'])
  const empty = git(['mktree'], '').trim()
  function otherCommit(target, tree = empty, parent) {
    const sha = git(['commit-tree', tree, ...(parent ? ['-p', parent] : [])], 'Other work\n').trim()
    git(['update-ref', target, sha])
    return sha
  }
  const main = otherCommit('refs/heads/main')
  const remote = { info: visible }
  t.mock.method(childProcess, 'spawnSync', (command, args, opts) => {
    if (command === 'gh') return remote.failure || { status: 0, stdout: JSON.stringify(remote.info) }
    assert.equal(command, 'git')
    const local = args.map(value => value === `https://github.com/${repo}.git` ? bare : value)
    if (args.includes('push')) remote.beforePush?.()
    const result = spawn('git', local, { ...opts, env: { ...opts.env, GIT_ALLOW_PROTOCOL: 'file' } })
    if (args.includes('push') && result.status === 0) remote.afterPush?.()
    return result
  })
  const head = (target = ref) => git(['rev-parse', '--verify', target]).trim()
  return { root, source, file, take, git, head, main, remote, otherCommit, empty }
}

test('拒绝未授权的策略、仓库和分支', () => {
  for (const change of [{ policy: 'local' }, { policy: 'snapshot' }, { policy: undefined }, { branch: '' },
    { branch: 'main' }, { branch: 'forge-archive/other' }, { id: '../b', branch: 'forge-archive/../b' }]) {
    assert.throws(() => publish({ ...project, ...change }, {}), /备份分支/)
  }
  for (const name of ['', 'file:///tmp/x', 'https://github.com/a/b', 'a/b.git', 'a/..', 'a/b/c',
    '-c/arg', 'a/b;echo', 'a/b\n', 'a@github.com/x', 'a/b?param']) {
    assert.throws(() => publish({ ...project, repo: name }, {}), /owner\/name/)
  }
})

test('仅备份清单字节，重复发布无提交，增删仅更新隔离分支，不触碰用户索引', t => {
  const { root, source, file, take, git, head, main } = fixture(t)
  const src = path.dirname(file)
  fs.writeFileSync(path.join(src, '.gitignore'), '*.txt\n')
  fs.writeFileSync(path.join(src, '.gitattributes'), '*.txt text eol=lf\n')
  const old = path.join(src, 'old.js')
  fs.writeFileSync(old, 'first')
  const first = take()
  fs.writeFileSync(path.join(first.path, '.env'), 'unlisted')
  const index = path.join(root, 'user.index')
  fs.writeFileSync(index, 'user index')
  const original = process.env.GIT_INDEX_FILE
  process.env.GIT_INDEX_FILE = index
  t.after(() => {
    if (original === undefined) delete process.env.GIT_INDEX_FILE
    else process.env.GIT_INDEX_FILE = original
  })
  const created = publish(project, first)
  assert.match(created.ref, /^[a-f0-9]{40}$/)
  assert.deepEqual(created, { ref: head(), url: `https://github.com/${repo}/commit/${head()}`, unchanged: false })
  assert.equal(git(['rev-list', '--parents', '-1', ref]).trim(), created.ref)
  assert.equal(git(['show', `${ref}:snapshot/src/示例 文件.txt`]), 'hello\r\n')
  assert.equal(git(['show', `${ref}:snapshot/src/old.js`]), 'first')
  assert.deepEqual(publish(project, take()), { ...created, unchanged: true })
  fs.unlinkSync(old)
  fs.writeFileSync(file, 'second')
  const changed = publish(project, take())
  assert.equal(changed.unchanged, false)
  assert.equal(changed.ref, head())
  assert.equal(head(`${ref}^`), created.ref)
  assert.equal(git(['show', `${ref}:snapshot/src/示例 文件.txt`]), 'second')
  const files = git(['ls-tree', '-rz', '--name-only', ref]).split('\0').filter(Boolean)
  assert.deepEqual(files, ['.forge-archive.json', 'snapshot/src/.gitattributes', 'snapshot/src/.gitignore', 'snapshot/src/示例 文件.txt'])
  assert.equal(head('refs/heads/main'), main)
  assert.equal(fs.readFileSync(index, 'utf8'), 'user index')
  assert.equal(fs.existsSync(path.join(source, '.git')), false)
})

test('检测快照篡改和越界，不上传变化后的内容', t => {
  const { take, git } = fixture(t)
  const copy = take()
  fs.writeFileSync(path.join(copy.path, copy.files[0]), 'other\r\n')
  assert.throws(() => publish(project, copy), /快照/)
  assert.throws(() => publish(project, { ...copy, files: ['../outside'] }), /快照/)
  assert.equal(git(['for-each-ref', ref]), '')
})

test('不可见、非私有、重定向和只读仓库均不写入，鉴权失败和超时不回显敏感输出', t => {
  const { take, remote, git } = fixture(t)
  const copy = take()
  for (const info of [{ private: false, visibility: 'public' }, { visibility: 'internal' },
    { full_name: 'other/archive' }, { archived: true }, { permissions: { push: false } }]) {
    remote.info = { ...visible, ...info }
    assert.throws(() => publish(project, copy), /私有仓库|不可写/)
  }
  remote.failure = { status: 1, stdout: 'sensitive', stderr: 'sensitive' }
  assert.throws(() => publish(project, copy), error => /登录权限/.test(error.message) && !error.message.includes('sensitive'))
  remote.failure = { status: null, error: { code: 'ETIMEDOUT', message: 'sensitive' } }
  assert.throws(() => publish(project, copy), error => /超时/.test(error.message) && !error.message.includes('sensitive'))
  assert.equal(git(['for-each-ref', ref]), '')
})

test('已有同名非工具分支不能覆盖', t => {
  const { take, otherCommit, head } = fixture(t)
  const existing = otherCommit(ref)
  assert.throws(() => publish(project, take()), /归属/)
  assert.equal(head(), existing)
})

test('保留原标记但添加根文件或改写快照子树时必须拒绝', t => {
  const { take, git, otherCommit, head, empty } = fixture(t)
  const copy = take()
  const { ref: first } = publish(project, copy)
  const tree = git(['ls-tree', first])
  const blob = git(['hash-object', '-w', '--stdin'], 'other').trim()
  for (const entries of [tree + `100644 blob ${blob}\tother.txt\n`, tree.replace(/tree [0-9a-f]+\tsnapshot/, `tree ${empty}\tsnapshot`)]) {
    const changed = otherCommit(ref, git(['mktree'], entries).trim(), first)
    assert.throws(() => publish(project, copy), /归属/)
    assert.equal(head(), changed)
  }
})

test('推送前竞争写入不能被强推覆盖，推送后分支变化不能被报告为成功', t => {
  const { take, head, remote, otherCommit, git } = fixture(t)
  const copy = take()
  let raced
  remote.beforePush = () => { raced = otherCommit(ref) }
  assert.throws(() => publish(project, copy), /推送失败/)
  assert.equal(head(), raced)
  delete remote.beforePush
  git(['update-ref', '-d', ref, raced])
  remote.afterPush = () => { raced = otherCommit(ref) }
  assert.throws(() => publish(project, copy), /校验失败/)
  assert.equal(head(), raced)
})
