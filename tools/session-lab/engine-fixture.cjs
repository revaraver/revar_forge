'use strict'

const assert = require('node:assert/strict')
const {spawn} = require('node:child_process')
const {randomUUID} = require('node:crypto')
const {once} = require('node:events')
const fs = require('node:fs/promises')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const {respond, text} = require('../../backend/fuse-smoke.cjs')

const engine = path.resolve(__dirname, '../../.forge-runtime-standalone/runtime/omp/fomp.exe')
const pinned = path.resolve(__dirname, '../engine/pinned.yml')
const model = 'demo-local/demo-root'

async function profile(base, cwd, port) {
  const agent = path.join(base, '.omp', 'agent')
  const tmp = path.join(base, 'tmp')
  const data = path.join(base, 'data')
  for (const dir of [agent, cwd, tmp, data]) await fs.mkdir(dir, {recursive:true})
  await fs.writeFile(path.join(agent, 'config.yml'), JSON.stringify({
    setupVersion:3, startup:{setupWizard:false},
    modelRoles:{default:model, fast:model, tiny:model, task:model},
    tools:{commands:false}, task:{speculativeLaunch:false, completionProbe:false, crossInstance:false},
    compaction:{enabled:false, idleEnabled:false, asyncEnabled:false}, retry:{enabled:false}
  }))
  await fs.writeFile(path.join(agent, 'models.yml'), JSON.stringify({providers:{'demo-local':{
    api:'openai-completions', apiKey:'offline', baseUrl:`http://127.0.0.1:${port}/v1`,
    models:[{id:'demo-root', name:'demo-root', contextWindow:128000, maxTokens:32768,
      input:['text'], reasoning:false, cost:{input:0, output:0, cacheRead:0, cacheWrite:0}}]
  }}}))
  // Inherit neither provider credentials nor user configuration from the host.
  const windows = process.env.SystemRoot
  const system = path.join(windows, 'System32')
  return {
    SystemRoot:windows, WINDIR:windows, PATH:system, ComSpec:path.join(system, 'cmd.exe'),
    HOME:base, USERPROFILE:base, APPDATA:base, LOCALAPPDATA:base, TEMP:tmp, TMP:tmp,
    PI_CONFIG_DIR:'.omp', PI_CODING_AGENT_DIR:agent, PI_CONFIG_FILES:pinned,
    ANTIGRAVITY_GEMINI_DIR:path.join(base, '.gemini'), FORGE_DATA:data,
    HTTP_PROXY:'http://127.0.0.1:1', HTTPS_PROXY:'http://127.0.0.1:1',
    NO_PROXY:'127.0.0.1,localhost', GIT_CONFIG_NOSYSTEM:'1'
  }
}

function run(cwd, env, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(engine, args, {cwd, env, windowsHide:true, stdio:['ignore','pipe','pipe']})
    let tail = '', failure
    const timer = setTimeout(() => {
      failure = new Error('fomp timed out after 35 seconds')
      if (child.exitCode === null) child.kill()
    }, 35000)
    for (const pipe of [child.stdout, child.stderr]) {
      pipe.setEncoding('utf8').on('data', chunk => { tail = (tail + chunk).slice(-1600) })
    }
    child.on('error', error => { failure = error })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (failure) reject(failure)
      else if (code !== 0) reject(new Error(`fomp exited ${signal || code}\n${tail}`))
      else resolve()
    })
  })
}

async function runRpc(cwd,env,args,prompt,onSettled) {
  const child=spawn(engine,[...args,'--mode','rpc-ui'],{cwd,env,windowsHide:true,stdio:['pipe','pipe','pipe'],timeout:35000})
  const closed=once(child,'close')
  child.stderr.resume()
  let settled=false, result=false
  try {
    for await (const line of require('node:readline').createInterface({input:child.stdout,crlfDelay:Infinity})) {
      const frame=JSON.parse(line)
      if (frame.type==='ready') child.stdin.write(JSON.stringify({type:'prompt',id:'turn',message:prompt})+'\n')
      if (frame.type==='response') assert.ok(frame.success,'RPC command rejected')
      if (frame.type==='prompt_result') result=true
      if (!settled && result && (frame.type==='session_settled' || frame.sessionSettled)) {
        settled=true
        await onSettled()
        child.stdin.end()
      }
    }
  } finally {
    child.stdin.end()
    const [code]=await closed
    assert.equal(code,0,'RPC did not close cleanly')
  }
  assert.ok(settled,'RPC did not settle')
}

async function files(dir) {
  const result = []
  for (const entry of await fs.readdir(dir, {withFileTypes:true})) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) result.push(...await files(file))
    else if (entry.isFile()) result.push(file)
  }
  return result
}

