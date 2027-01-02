'use strict'

const net = require('node:net')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { pathToFileURL } = require('node:url')
const { restoreToken, keyOf, local, inside, real, targets, snapshot, reverse, compare, viewDiff, install, limit } = require('./change-files.cjs')
const { candidates, parameters, metadata, preview } = require('./change-artifacts.cjs')
const changeStore = require('./change-store.cjs')
const { pluginRoots } = require('./plugin-catalog.cjs')
const writing = tool => ['write', 'edit', 'apply_patch', 'fuse_deliver'].includes(tool)
const reading = tool => ['read', 'forge_audio_read', 'forge_video_read', 'video_read', 'grep', 'glob', 'find', 'web_search', 'ask', 'wait', 'todo', 'task', 'search', 'fetch', 'forge_workspace', 'fuse_dispatch', 'fuse_control', 'fuse_workers', 'fuse_cancel_worker'].includes(tool)
const timestampMs = t => Number(t) || Date.parse(t) || Date.now()
const cleanTitle = message => {
  const content = typeof message.content === 'string' ? message.content : message.content?.find?.(block => block.type === 'text')?.text
  return content?.replace(/<system-reminder[^>]*>[\s\S]*?<\/system-reminder>/g, '').trim().split('\n', 1)[0].slice(0, 96) || '会话修改'
}
function session({ id, sid, cwd }) {
  sid ||= id
  if (!sid || typeof sid !== 'string' || !cwd || !path.isAbsolute(cwd) || /^[\\/]{2}/.test(cwd)) throw Error('请打开本地工作目录')
  return { id: id || sid, sid, cwd, project: keyOf(path.resolve(cwd)) }
}
function turnOf(message) {
  const timestamp = message.timestamp
  return { turn: String(timestamp ?? randomUUID()), title: cleanTitle(message), timestamp }
}
function normalizeScope(cwd, scope, project) {
  const result = { readOnly: !!scope.readOnly }
  for (const key of ['allowed', 'protected']) {
    if (!Array.isArray(scope[key]) || scope[key].length > 120) throw Error('每项最多添加 120 条路径')
    result[key] = [...new Set(scope[key].filter(Boolean).map(raw => {
      const file = local(cwd, raw)
      if (!file) throw Error(`请填写本地文件或目录的完整路径：${raw}`)
      return real(file)
    }))]
  }
  if (project) {
    const { days, capacity } = scope
    if (!Number.isInteger(days) || days < 1 || days > 365 || !Number.isInteger(capacity) || capacity < 4 || capacity > 4096) throw Error('保留时间应为 1–365 天，容量为 4–4096 MiB')
    Object.assign(result, { days, capacity })
  }
  return result
}

