'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const assets = path.join(__dirname, '..', 'plugins', 'migrated-omp')
const skills = ['fixture-tools', 'fixture-notes']

function write(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}

function fixture(t, { local, bundled = [], release = false, standalone = false } = { local: skills }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-resources-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const source = path.join(root, 'source-agent')
  const target = path.join(root, 'target-agent')
  const plugin = path.join(root, 'plugins', 'migrated-omp')
  const cli = path.join(plugin, 'migrate.cjs')
  const entry = path.join(root, 'backend', 'omp-resources.cjs')
  write(path.join(root, 'package.json'), JSON.stringify(release ? { forgeChannel: 'release' } : {}))
  if (standalone) write(path.join(root, '.forge-standalone'), 'fixture')
  write(path.join(plugin, 'resources.json'), JSON.stringify({
    extensions: ['settings-zh.ts', 'strata-native-video.ts'],
    optInExtensions: ['krill-gemini-prompt.ts'],
    protectedExtensions: ['forge-compaction.ts'],
    files: ['settings-zh-dict.json'],
    skills: bundled,
  }))
  if (local !== undefined) write(path.join(plugin, 'skills.local'), JSON.stringify(local))
  fs.mkdirSync(path.dirname(entry))
  fs.copyFileSync(path.join(__dirname, 'omp-resources.cjs'), entry)
  fs.copyFileSync(path.join(assets, 'migrate.cjs'), cli)

  write(path.join(source, 'extensions', 'settings-zh.ts'),
    'import * as os from "node:os";\nimport * as path from "node:path";\nconst AGENT_DIR = path.join(os.homedir(), ".omp", "agent");\nexport default function () {}\n')
  write(path.join(source, 'extensions', 'strata-native-video.ts'), 'export default function () {}\n')
  write(path.join(source, 'extensions', 'krill-gemini-prompt.ts'), 'export default function () { /* fingerprint rewrite */ }\n')
  write(path.join(source, 'extensions', 'forge-compaction.ts'), '// source compaction\n')
  write(path.join(source, 'settings-zh-dict.json'), '{"version":1,"tabs":{},"groups":{},"items":{}}\n')
  write(path.join(source, 'skills.local'), '["unlisted"]')
  write(path.join(source, 'skills', 'unlisted', 'SKILL.md'), 'private body\n')
  const tools = path.join(source, 'skills', 'fixture-tools')
  write(path.join(tools, 'SKILL.md'), 'Run `C:\\fixture\\.omp\\agent\\skills\\fixture-tools\\scripts\\demo.py`\n')
  write(path.join(tools, 'scripts', 'demo.py'), 'print("fixture")\n')
  write(path.join(tools, 'scripts', '__pycache__', 'demo.cpython-314.pyc'), 'binary-cache')
  write(path.join(tools, 'auth.json'), '{"token":"fixture-auth"}\n')
  write(path.join(tools, '.env'), 'TOKEN=fixture-env\n')
  write(path.join(tools, 'binary.bin'), Buffer.from([0, 1, 2, 3]))
  write(path.join(source, 'skills', 'fixture-notes', 'SKILL.md'),
    '---\nname: fixture-notes\ndescription: fixture\n---\nAuthorization: Bearer fixture-token-123\nAPI_KEY=fixture-secret-456\n')
  write(path.join(source, 'skills', 'fixture-notes', 'references', 'guide.md'), 'reference\n')
  return { root, source, target, cli, migration: require(entry) }
}

