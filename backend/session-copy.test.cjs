'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { join, dirname } = require('node:path')
const { createHash } = require('node:crypto')
const { copySessions } = require('../tools/engine/session-copy.cjs')

const a = '01912345-6789-7abc-8def-000000000001'
const b = '01912345-6789-7abc-8def-000000000002'
const c = '01912345-6789-7abc-8def-000000000003'
const main = 'sessions/--project--/renamed.jsonl'
const side = main.slice(0, -6)
const second = 'sessions/other/second.jsonl'
const line = value => JSON.stringify(value) + '\n'
const header = id => line({ type: 'session', id, cwd: 'project' })
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const ref = digest => `blob:sha256:${digest}`

function write(file, bytes) {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, bytes)
}

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'forge-session-copy-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), target = join(root, 'target')
  const src = path => join(source, path), dst = path => join(target, path)
  return { source, target, src, dst, run: (ids = [a]) => copySessions({ source, target, ids }) }
}

test('只按头部 ID 选择，保留原始字节、旁系目录、嵌套日志和去重后的真实 blob', t => {
  const { src, dst, run } = fixture(t)
  const binary = Buffer.from([0, 255, 1, 2, 3])
  const hashes = [sha(binary), sha('child'), sha('metadata')]
  for (const [index, bytes] of [binary, 'child', 'metadata'].entries()) write(src(`blobs/${hashes[index]}`), bytes)
  const fake = ref(sha('nonexistent'))
  const prefix = '\uFEFF' + line({ type: 'title', title: '私有标题', pad: ' '.repeat(4400) }) + header(a) +
    line({ type: 'message', content: [{ data: ref(hashes[0]) }, { text: `正文提到 ${fake}` }],
      [fake]: false, other: [fake + 'extra', JSON.stringify({ data: fake })] }).replace('\n', '\r\n')
  const torn = prefix + '{"text":"未完成","blob":"' + fake + '"'
  write(src(main), torn)
  write(src(`sessions/decoy/${a}.jsonl`), header(b))
  write(src(second), line({ type: 'message', id: a }) + header(a))
  write(src('sessions/ignored/deeper/child.jsonl'), header(a))
  write(src(`sessions/--project--/renamed.jsonl.tmp`), header(a))
  const child = line({ data: [[ref(hashes[0]), { image: ref(hashes[1]) }]] })
  const childLog = `${side}/jobs/child/worker.jsonl`
  write(src(childLog), Buffer.concat([Buffer.from(child + '{"partial":"'), Buffer.from([0xe6, 0x9c])]))
  write(src(`${side}/metadata.json`), JSON.stringify({ list: [ref(hashes[2])] }))
  write(src(`${side}/binary.dat`), binary)
  write(src(`${side}/raw.txt`), fake)
  fs.mkdirSync(src(`${side}/empty`))
  for (const name of ['.lock', 'worker.lock', 'p.lock/owner', 'a.tmp-123', '.cache.123.tmp', 'tmp/b.jsonl', 'draft~']) {
    write(src(`${side}/${name}`), line({ data: fake }))
  }
  fs.utimesSync(src(main), 1600000000, 1600000000)
  const original = fs.statSync(src(main)).mtimeMs
  const report = run([a, a.toUpperCase()])
  assert.equal(report.ok, true, JSON.stringify(report))
  assert.deepEqual(report.items, [{ id: a, path: main, status: 'copied' }])
  assert.equal(report.counts.blobsCopied, 3)
  assert.equal(report.counts.filesCopied, 5)
  assert.doesNotMatch(JSON.stringify(report), /私有标题|正文|未完成/)
  assert.deepEqual(fs.readdirSync(dst('sessions')), ['--project--'])
  assert.deepEqual(fs.readdirSync(dst(side)).sort(), ['binary.dat', 'empty', 'jobs', 'metadata.json', 'raw.txt'])
  assert.equal(fs.readFileSync(dst(main), 'utf8'), prefix)
  assert.equal(fs.readFileSync(dst(childLog), 'utf8'), child)
  assert.deepEqual(fs.readFileSync(dst(`${side}/binary.dat`)), binary)
  for (const hash of hashes) assert.equal(sha(fs.readFileSync(dst(`blobs/${hash}`))), hash)
  assert.equal(fs.readFileSync(src(main), 'utf8'), torn)
  assert.equal(fs.statSync(src(main)).mtimeMs, original)
  assert.equal(fs.statSync(dst(main)).mtimeMs, original)
  const before = fs.statSync(dst(main))
  const again = run()
  assert.equal(again.items[0].status, 'skipped')
  assert.equal(again.counts.filesSkipped, 5)
  assert.equal(again.counts.blobsSkipped, 3)
  assert.equal(again.counts.filesCopied, 0)
  assert.equal(fs.statSync(dst(main)).ino, before.ino)
  assert.equal(fs.statSync(dst(main)).mtimeMs, before.mtimeMs)
  fs.appendFileSync(dst(main), 'target only')
  assert.equal(fs.readFileSync(src(main), 'utf8'), torn)
})

