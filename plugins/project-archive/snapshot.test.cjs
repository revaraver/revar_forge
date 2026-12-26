'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { snapshot } = require('./snapshot.cjs')

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'forge-snapshot-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const source = path.join(dir, 'project')
  const root = path.join(dir, 'archive')
  const project = { id: 'tools-1', path: source, policy: 'snapshot', include: [], exclude: [] }
  const versions = path.join(root, '.revar', 'snapshots', project.id)
  function put(name, content = name) {
    const file = path.join(source, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
    return file
  }
  return { dir, source, root, project, versions, put }
}

test('preview hashes the same bytes and names as a source-only snapshot without creating storage', t => {
  const { root, project, versions, put } = fixture(t)
  const script = put('脚本/main.py', '你好\n')
  put('asset.bin', Buffer.from([0, 128, 255]))
  const preview = snapshot(project, { root, preview: true })
  assert.equal(preview.path, null)
  assert.equal(fs.existsSync(root), false)
  assert.deepEqual(preview.files, ['asset.bin', '脚本/main.py'])
  assert.equal(preview.bytes, Buffer.byteLength('你好\n') + 3)
  assert.match(preview.digest, /^[0-9a-f]{64}$/)
  const first = snapshot(project, { root })
  assert.deepEqual({ ...first, path: null }, preview)
  assert.equal(path.dirname(first.path), versions)
  assert.deepEqual(fs.readdirSync(first.path).sort(), ['asset.bin', '脚本'])
  assert.deepEqual(fs.readdirSync(path.join(first.path, '脚本')), ['main.py'])
  assert.deepEqual(fs.readFileSync(path.join(first.path, 'asset.bin')), Buffer.from([0, 128, 255]))
  const copy = path.join(first.path, '脚本', 'main.py')
  fs.writeFileSync(copy, 'tampered')
  assert.equal(fs.readFileSync(script, 'utf8'), '你好\n')
  const second = snapshot(project, { root })
  assert.equal(second.digest, preview.digest)
  assert.equal(fs.readFileSync(path.join(second.path, '脚本', 'main.py'), 'utf8'), '你好\n')
  fs.writeFileSync(script, '再见\n')
  const changed = snapshot(project, { root })
  assert.notEqual(changed.digest, preview.digest)
  assert.equal(fs.readFileSync(path.join(second.path, '脚本', 'main.py'), 'utf8'), '你好\n')
  fs.renameSync(script, path.join(path.dirname(script), 'other.py'))
  assert.notEqual(snapshot(project, { root, preview: true }).digest, changed.digest)
})

test('a single script defaults to its basename even for GitHub, and still respects exclusions', t => {
  const { root, project, put } = fixture(t)
  project.policy = 'github'
  project.path = put('nested/tool.ps1', 'Write-Host hello')
  put('nested/sibling.ps1')
  const saved = snapshot(project, { root })
  assert.deepEqual(saved.files, ['tool.ps1'])
  assert.equal(fs.readFileSync(path.join(saved.path, 'tool.ps1'), 'utf8'), 'Write-Host hello')
  project.exclude = ['tool.ps1']
  assert.deepEqual(snapshot(project, { root, preview: true }).files, [])
  assert.throws(() => snapshot(project, { root }), /没有可归档/)
})

test('literal selection is recursive, de-duplicated and respects private project boundaries', t => {
  const { root, project, source, put } = fixture(t)
  put('src/tool/main.py')
  put('src/tool/sub/child.py')
  put('src/tool/sub-extra/other.py')
  put('src/tools/unrelated.py')
  put('src/tool/dev/debug.py')
  const child = put('src/tool/separate.py')
  put('root.txt')
  project.policy = 'github'
  project.include = ['src\\tool', 'src/tool/main.py', './root.txt']
  project.exclude = ['src/tool/dev/']
  const privatePaths = [path.join(source, 'src', 'tool', 'sub'), child]
  const result = snapshot(project, { root, privatePaths })
  assert.deepEqual(result.files, ['root.txt', 'src/tool/main.py', 'src/tool/sub-extra/other.py'])
  assert.equal(result.skipped.private, 2)
  assert.equal(result.skipped.excluded, 1)
  assert.equal(fs.existsSync(path.join(result.path, 'src', 'tool', 'sub')), false)
})