test('copyMissing copies missing whitelisted resources, adapts settings-zh, filters cache and credentials, and writes a manifest', t => {
  const { source, target, migration } = fixture(t)
  const result = migration.copyMissing(source, target)

  assert.equal(fs.readFileSync(path.join(target, 'extensions', 'settings-zh.ts'), 'utf8').includes('PI_CODING_AGENT_DIR'), true)
  assert.equal(fs.readFileSync(path.join(target, 'extensions', 'settings-zh.ts'), 'utf8').includes('path.join(os.homedir(), ".omp", "agent")'), false)
  assert.equal(fs.existsSync(path.join(target, 'extensions', 'strata-native-video.ts')), true)
  assert.equal(fs.existsSync(path.join(target, 'extensions', 'krill-gemini-prompt.ts')), false)
  assert.equal(fs.readFileSync(path.join(target, 'settings-zh-dict.json'), 'utf8'), '{"version":1,"tabs":{},"groups":{},"items":{}}\n')

  const tools = path.join(target, 'skills', 'fixture-tools')
  assert.equal(fs.readFileSync(path.join(tools, 'SKILL.md'), 'utf8'), 'Run `scripts/demo.py`\n')
  assert.equal(fs.existsSync(path.join(tools, 'scripts', 'demo.py')), true)
  assert.equal(fs.existsSync(path.join(target, 'skills', 'fixture-notes', 'references', 'guide.md')), true)
  assert.equal(fs.existsSync(path.join(tools, 'scripts', '__pycache__')), false)
  assert.equal(fs.existsSync(path.join(tools, 'auth.json')), false)
  assert.equal(fs.existsSync(path.join(tools, '.env')), false)
  assert.equal(fs.existsSync(path.join(tools, 'binary.bin')), false)
  assert.equal(fs.existsSync(path.join(target, 'skills', 'unlisted')), false)
  assert.equal(fs.existsSync(path.join(target, 'extensions', 'forge-compaction.ts')), false)

  const notes = fs.readFileSync(path.join(target, 'skills', 'fixture-notes', 'SKILL.md'), 'utf8')
  assert.equal(notes.includes('fixture-token-123'), false)
  assert.equal(notes.includes('fixture-secret-456'), false)
  assert.equal(notes.includes('<REDACTED>'), true)
  assert.equal(fs.readFileSync(path.join(source, 'skills', 'fixture-notes', 'SKILL.md'), 'utf8').includes('fixture-token-123'), true)

  assert.equal(result.manifestPath, path.join(target, migration.MANIFEST_NAME))
  const manifest = JSON.parse(fs.readFileSync(result.manifestPath, 'utf8'))
  assert.equal(manifest.summary.copied, result.summary.copied)
  assert.equal(manifest.summary.copied, 7)
  assert.equal(manifest.summary.excludedCache, 1)
  assert.equal(manifest.summary.excludedCredential, 2)
  assert.equal(manifest.summary.excludedNonText, 1)
  assert.equal(manifest.summary.skippedOptIn, 1)
  assert.equal(manifest.summary.protected, 1)
  assert.ok(manifest.entries.some(entry => entry.path === 'extensions/krill-gemini-prompt.ts' && entry.status === 'skipped-opt-in'))
  assert.ok(manifest.entries.some(entry => entry.path === 'extensions/forge-compaction.ts' && entry.status === 'protected'))
  assert.ok(manifest.entries.some(entry => entry.path === 'skills/fixture-notes/SKILL.md' && entry.status === 'copied' && entry.redacted > 0))
  assert.equal(JSON.stringify(manifest).includes('fixture-token-123'), false)
  assert.equal(JSON.stringify(manifest).includes('fixture-auth'), false)
})

test('source without a local list and release with stray lists never discover profile skills', t => {
  for (const options of [{}, { release: true, standalone: true, bundled: skills, local: ['../outside'] }]) {
    const { source, target, migration } = fixture(t, options)
    const result = migration.copyMissing(source, target, { includeFingerprintRewrite: true })
    assert.deepEqual(migration.MIGRATED_SKILLS, [])
    assert.equal(result.entries.some(entry => entry.kind === 'skill'), false)
    assert.equal(fs.existsSync(path.join(target, 'skills')), false)
    assert.equal(fs.existsSync(path.join(target, 'extensions', 'krill-gemini-prompt.ts')), true)
  }
})

test('local allowlist rejects paths before copying anything', t => {
  const { source, target, migration } = fixture(t, { local: ['../outside'] })
  assert.throws(() => migration.copyMissing(source, target), /技能目录名/)
  assert.equal(fs.existsSync(target), false)
})

test('development package only migrates names embedded by the build', t => {
  const { source, target, migration } = fixture(t, { standalone: true, bundled: ['fixture-tools'], local: ['unlisted'] })
  migration.copyMissing(source, target)
  assert.deepEqual(fs.readdirSync(path.join(target, 'skills')), ['fixture-tools'])
})

test('copyMissing never overwrites existing custom files and copies opt-in fingerprint rewrite only when requested', t => {
  const { source, target, migration: { copyMissing } } = fixture(t)
  write(path.join(target, 'extensions', 'settings-zh.ts'), '// user custom settings-zh\n')
  write(path.join(target, 'extensions', 'forge-compaction.ts'), '// managed custom compaction\n')
  write(path.join(target, 'skills', 'fixture-notes', 'SKILL.md'), '---\nname: fixture-notes\ndescription: custom\n---\nkeep me\n')

  const result = copyMissing(source, target, { includeFingerprintRewrite: true })
  assert.equal(fs.readFileSync(path.join(target, 'extensions', 'settings-zh.ts'), 'utf8'), '// user custom settings-zh\n')
  assert.equal(fs.readFileSync(path.join(target, 'extensions', 'forge-compaction.ts'), 'utf8'), '// managed custom compaction\n')
  assert.equal(fs.readFileSync(path.join(target, 'skills', 'fixture-notes', 'SKILL.md'), 'utf8'), '---\nname: fixture-notes\ndescription: custom\n---\nkeep me\n')
  assert.equal(fs.existsSync(path.join(target, 'extensions', 'krill-gemini-prompt.ts')), true)
  assert.equal(fs.existsSync(path.join(target, 'extensions', 'strata-native-video.ts')), true)
  assert.ok(result.summary.skippedExisting >= 2)

  const before = fs.readFileSync(path.join(target, 'extensions', 'strata-native-video.ts'), 'utf8')
  const second = copyMissing(source, target)
  assert.equal(second.summary.copied, 0)
  assert.equal(fs.readFileSync(path.join(target, 'extensions', 'strata-native-video.ts'), 'utf8'), before)
  assert.equal(fs.readFileSync(path.join(target, 'extensions', 'settings-zh.ts'), 'utf8'), '// user custom settings-zh\n')
})