test('无效参数拒绝，空列表不扫描，缺失 ID、伪头部和重复源不触发写入', t => {
  const { source, target, src, run } = fixture(t)
  for (const ids of [undefined, a, [a, '../'], [null], Array(1)]) {
    assert.throws(() => copySessions({ source, target, ids }), TypeError)
  }
  for (const [from, to] of [['.', target], [source, '..'], [source, source], [source, src('nested')], [src('nested'), source]]) {
    assert.throws(() => copySessions({ source: from, target: to, ids: [a] }), TypeError)
  }
  assert.deepEqual(run([]).items, [])
  write(src(main), header(a))
  write(src(second), header(a))
  write(src(`sessions/other/${b}.jsonl`), header(c))
  write(src('sessions/other/decoy.jsonl'), line({ type: 'message', id: b }) + header(b))
  const report = run([a, b, c])
  assert.deepEqual(report.items.map(item => item.status), ['conflict', 'missing', 'blocked'])
  assert.equal(report.ok, false)
  assert.equal(fs.existsSync(target), false)
})

test('完整末行没有换行符也保留，损坏的中间行禁止发布且不暴露正文', t => {
  const { src, dst, target, run } = fixture(t)
  const valid = header(a) + JSON.stringify({ text: '中文'.repeat(60000) })
  write(src(main), valid)
  write(src(`${side}/log.jsonl`), header(b) + 'secret broken row\n' + line({ text: 'later' }))
  const bad = run()
  assert.equal(bad.items[0].reason, 'invalid_jsonl')
  assert.doesNotMatch(JSON.stringify(bad), /secret|later/)
  assert.equal(fs.existsSync(target), false)
  write(src(`${side}/log.jsonl`), header(b))
  assert.equal(run().ok, true)
  assert.equal(fs.readFileSync(dst(main), 'utf8'), valid)
})

test('主日志和子日志缺失的 blob 按摘要去重报告，源摘要错误也阻止整批写入', t => {
  const { src, target, run } = fixture(t)
  const first = sha('one'), next = sha('two')
  write(src(main), header(a) + line({ data: ref(first) }))
  write(src(`${side}/nested/log.jsonl`), line({ refs: [ref(first), ref(next)] }))
  write(src(second), header(b) + line({ data: ref(next) }))
  const missing = run([a, b])
  assert.deepEqual(missing.missingBlobs.sort(), [first, next].sort())
  assert.equal(missing.counts.missingBlobs, 2)
  assert.deepEqual(missing.items.map(item => item.blobErrors.length), [2, 1])
  assert.equal(fs.existsSync(target), false)
  write(src(`blobs/${first}`), 'wrong')
  write(src(`blobs/${next}`), 'two')
  const corrupt = run([b, a])
  assert.equal(corrupt.items[1].reason, 'blob_hash_mismatch')
  assert.equal(corrupt.items[0].status, 'blocked')
  assert.equal(fs.existsSync(target), false)
  write(src(`blobs/${first}`), 'one')
  const ok = run([a, b])
  assert.equal(ok.counts.copied, 2)
  assert.equal(ok.counts.blobsCopied, 2)
})

for (const [label, location, content] of [
  ['主日志', main, header(a) + line({ text: 'different' })],
  ['旁系文件', `${side}/nested/file`, 'different'],
  ['blob', `blobs/${sha('one')}`, 'two'],
  ['其他 bucket 同 ID', 'sessions/elsewhere/renamed.jsonl', line({ type: 'title' }) + header(a)],
  ['相同 bucket 不同路径同 ID', 'sessions/--project--/other.jsonl', header(a)]
]) test(`${label} 冲突在写入任何会话之前发现`, t => {
  const { src, dst, target, run } = fixture(t)
  write(src(second), header(b))
  write(src(main), header(a) + line({ data: ref(sha('one')) }))
  write(src(`blobs/${sha('one')}`), 'one')
  write(src(`${side}/nested/file`), 'original')
  write(dst(location), content)
  const before = fs.readdirSync(target, { recursive: true })
  const report = run([b, a])
  assert.deepEqual(report.items.map(item => item.status), ['blocked', 'conflict'])
  assert.equal(report.counts.filesCopied, 0)
  assert.deepEqual(fs.readdirSync(target, { recursive: true }), before)
  assert.equal(fs.readFileSync(dst(location), 'utf8'), content)
})

test('源目录链接跳过，目标目录链接禁止写入，即使指向空目录', t => {
  const { src, dst, run } = fixture(t)
  write(src(main), header(a))
  write(src('outside/other.jsonl'), header(a))
  fs.mkdirSync(src(side))
  fs.symlinkSync(src('outside'), src(`${side}/linked`), 'junction')
  fs.symlinkSync(src('outside'), src('sessions/fake'), 'junction')
  fs.mkdirSync(dst('sessions'), { recursive: true })
  fs.symlinkSync(src('outside'), dst('sessions/--project--'), 'junction')
  assert.equal(run().items[0].status, 'conflict')
  assert.deepEqual(fs.readdirSync(src('outside')), ['other.jsonl'])
  fs.unlinkSync(dst('sessions/--project--'))
  assert.equal(run().ok, true)
  assert.deepEqual(fs.readdirSync(dst(side)), [])
})