test('GitHub requires a narrow explicit selection and rejects path escapes and patterns before writing', t => {
  const { root, project, put } = fixture(t)
  put('index.js')
  project.policy = 'github'
  for (const include of [[], ['.'], ['././'], ['index.js', '.'], [''], ['*'], ['src/**/*.js'], ['?.js'],
    ['../x'], ['src\\..\\x'], ['/x'], ['C:\\x'], ['C:foo'], ['\\\\host\\share'], ['index.js:ads'], ['con.txt']]) {
    assert.throws(() => snapshot({ ...project, include }, { root }), /include|路径|范围/)
  }
  for (const id of ['.', '..', '../x', 'a\\b', 'NUL', 'id.', 'x:alternate']) {
    assert.throws(() => snapshot({ ...project, id, include: ['index.js'] }, { root }), /ID/)
  }
  assert.throws(() => snapshot({ ...project, include: ['index.js'], exclude: ['../x'] }, { root }), /路径/)
  assert.equal(fs.existsSync(root), false)
})

test('source defaults protect credentials, local data, build products, nested archives and oversized files', t => {
  const { root, project, put } = fixture(t)
  for (const name of ['.git/config', '.revar/snapshots/old/file', 'node_modules/mod/index.js', 'build/x',
    '__pycache__/x', 'src/a.pyc', '.env.production', 'credentials.json', 'config.local.json', 'id_rsa',
    'src/server.pem', 'db.sqlite-wal', 'Login Data', 'user/default/settings.json', '.ssh/config', '用户数据/a',
    'production.env', 'keys.json', 'revar_forge-data/data/scopes.json', '.omp/agent/models.yml']) put(name)
  fs.truncateSync(put('large.bin'), 17 * 1024 * 1024)
  put('src/main.py')
  const result = snapshot(project, { root })
  assert.deepEqual(result.files, ['src/main.py'])
  assert.equal(result.skipped.large, 1)
  assert.ok(result.skipped.ignored > 0)
  assert.ok(result.skipped.sensitive > 0)
  const explicit = { ...project, include: ['.env.production', '.git/config', 'src/server.pem'] }
  assert.deepEqual(snapshot(explicit, { root, preview: true }).files, [])
})

test('links cannot import external files or redirect snapshot storage', t => {
  const { dir, root, source, project, put } = fixture(t)
  const outside = path.join(dir, 'outside')
  fs.mkdirSync(outside)
  const external = path.join(outside, 'external.py')
  fs.writeFileSync(external, 'external')
  put('ok.py')
  const link = path.join(source, 'alias')
  fs.symlinkSync(outside, link, 'junction')
  fs.linkSync(external, path.join(source, 'hard.py'))
  const preview = snapshot(project, { root, preview: true })
  assert.deepEqual(preview.files, ['ok.py'])
  assert.equal(preview.skipped.symlink, 1)
  for (const file of [link, path.join(link, 'external.py')]) {
    assert.throws(() => snapshot({ ...project, path: file }, { root }), /链接|联接/)
  }
  fs.mkdirSync(root)
  fs.symlinkSync(outside, path.join(root, '.revar'), 'junction')
  assert.throws(() => snapshot(project, { root }), /链接|联接/)
  assert.deepEqual(fs.readdirSync(outside), ['external.py'])
})

test('GitHub scans previews and writes, redacts errors and cleans a partially written version', t => {
  const { root, project, versions, put } = fixture(t)
  project.policy = 'github'
  project.include = ['src']
  put('src/a.js', '// Basic settings\nconst apiKey = process.env.API_KEY')
  const stable = snapshot(project, { root })
  const marker = 'hiddenValue1234567890'
  for (const content of [`api_key = "${marker}"`, `SECRET_KEY=${marker}`, `Authorization: Bearer ${marker}`, `ghp_${marker}`,
    `https://someone:${marker}@example.org`, `-----BEGIN OPENSSH PRIVATE KEY-----\n${marker}`,
    Buffer.from(`{"password":"${marker}"}`, 'utf16le')]) {
    put('src/z.txt', content)
    for (const preview of [true, false]) {
      assert.throws(() => snapshot(project, { root, preview }), error => {
        assert.match(error.message, /敏感文本/)
        assert.ok(!error.message.includes(marker))
        return true
      })
    }
    assert.deepEqual(fs.readdirSync(versions), [path.basename(stable.path)])
  }
})