test('packaged assets are independently importable and the module has no load-time side effects', t => {
  const { target, migration } = fixture(t, {})
  assert.equal(fs.existsSync(target), false)
  const result = migration.copyMissing(assets, target)
  assert.equal(result.summary.copied, 3)
  const settings = fs.readFileSync(path.join(target, 'extensions', 'settings-zh.ts'), 'utf8')
  assert.equal(settings.includes('PI_CODING_AGENT_DIR'), true)
  assert.equal(fs.existsSync(path.join(target, 'extensions', 'strata-native-video.ts')), true)
  assert.equal(fs.existsSync(path.join(target, 'settings-zh-dict.json')), true)
  assert.equal(fs.existsSync(path.join(target, 'extensions', 'krill-gemini-prompt.ts')), false)
  assert.equal(fs.existsSync(path.join(target, 'extensions', 'forge-compaction.ts')), false)
  assert.equal(result.summary.skippedOptIn, 1)
})

test('private migration without an original profile offers only bundled files, with prompt rewriting opt-in', t => {
  const { root, source, target, migration } = fixture(t, { standalone: true, bundled: skills })
  const pkg = migration.PACKAGE_ROOT
  for (const name of ['extensions/settings-zh.ts', 'extensions/strata-native-video.ts', 'settings-zh-dict.json']) {
    write(path.join(pkg, name), fs.readFileSync(path.join(source, name)))
  }
  write(path.join(pkg, 'skills/fixture-tools/SKILL.md'), 'never import from the bundle')
  write(path.join(pkg, 'extensions/krill-gemini-prompt.ts'), 'unlisted')
  write(path.join(pkg, 'opt-in-extensions/krill-gemini-prompt.ts'), 'trusted optional extension')
  const missing = path.join(root, 'absent')
  const preview = migration.migratePrivate(missing, target, { dryRun: true })
  assert.equal(preview.legacyAvailable, false)
  assert.equal(preview.summary.wouldCopy, 3)
  assert.equal(preview.summary.skippedOptIn, 1)
  assert(!preview.entries.some(entry => entry.kind === 'skill'))
  assert(!fs.existsSync(target))
  migration.migratePrivate(null, target, {})
  const optional = path.join(target, 'extensions/krill-gemini-prompt.ts')
  assert(!fs.existsSync(optional))
  const result = migration.migratePrivate(missing, target, { includeFingerprintRewrite: true })
  assert.equal(result.summary.copied, 1)
  assert.equal(fs.readFileSync(optional, 'utf8'), 'trusted optional extension')
  assert(!fs.existsSync(path.join(target, 'skills')))
  assert(!fs.existsSync(missing))
  const present = migration.migratePrivate(source, target, { dryRun: true })
  assert.equal(present.legacyAvailable, true)
  assert(present.entries.some(entry => entry.kind === 'skill' && entry.status === 'would-copy'))
})

test('manual installation never writes extensions through a redirected destination directory', t => {
  const { root, source, target, migration } = fixture(t, {})
  const outside = path.join(root, 'outside')
  fs.mkdirSync(outside)
  fs.mkdirSync(target)
  fs.symlinkSync(outside, path.join(target, 'extensions'), 'junction')
  const result = migration.copyMissing(source, target, { includeFingerprintRewrite: true })
  assert.deepEqual(fs.readdirSync(outside), [])
  assert(result.entries.some(entry => entry.path === 'extensions/krill-gemini-prompt.ts' && entry.status === 'skipped-symlink'))
})

test('migration entry rejects relative paths and its CLI requires an explicit target', t => {
  const { root, source, target, cli, migration: { copyMissing } } = fixture(t)
  assert.throws(() => copyMissing('relative/source', target), /绝对路径/)
  assert.throws(() => copyMissing(source, 'relative/target'), /绝对路径/)
  const missing = spawnSync(process.execPath, [cli], { encoding: 'utf8' })
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /--target/)
  const out = path.join(root, 'cli-target')
  const run = spawnSync(process.execPath, [cli, '--source', source, '--target', out, '--json'], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  const summary = JSON.parse(run.stdout)
  assert.equal(summary.summary.copied, 7)
  assert.deepEqual(fs.readdirSync(path.join(out, 'skills')).sort(), [...skills].sort())
  assert.equal(fs.existsSync(path.join(out, 'extensions', 'forge-compaction.ts')), false)
})