test('已有的复制锁阻止整批写入，且不由本次调用删除', t => {
  const { src, dst, run } = fixture(t)
  write(src(main), header(a))
  write(src(second), header(b))
  const lock = dst(`sessions/.copy-${a}.lock`)
  write(lock, 'other writer')
  const result = run([b, a])
  assert.equal(result.items[0].status, 'blocked')
  assert.equal(result.items[1].reason, 'copy_in_progress')
  assert.deepEqual(fs.readdirSync(dst('sessions')), [`.copy-${a}.lock`])
  assert.equal(fs.readFileSync(lock, 'utf8'), 'other writer')
})

test('blob 目录链接不作为摘要的来源或写入位置', t => {
  const { src, dst, target, run } = fixture(t)
  const digest = sha('blob')
  write(src(main), header(a) + line({ data: ref(digest) }))
  write(src(`outside/${digest}`), 'blob')
  fs.symlinkSync(src('outside'), src('blobs'), 'junction')
  assert.equal(run().ok, false)
  assert.equal(fs.existsSync(target), false)
  fs.unlinkSync(src('blobs'))
  write(src(`blobs/${digest}`), 'blob')
  fs.mkdirSync(target)
  fs.mkdirSync(src('untouched'))
  fs.symlinkSync(src('untouched'), dst('blobs'), 'junction')
  assert.equal(run().ok, false)
  assert.deepEqual(fs.readdirSync(src('untouched')), [])
  assert.equal(fs.existsSync(dst(main)), false)
})

test('已存在的相同主日志保持不变，补齐旁系文件和 blob 后再次运行跳过', t => {
  const { src, dst, run } = fixture(t)
  const data = Buffer.alloc(600000, 96), digest = sha(data)
  const log = header(a) + line({ data: ref(digest) })
  write(src(main), log)
  write(dst(main), log)
  write(src(`${side}/nested/large.bin`), data)
  write(dst(`${side}/local`), 'keep')
  write(src(`blobs/${digest}`), data)
  const before = fs.statSync(dst(main))
  const { counts } = run()
  assert.equal(counts.filesCopied, 1)
  assert.equal(counts.filesSkipped, 1)
  assert.equal(counts.blobsCopied, 1)
  assert.equal(fs.statSync(dst(main)).ino, before.ino)
  assert.equal(fs.statSync(dst(main)).mtimeMs, before.mtimeMs)
  assert.deepEqual(fs.readFileSync(dst(`${side}/nested/large.bin`)), data)
  assert.equal(fs.readFileSync(dst(`${side}/local`), 'utf8'), 'keep')
  assert.deepEqual(fs.readFileSync(dst(`blobs/${digest}`)), data)
  assert.equal(run().items[0].status, 'skipped')
})

test('预检结束后另一 bucket 写入同 ID 会话，发布时复查并移除自建锁', t => {
  const { src, dst, run } = fixture(t)
  write(src(main), header(a))
  const flush = fs.fsyncSync
  t.mock.method(fs, 'fsyncSync', fd => {
    flush(fd)
    write(dst(second), header(a))
  })
  const result = run()
  assert.equal(result.items[0].reason, 'id_at_other_path')
  assert.equal(fs.readFileSync(dst(second), 'utf8'), header(a))
  assert.deepEqual(fs.readdirSync(dst('sessions')).sort(), ['--project--', 'other'])
  assert.deepEqual(fs.readdirSync(dirname(dst(main))), [])
})

test('预检后源追加不混入快照，源改写不能发布，失败后可重跑', t => {
  const { src, dst, run } = fixture(t)
  write(src(main), header(a))
  write(src(second), header(b))
  const original = fs.openSync
  let writes = 0
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (flags === 'wx' && ++writes === 1) {
      fs.appendFileSync(src(main), line({ text: 'later' }))
      write(src(second), header(c))
    }
    return original(file, flags, ...args)
  })
  const result = run([a, b])
  assert.equal(result.items[1].reason, 'source_changed')
  assert.equal(fs.readFileSync(dst(main), 'utf8'), header(a))
  assert.deepEqual(fs.readdirSync(dirname(dst(second))), [])
  write(src(second), header(b))
  assert.equal(run([b]).ok, true)
  assert.equal(run().items[0].status, 'conflict')
  assert.equal(fs.readFileSync(dst(main), 'utf8'), header(a))
})

test('原子发布不覆盖并发出现的目标，清除临时文件，主日志最后发布', t => {
  const { src, dst, run } = fixture(t)
  write(src(main), header(a))
  write(src(`${side}/file`), 'dependency')
  const link = fs.linkSync
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === dst(main)) {
      assert.equal(fs.readFileSync(dst(`${side}/file`), 'utf8'), 'dependency')
      assert.equal(fs.readFileSync(from, 'utf8'), header(a))
      write(to, 'concurrent')
    }
    return link(from, to)
  })
  assert.equal(run().items[0].status, 'conflict')
  assert.equal(fs.readFileSync(dst(main), 'utf8'), 'concurrent')
  assert.deepEqual(fs.readdirSync(dirname(dst(main))).sort(), ['renamed', 'renamed.jsonl'])
})
