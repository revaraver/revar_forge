import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import test from 'node:test'

// Run the actual stdio entry point with no network or session storage.
async function mockServer() {
  const { default: fs } = await import('node:fs')
  const { syncBuiltinESMExports } = await import('node:module')
  const read = fs.readFileSync
  const settings = new URL('./sidecars/comfy.local', import.meta.url)
  fs.readFileSync = (file, ...args) => {
    if (file.href !== settings.href) return read(file, ...args)
    if (!process.env.GUARD_DIR) throw Object.assign(Error('missing settings'), { code: 'ENOENT' })
    return JSON.stringify({ guardDir: process.env.GUARD_DIR })
  }
  syncBuiltinESMExports()
  const calls = []
  let time = 0
  globalThis.performance = { now: () => time }
  globalThis.fetch = async (url, { method, body, redirect }) => {
    calls.push({ url, method, body, redirect })
    const path = new URL(url).pathname
    const mode = process.env.MODE
    if (path === '/queue') return Response.json({ queue_running: [], queue_pending: [1] })
    if (path === '/forge/node_names') {
      if (mode === 'legacy') return new Response(null, { status: 404 })
      if (mode === 'timeout') return { ok: true, json() {
        time += 30001
        throw new DOMException('expired', 'AbortError')
      } }
      return Response.json(['LoadImage', 'SaveImage', 'Sampler'])
    }
    if (path === '/object_info') return Response.json({ LoadImage: {}, Sampler: {} })
    if (mode === 'offline') throw new TypeError('connection refused')
    if (mode === 'denied') return Response.json({ error: 'GPU busy' }, { status: 503 })
    if (mode === 'rejected') return Response.json({ error: 'GPU busy' })
    return Response.json({ prompt_id: 'job', number: 42, extra: true })
  }
  await import('./main.mjs')
  console.error(JSON.stringify(calls))
}

function run(requests, env = {}) {
  const input = requests.map((params, id) => JSON.stringify({ id, method: 'tools/call', params })).join('\n') + '\n'
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `(${mockServer})()`], {
    input, encoding: 'utf8', cwd: new URL('.', import.meta.url), timeout: 10000,
    env: { SystemRoot: process.env.SystemRoot || '', COMFY_SESSION_ID: 'test', ...env }
  })
  assert.ifError(child.error)
  assert.equal(child.status, 0, child.stderr)
  const logs = child.stderr.trim().split(/\r?\n/)
  const calls = JSON.parse(logs.pop())
  const results = child.stdout.trim().split('\n').map(line => {
    const { result } = JSON.parse(line)
    const text = result.content[0].text
    return result.isError ? { error: text } : JSON.parse(text)
  })
  return { calls, logs, results }
}

const workflow = { 1: { class_type: 'SaveImage', inputs: { filename_prefix: 'test' } } }
const submit = { name: 'comfy_run_raw_workflow', arguments: { workflow } }
const inspect = node_filter => ({ name: 'comfy_inspect', arguments: { node_filter } })
const guard = '17890/comfy/submit'
const installed = import.meta.dirname
for (const [label, env, target] of [
  ['no local settings', {}, '8188/prompt'],
  ['configured installation', { GUARD_DIR: installed }, process.platform === 'win32' ? guard : '8188/prompt'],
  ['missing folder', { GUARD_DIR: installed + '/absent' }, '8188/prompt'],
  ['explicit guard without local settings', { FORGE_COMFY_GUARD: '1' }, guard],
  ['custom port', { FORGE_COMFY_PORT: '8189', FORGE_COMFY_GUARD: '1' }, '8189/prompt'],
  ['explicit opt-out', { FORGE_COMFY_GUARD: '0', GUARD_DIR: installed }, '8188/prompt']
]) {
  test(`single submission with unchanged JSON and session — ${label}`, () => {
    const { calls, results } = run([submit], env)
    const forge_session = createHash('sha256').update('test').digest('hex')
    assert.deepEqual(calls, [{ url: 'http://127.0.0.1:' + target, method: 'POST', redirect: 'error',
      body: JSON.stringify({ prompt: workflow, extra_data: { forge_session } }) }])
    assert.deepEqual(results, [{ prompt_id: 'job', number: 42 }])
  })
}

test('guard errors surface without retry or direct fallback', () => {
  for (const MODE of ['denied', 'rejected', 'offline']) {
    const { calls, results } = run([submit], { MODE, FORGE_COMFY_GUARD: '1' })
    assert.deepEqual(calls.map(c => c.url), ['http://127.0.0.1:' + guard])
    assert.match(results[0].error, MODE === 'offline' ? /connection refused/ : /GPU busy/)
  }
})

test('inspect only loads names for a filter and matches case insensitively', () => {
  const { calls, results } = run([inspect(), inspect('IMAGE')])
  assert.deepEqual(calls.map(c => new URL(c.url).pathname), ['/queue', '/queue', '/forge/node_names'])
  assert.deepEqual(results, [{ running: 0, pending: 1 }, { running: 0, pending: 1, nodes: ['LoadImage', 'SaveImage'] }])
})

test('legacy server scans once while queue stays live', () => {
  const { calls, results } = run([inspect('img'), inspect('sam')], { MODE: 'legacy' })
  assert.deepEqual(calls.map(c => new URL(c.url).pathname), ['/queue', '/forge/node_names', '/object_info', '/queue'])
  assert.deepEqual(results[1].nodes, ['Sampler'])
})

test('slow body timeout reports elapsed time on stderr without triggering a scan', () => {
  const { calls, logs, results } = run([inspect('')], { MODE: 'timeout' })
  assert.equal(calls.length, 2)
  assert.match(results[0].error, /8188\/forge\/node_names.*30001 ms.*30000 ms/)
  assert.match(logs.join('\n'), /GET .*node_names 30001 ms/)
})