async function history(dir, id) {
  const matches = []
  for (const file of await files(dir)) {
    if (!file.endsWith('.jsonl')) continue
    const rows = (await fs.readFile(file, 'utf8')).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    if (rows.some(row => row.type === 'session' && row.id === id)) matches.push({file, rows})
  }
  assert.equal(matches.length, 1, `Expected one session ${id} under --session-dir`)
  return matches[0]
}

async function withEngine(callback) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-session-lab-'))
  const cwd = path.join(base, 'work')
  let active, pending, closed = false
  const server = http.createServer(async (req, res) => {
    try {
      if (!active || req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
      const current = active
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        raw += chunk
        if (raw.length > 8 * 1024 * 1024) return res.writeHead(413).end()
      }
      const body = JSON.parse(raw)
      const user = body.messages.findLast(message => message.role === 'user')
      const content = user?.content
      const received = Array.isArray(content) ? content.some(part => part.text === current.prompt) : content === current.prompt
      if (body.model !== 'demo-root' || !received) {
        return res.writeHead(400).end()
      }
      current.query = JSON.stringify(body.messages)
      respond(res, body, text(current.reply))
    } catch { res.writeHead(400).end() }
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const env = await profile(base, cwd, server.address().port)
    const root = await fs.realpath(base)
    async function execute({dir, id, prompt, resume = false, onSettled}) {
      assert.match(id, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)
      assert.ok(typeof prompt === 'string' && prompt.trim())
      dir = path.resolve(base, dir)
      const relative = path.relative(base, dir)
      assert.ok(relative && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative), 'dir must be inside base')
      // Check each component before creating anything below it (including junctions).
      let parent = root
      for (const part of relative.split(path.sep)) {
        parent = path.join(parent, part)
        if (!resume) await fs.mkdir(parent).catch(e => { if (e.code !== 'EEXIST') throw e })
        assert.ok((await fs.lstat(parent)).isDirectory(), 'Expected a directory inside the fixture')
      }
      const previous = resume ? await history(dir, id) : null
      if (!resume) assert.equal((await fs.readdir(dir)).length, 0, 'First turn requires an empty directory')
      active = {prompt, reply:`MOCK_${randomUUID()}`}
      const args=['--session-dir', dir, resume ? '--resume' : '--session-id', id,
        '--model', model, '--no-tools', '--no-extensions', '--no-skills', '--no-context-files',
        '--no-rules', '--no-lsp', '--no-pty', '--no-prewalk', '--no-title']
      if (onSettled) await runRpc(cwd,env,args,prompt,onSettled)
      else await run(cwd,env,[...args,'-p','--',prompt])
      const {query, reply} = active
      assert.ok(query, 'Loopback did not receive the prompt')
      const {file, rows} = await history(dir, id)
      if (previous) assert.equal(file, previous.file)
      const assistant = rows.findLast(row => row.message?.role === 'assistant')?.message
      assert.ok(assistant?.content.some(part => part.type === 'text' && part.text === reply),
        'Missing mock assistant reply in session')
      const exit = rows.findLast(row => row.customType === 'session_exit')
      assert.equal(exit?.data.kind, 'normal', 'Missing normal session exit')
      return {file, query, reply}
    }
    async function turn(options) {
      assert.ok(!closed && !pending, 'Await each turn inside withEngine')
      pending = execute(options)
      try { return await pending } finally { pending = active = undefined }
    }
    return await callback({base, cwd, turn})
  } finally {
    closed = true
    if (pending) await pending.catch(() => {})
    server.close()
    server.closeAllConnections()
    await fs.rm(base, {recursive:true, force:true, maxRetries:8, retryDelay:200})
  }
}

module.exports = {withEngine}

if (require.main === module) {
  withEngine(async ({base, turn}) => {
    const dir = path.join(base, 'sessions')
    const id = randomUUID()
    const prompt = `FIRST_${randomUUID()}`
    const initial = new Set(await files(base))
    const first = await turn({dir, id, prompt})
    const second = await turn({dir, id, prompt:`NEXT_${randomUUID()}`, resume:true})
    assert.equal(second.file, first.file)
    assert.ok(second.query.includes(prompt) && second.query.includes(first.reply), 'Missing prior turn in request')
    const extraFiles = [], profileFiles = []
    for (const file of await files(base)) {
      if (initial.has(file) || file === first.file) continue
      if (file.startsWith(dir + path.sep)) extraFiles.push(path.relative(dir, file))
      else profileFiles.push(path.relative(base, file))
    }
    return {turns:2, id, file:path.relative(dir, first.file), extraFiles, profileFiles}
  }).then(result => console.log(JSON.stringify(result)), error => {
    console.error(String(error.stack || error).slice(0, 2200))
    process.exitCode = 1
  })
}