module.exports = function changes({ dataDir, broadcast, call, fuseParent }) {
  const store = changeStore(dataDir)
  const { installed } = pluginRoots(dataDir)
  const workers = new Map(), parents = new Map(), pending = new Map(), channels = new Set()
  let memory = 0, closed = false, bridgeError
  function notify(state) { broadcast({ type: 'changes', id: state.id, sid: state.sid, project: state.project }) }
  function stateFor(ref) {
    const { id, sid, project, cwd } = session(ref)
    let state = workers.get(id)
    if (!state || state.sid !== sid || state.project !== project) {
      state = { id, sid, project, cwd, turn: randomUUID(), title: '会话修改', args: new Map() }
      workers.set(id, state)
    }
    return state
  }
  function policies({ project, sid }) {
    const root=fuseParent?.(sid)
    return [store.policy(project, ''),store.policy(project,sid),...(root?[store.policy(project,root)]:[])]
  }
  function check(context, tool, parsed) {
    const scopes = policies(context)
    if (scopes.some(s => s.readOnly)) throw Error('本项目或会话启用了只读研究模式')
    const restricted = scopes.some(s => s.protected.length || s.allowed.length)
    if (!writing(tool) && tool !== '恢复') {
      if (restricted) throw Error(`文件保护已启用，无法核实 ${tool} 的全部写入路径，已阻止执行`)
      return
    }
    if (restricted && parsed.unknown) throw Error('编辑目标无法完整解析，已阻止写入')
    for (const file of parsed.paths) {
      if (inside(file, dataDir)) {
        if (!inside(file, installed) || !path.relative(installed, file)) throw Error('禁止编辑 revar_forge 后台数据文件')
      } else if (!restricted && tool !== '恢复') continue
      real(file)
      for (const scope of scopes) {
        if (scope.protected.some(root => inside(file, root))) throw Error(`文件受保护：${file}`)
        if (scope.allowed.length && !scope.allowed.some(root => inside(file, root))) throw Error(`路径不在允许修改的范围：${file}`)
      }
    }
  }
  function forget(key) {
    const item = pending.get(key)
    if (item) { memory -= item.bytes; pending.delete(key) }
    return item
  }
  function capture(context, key, tool, args, expected, hook) {
    const parsed = targets(context.toolCwd || context.cwd, args)
    if (hook) check(context, tool, parsed)
    if (parsed.paths.length > 128) throw Error('单次修改超过 128 个文件，请分批操作')
    if (!parsed.paths.length) return {}
    forget(key)
    if (pending.size >= 256) throw Error('待完成的写入过多，请在本批完成后重试')
    if(hook && (fuseParent?.(context.sid)||[...pending.values()].some(p=>fuseParent?.(p.context.sid)))) {
      const files=new Set(parsed.paths.map(keyOf))
      for(const item of pending.values())if(item.entries.some(entry=>files.has(keyOf(entry.file))))throw Error('另一个任务正在修改同一文件，等它完成后请重新读取文件')
    }
    const entries = [], warnings = []
    let bytes = 0
    for (const file of parsed.paths) {
      try {
        const before = snapshot(file)
        if (memory + bytes + before.size > 24 * limit) throw Error('并行快照容量已满')
        bytes += before.size
        entries.push({ file, before })
        const prior = store.latest(context.project, file)
        if (prior && !prior.note && prior.new !== before.hash) warnings.push(`检测到其他修改：${file}`)
      } catch (error) {
        entries.push({ file, note: error.message })
        warnings.push(`无法建立恢复点：${file}`)
      }
    }
    if (parsed.deletion) warnings.unshift('将删除或移动文件')
    if (entries.length >= 8) warnings.unshift(`将一次修改 ${entries.length} 个文件`)
    const { id, sid, project, turn, timestamp, title } = context
    pending.set(key, { context: { id, sid, project, turn, timestamp, title, tool }, entries, bytes, hook, parsed, expected, start: Date.now() })
    memory += bytes
    if (hook && warnings.length) return { confirm: [...warnings.slice(0, 6), ...parsed.paths.slice(0, 10), '确认允许本次操作？'].join('\n') }
    return {}
  }
  function finish(key, failed) {
    const item = forget(key)
    if (!item) return
    const { context, entries, expected } = item
    context.time = Date.now()
    context.started = item.start
    let changed = false
    store.transaction(() => {
      for (const entry of entries) {
        const { file, before } = entry
        let after, note = entry.note
        if (!note) {
          try { after = snapshot(file) } catch (error) { note = error.message }
        }
        if (failed && (note || before.hash === after.hash)) continue
        if (!note && expected && after.hash !== expected && before.hash !== after.hash) note = '磁盘内容与工具写入结果不一致，已停用恢复'
        if (store.record(context, file, before || {}, after || {}, note)) changed = true
      }
      if (changed) { store.prune(context.project); store.trimArtifacts(context.sid) }
    })
    if (changed) notify(context)
  }
  function handle(packet) {
    const { worker, sid, cwd, child, phase, tool } = packet
    const current = parents.get(worker)
    const id = current?.sid === sid ? current.id : workers.has(sid) ? sid : worker || sid
    const parent = child ? current : stateFor({ id, sid, cwd })
    if (!parent) throw Error('无法确认父会话的文件保护规则')
    if (!child) parents.set(worker, parent)
    parent.hook = true
    if (phase === 'ready') { notify(parent); return {} }
    const key = JSON.stringify([sid, packet.key])
    if (phase === 'before') {
      if (reading(tool)) return {}
      if (!writing(tool)) { check(parent, tool); return {} }
      return capture({ ...parent, toolCwd: cwd }, key, tool, packet.args, packet.expected, true)
    }
    if (phase === 'recheck') {
      const item = pending.get(key)
      if (!item) throw Error('操作已过期')
      check(parent, item.context.tool, item.parsed)
      for (const { file, before } of item.entries) {
        if (before && snapshot(file).hash !== before.hash) { forget(key); throw Error(`等待确认时文件已变化：${file}`) }
      }
    } else if (phase === 'after') finish(key, packet.failed)
    else if (phase === 'cancel') forget(key)
    return {}
  }

  // One short-lived connection per awaited hook. Only the daemon can commit a
  // restoration. This pipe accepts capture/policy messages, never restore IPC.
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\forge-changes-${randomUUID()}` : path.join(dataDir, `changes-${randomUUID()}.sock`)
  const server = net.createServer(socket => {
    channels.add(socket)
    socket.once('close', () => channels.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(15000, () => socket.destroy())
    socket.setEncoding('utf8')
    let input = ''
    socket.on('data', part => {
      input += part
      if (input.length > 4 * limit) return socket.destroy()
      if (!input.includes('\n')) return
      socket.pause()
      try { socket.end(JSON.stringify(handle(JSON.parse(input)))) }
      catch (error) { socket.end(JSON.stringify({ error: error.message })) }
    })
  })
  server.on('error', error => { bridgeError = error.message })
  server.listen(pipe).unref()
  process.env.FORGE_CHANGES_PIPE = pipe
  const sweep = setInterval(() => {
    const cutoff = Date.now() - 3600000
    for (const [key, item] of pending) if (item.start < cutoff) forget(key)
    try { store.expire() } catch (error) { report({}, error) }
  }, 3600000).unref()

  function indexMessage(state, message) {
    const { role, timestamp, toolName, toolCallId } = message
    if (role === 'user' && message.attribution !== 'agent') Object.assign(state, turnOf(message))
    if (role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) if (block.type === 'toolCall') {
        const args = block.arguments
        state.args.set(block.id, { timestamp, params: parameters(args), paths: writing(block.name) ? targets(state.cwd, args).paths : [] })
        if (state.args.size > 128) state.args.delete(state.args.keys().next().value)
      }
    }
    if (!['assistant', 'toolResult'].includes(role) || message.isError || reading(toolName)) return false
    // Legacy names apply only to recorded messages, never to the live read-only allowlist.
    if (['forge_chat', 'forge_schedule', 'orbit_chat', 'orbit_workspace'].includes(toolName)) return false
    const source = role === 'assistant' ? '引用' : toolName || '工具'
    const args = state.args.get(toolCallId)
    if (toolCallId) state.args.delete(toolCallId)
    const context = { ...state, time: timestampMs(timestamp), timestamp: role === 'assistant' ? timestamp : args?.timestamp ?? state.timestamp ?? timestamp }
    let changed = false
    for (const file of candidates(state.cwd, message, args?.paths)) {
      let info
      try { info = metadata(file) } catch { continue } // A path in prose need not exist.
      if (store.artifact(context, file, info.size, source, args?.params)) changed = true
    }
    return changed
  }
  function remember(id, value) {
    if (!value?.cwd || !value.sid) return
    const current = stateFor({ id, sid: value.sid, cwd: value.cwd })
    const messages = value.messages || []
    const user = messages.findLast(m => m.role === 'user' && m.attribution !== 'agent')
    if (user) Object.assign(current, turnOf(user))
    const history = { ...current, args: new Map(), timestamp: undefined }
    const ticket = current.indexing = Symbol()
    let cursor = Math.max(0, messages.length - 3000), changed = false
    function step() {
      if (closed || current.indexing !== ticket || workers.get(id) !== current) return
      try {
        const end = Math.min(messages.length, cursor + 18)
        store.transaction(() => {
          while (cursor < end) if (indexMessage(history, messages[cursor++])) changed = true
        })
        if (cursor < messages.length) setImmediate(step)
        else if (changed) { store.trimArtifacts(history.sid); notify(history) }
      } catch (error) { report(current, error) }
    }
    setImmediate(step)
  }
  function report(state, error) {
    broadcast({ type: 'changes', id: state.id, sid: state.sid, error: error.message })
  }
  function observe(event) {
    if (closed) return
    const { type, id, frame } = event
    try {
      if (type === 'worker') {
        if (event.closed) {
          const old = workers.get(id)
          workers.delete(id)
          if (old) for (const [key, item] of pending) if (item.context.sid === old.sid) forget(key)
          if (old && event.sid) for (const [key, value] of parents) if (value === old) parents.delete(key)
        } else if (event.cwd && event.sid) {
          stateFor(event).busy = !!event.busy
        }
        return
      }
      if (type !== 'rpc' || !frame) return
      const state = workers.get(id)
      if (!state) return
      if (frame.type === 'message_end' && frame.message) {
        if (indexMessage(state, frame.message)) { store.trimArtifacts(state.sid); notify(state) }
      }
      if (frame.type === 'session_settled') {
        for (const [key, item] of pending) if (item.context.sid === state.sid) forget(key)
      }
      if (!frame.toolCallId || state.hook) return
      // Older workers without the extension can only offer best-effort history.
      const key = JSON.stringify([state.sid, frame.toolCallId])
      if (frame.type === 'tool_execution_start' && writing(frame.toolName)) capture(state, key, frame.toolName, frame.args, undefined, false)
      if (frame.type === 'tool_execution_end' && pending.has(key)) finish(key, frame.isError)
    } catch (error) { report(event, error) }
  }

  function prepare(p) {
    const context = session(p)
    if (!Array.isArray(p.files) || !p.files.length || p.files.length > 128) throw Error('请一次选择 1–128 个文件')
    const seen = new Set(), plans = []
    let size = 0
    for (const { id, hunks } of p.files) {
      const { row, before, after } = store.revision(context, id)
      if (seen.has(row.name)) throw Error('同一个文件存在多次记录，请从最近一次开始逐次恢复')
      seen.add(row.name)
      check(context, '恢复', { paths: [row.path] })
      const current = snapshot(row.path)
      const desired = reverse(before, after, current, hunks)
      if (current.hash === desired.hash) throw Error(`文件已经处于目标状态：${row.path}`)
      size += current.size + desired.size
      if (size > 24 * limit) throw Error('恢复内容超过 24 MiB，请分批选择')
      plans.push({ row, current, desired, merged: current.hash !== after.hash })
    }
    const token = restoreToken(plans)
    return { plans, token, context }
  }
  async function restoreChanges(p) {
    const worker = workers.get(p.id || p.sid)
    const project = session(p).project
    if ([...workers.values()].some(s => s.project === project && s.busy)) throw Error('请等项目中的任务结束后再恢复')
    if (call && (!worker || worker.sid !== (p.sid || p.id) || worker.project !== project)) throw Error('请在已连接且可写的会话中恢复文件')
    const { plans, token, context } = prepare(p)
    if (!p.token || p.token !== token) throw Error('文件或选择已发生变化，请重新预览并确认')
    Object.assign(context, { time: Date.now(), turn: randomUUID(), title: '手动恢复', tool: '恢复', timestamp: plans[0].row.timestamp })
    const restored = []
    try {
      for (const { row, current, desired } of plans) {
        install(row.path, current, desired)
        restored.push(row.path)
        store.transaction(() => store.record(context, row.path, current, desired))
      }
      return { restored }
    } catch (error) { throw Error(`已恢复 ${restored.length} 个文件，后续操作已停止。${error.message}`) }
    finally { store.prune(context.project); notify(context) }
  }
  const api = {
    observe, remember,
    changes(p) {
      const context = session(p)
      const state = workers.get(context.id)
      const [project, conversation] = policies(context)
      return { rows: store.list(context), project, conversation, used: store.usage(context.project),
        connected: !!state && state.sid === context.sid, hook: !!state?.hook, busy: !!state?.busy, bridgeError }
    },
    saveChangeScope(p) {
      const context = session(p), sid = p.scope === 'project' ? '' : context.sid
      const scope = normalizeScope(context.cwd, p.value, !sid)
      store.transaction(() => { store.setPolicy(context.project, sid, scope); if (!sid) store.prune(context.project) })
      notify(context)
      return scope
    },
    changeDiff(p) {
      const { row, before, after } = store.revision(session(p), p.revision)
      let changed = false, problem = ''
      try { changed = snapshot(row.path).hash !== after.hash } catch (error) { problem = error.message }
      return { ...viewDiff(compare(before.data, after.data)), changed, problem, before: before.size, after: after.size }
    },
    restoreDiff(p) {
      const { plans } = prepare({ ...p, files: [p.file] })
      const [{ current, desired }] = plans
      return { ...viewDiff(compare(current.data, desired.data)), before: current.size, after: desired.size }
    },
    previewChanges(p) {
      const { plans, token } = prepare(p)
      return { token, files: plans.map(({ row, current, desired, merged }) => ({ id: row.id, path: row.path, merged,
        action: !desired.hash ? '移除新文件' : !current.hash ? '重新创建' : '恢复内容', before: current.size, after: desired.size })) }
    },
    restoreChanges,
    artifacts(p) {
      const context = session(p)
      return store.artifacts(context, p.scope, p.since || 0, p.until || Number.MAX_SAFE_INTEGER)
        .map(row => ({ ...row, url: row.kind === 'image' && row.size <= 12 * limit ? pathToFileURL(row.path).href : undefined }))
    },
    artifactPreview({ artifact }) {
      const row = store.item(artifact)
      if (!row) throw Error('产物记录已过期')
      return { ...preview(row.path), params: row.params }
    },
    async close() {
      closed = true
      clearInterval(sweep)
      if (process.env.FORGE_CHANGES_PIPE === pipe) delete process.env.FORGE_CHANGES_PIPE
      for (const channel of channels) channel.destroy()
      if (server.listening) { const done = once(server, 'close'); server.close(); await done }
      store.close()
    }
  }
  // Private daemon hook. The renderer cannot choose a destination for policies.
  Object.defineProperty(api,'forkPolicy',{value:(cwd,sid,next)=>store.forkPolicy(session({sid,cwd}).project,sid,next)})
  return api
}
