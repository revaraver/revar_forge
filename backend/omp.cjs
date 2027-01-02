'use strict'

const { execFile, spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { platform } = require('node:process')
const fs = require('node:fs')
const path = require('node:path')
const CompactQueue = require('./compact-queue.cjs')
const {gatewayModels,gatewayDepths,managedDepths,withDepths} = require('./effort.mjs')
const {titleInput,titleUserText}=require('./forge-title.ts')
const {paths,engineEnv} = require('./engine.cjs')
const {agentDirectories} = require('./agent-environment.cjs')
const { locateRewind, journalMessages } = require('./history-pages.cjs')
const { promisify, stripVTControlCharacters } = require('node:util')

const execute = promisify(execFile)
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const DIALOGS = new Set(['select', 'confirm', 'input', 'editor', 'ask', 'form'])
const TRANSITIONS = new Set(['new_session', 'open_session', 'switch_session', 'navigate_tree', 'clear_context'])
const PROMPTS = new Set(['prompt', 'abort_and_prompt'])
const LONG_RUNNING = new Set(['bash', 'compact', 'handoff', 'btw', 'navigate_tree', 'login', 'dictation_start', 'dictation_stop'])
const ACTIVE = new Set([...PROMPTS, ...LONG_RUNNING, ...TRANSITIONS, 'steer', 'follow_up', 'resume', 'abort_and_deliver_queue'])
const SIDE_CHANNELS = new Set(['extension_ui_response', 'host_tool_update', 'host_tool_result', 'host_uri_result'])
const utf8 = new TextDecoder('utf-8', { fatal: true })
const oversized = error => /response exceeded the transport limit/i.test(error.message)

// Windows can terminate the child before Forge starts draining. DBG_TERMINATE_PROCESS
// also occurs outside shutdown, so these codes alone never imply a completed task.
function windowsTermination(code, signal) {
  if (platform !== 'win32' || signal || code == null) return false
  const status = code >>> 0
  return status === 0x40010004 || status === 0xc00002eb || status === 0xc00002fe
}

function parseFrame(bytes) {
  const value = JSON.parse(utf8.decode(bytes))
  if (!value || typeof value.type !== 'string' || !value.type) throw new Error('OMP 返回了无效的 RPC 帧')
  return value
}

// Bound physical records before decoding text, even if a process never writes LF.
class Decoder {
  physical = 1024 * 1024
  logical = 64 * 1024 * 1024
  v2 = false
  fragments = []
  length = 0
  sequence = null

  configure(ready) {
    for (const [field, limit] of [['physical', ready.maxFrameBytes], ['logical', ready.maxReassembledFrameBytes]]) {
      if (limit === undefined) continue
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('OMP 通告的 RPC 帧大小无效')
      this[field] = Math.min(this[field], limit)
    }
  }

  push(bytes, deliver) {
    let offset = 0
    while (offset < bytes.length) {
      const newline = bytes.indexOf(10, offset)
      const part = bytes.subarray(offset, newline < 0 ? bytes.length : newline)
      this.length += part.length
      if (this.length + 1 > this.physical) throw new Error('OMP RPC 帧超出大小限制')
      if (newline < 0) {
        this.fragments.push(part)
        return
      }
      offset = newline + 1
      if (!this.length) continue
      let line = part
      if (this.fragments.length) {
        this.fragments.push(part)
        line = Buffer.concat(this.fragments, this.length)
        this.fragments.length = 0
      }
      this.length = 0
      const frame = parseFrame(line)
      if (frame.type === 'rpc_chunk') {
        const decoded = this.chunk(frame)
        if (decoded) deliver(decoded)
      } else {
        if (this.sequence) throw new Error('OMP RPC 分块传输被其他帧中断')
        deliver(frame)
      }
    }
  }

  chunk({ chunkId, index, count, byteLength, data }) {
    if (!this.v2 || typeof chunkId !== 'string' || !chunkId || !Number.isSafeInteger(index) ||
        !Number.isSafeInteger(count) || count < 1 || index < 0 || index >= count ||
        !Number.isSafeInteger(byteLength) || byteLength < count || byteLength > this.logical ||
        typeof data !== 'string' || !data.length || data.length % 4 || /[^a-zA-Z0-9+/=]/.test(data)) {
      throw new Error('无效的 OMP RPC 分块')
    }
    if (!this.sequence && index === 0) {
      this.sequence = { chunkId, count, bytes: Buffer.allocUnsafe(byteLength), next: 0, used: 0 }
    }
    const s = this.sequence
    if (!s || s.chunkId !== chunkId || s.next !== index || s.count !== count || s.bytes.length !== byteLength) {
      throw new Error('OMP RPC 分块顺序或长度不匹配')
    }
    const size = Buffer.byteLength(data, 'base64')
    if (size > byteLength - s.used || s.bytes.write(data, s.used, size, 'base64') !== size) {
      throw new Error('OMP RPC 分块编码错误')
    }
    s.used += size
    if (++s.next < count) return
    if (s.used !== byteLength) throw new Error('OMP RPC 分块长度不匹配')
    this.sequence = null
    const frame = parseFrame(s.bytes)
    if (frame.type === 'rpc_chunk') throw new Error('OMP RPC 不支持嵌套分块')
    return frame
  }
}

function checkOwnership({ held, unknown }, sid) {
  if (!Array.isArray(held) || !Array.isArray(unknown) || unknown.includes(sid)) {
    throw new Error('无法确认 OMP 会话的占用状态，请稍后重试')
  }
  if (held.includes(sid)) throw Object.assign(new Error('此会话正由其他 OMP 进程使用，请以只读方式打开'),{code:'session_held'})
}

module.exports = function ({ broadcast, ompPath, dataDir, modes, openNative, call, storage, recordContext, forkPolicy, conversationSearch, schedules, isShuttingDown=()=>false }) {
  const {sessions, agent} = paths()
  const workers = new Map()
  const forking = new Set()
  const owners = new Map()  // OMP ids are exclusive, including while starting and disposing.
  const titleSettings=require('./title-settings.cjs')(dataDir,()=>{
    for(const worker of workers.values())worker.cancelTitle()
  })
  let serial = 0
  const {Recovery,settings,outputOverflow}=require('./recovery.cjs')
  const {restoreDisplay}=require('./forge-recovery.mjs')
  const recoverySettings=settings(dataDir)
  const fuse=require('./fuse.cjs').createFuse({dataDir,broadcast,workers,owners,connect:p=>api.connect(p)})
  const rows = ()=>call ? call('projectRows') : require('./history.cjs')({ompPath}).projectRows()
  const topics = require('./topics.cjs').createTopics({dataDir,broadcast})
  async function validate(p,actorSid) {
    const ids=p.op==='add' ? [p.sid] : [actorSid || p.sid,...(p.members || []).map(m=>m.sid)]
    const missing=new Set(ids.filter(id=>!owners.has(id)))
    if(missing.size)for(const row of await rows())if(row.source==='omp')missing.delete(row.id)
    if(missing.size || ids.some(id=>fuse.group(id)))throw Error('只能加入已保存的普通 Forge 对话，请刷新列表后重试')
  }
  const chat = require('./chat.cjs').createChat({owners,workers,group:fuse.group,isShuttingDown,conversationSearch,
    rows,topics:{...topics,validate},
    createEmpty:storage?.primary ? (source,id,cwd,title)=>{
      const scopes=require('./scopes.cjs')({dataDir,broadcast,storage})
      const {projectId}=scopes.scopeGet({id:source})
      return scopes.createEmptyConversation({cwd,projectId,title},id)
    } : undefined,
    inheritProject(source,id){
      const scopes=require('./scopes.cjs')({dataDir,broadcast})
      const {projectId}=scopes.scopeGet({id:source})
      if(projectId)scopes.projectEdit({action:'assign',id,projectId})
    },
    connect:p=>call ? call('connect',p) : api.connect(p)})

  class Worker {
    decoder = new Decoder()
    requests = new Map()
    dialogs = new Map()
    closed = Promise.withResolvers()
    closing = false
    active = false
    compacting = false
    compactQueue = new CompactQueue(this)
    outstanding = 0
    admitting = 0
    turn = 0
    stderr = ''
    health

    constructor(id, cwd, sid) {
      this.id = id
      this.cwd = cwd
      this.claim(sid)
      this.recovery=new Recovery(this,recoverySettings)
      fuse.attach(this)
      if (schedules) this.scheduleRequest = (payload,sid) => {
        if (this.closing || this.rewinding || this.sid !== sid || owners.get(sid) !== this || fuse.group(sid)) throw Error('仅可管理当前普通对话的定时任务')
        return schedules.request(sid,payload)
      }
      this.chatRequest = (payload,sid) => payload.action === 'topic' && payload.topic?.op === 'access'
        ? topics.access(fuse.group(sid)?.rootSid || sid) : chat.request(this,payload,sid)
    }

    claim(sid) {
      if (typeof sid !== 'string' || !sid) throw new Error('OMP 未返回有效的会话 ID')
      const owner = owners.get(sid)
      if (owner && owner !== this) throw new Error('该 OMP 会话已在另一个会话页中打开')
      if (this.sid === sid) return
      if (this.sid) { chat.closed(this); owners.delete(this.sid);storage?.unpin(this.sid) }
      storage?.pin(sid)
      this.abortGuard = null
      this.sid = sid
      this.childLevels = new Map()
      this.title = undefined
      this.cancelTitle()
      this.hasName = false
      this.titleEligible = false
      this.health = {requests:0,retries:0}
      this.requestStarted = undefined
      owners.set(sid, this)
    }

    cancelTitle() {
      if(!this.naming)return
      this.naming=null
      void this.jobs?.cancelTitle().catch(()=>{})
    }

    contactNamed(title) {
      this.cancelTitle()
      this.titleEligible=false
      // A manual rename can finish while the extension accepts the message.
      if(this.hasName)return
      this.hasName=true
      this.title=title
      this.notify()
      storage?.schedule(true,0)
    }

    async suggestTitle(text,preview=false,resume=false) {
      const settings=titleSettings(),sid=this.sid
      if(this.closing||this.rewinding||this.naming||fuse.group(sid)||(!settings.model&&!settings.followCurrent))throw Error('当前对话暂时不能生成标题')
      if(!preview&&(!settings.enabled||this.hasName||!titleInput(text)))return
      const token=this.naming={preview,next:null}
      const current=()=>this.naming===token&&this.sid===sid&&owners.get(sid)===this&&!this.closing&&!this.rewinding&&!isShuttingDown()
      try {
        const title=await this.jobs.generateTitle({model:settings.followCurrent ? null : settings.model,
          thinkingLevel:settings.thinkingLevel,text,preview,resume})
        if(!current())return
        if(title===null && !preview && !this.hasName){
          this.titleEligible='deferred'
          if(token.next){
            this.naming=null
            return this.autoTitle(token.next)
          }
        }
        if(!title)return
        if(preview)return title
        if(this.hasName)return
        const saved=await this.jobs.applyTitle(title)
        if(!current()||!saved)return
        this.hasName=true
        this.title=saved
        this.notify()
        storage?.schedule(true,0)
      } finally {if(this.naming===token)this.naming=null}
    }

    autoTitle(text) {
      if(this.hasName || fuse.group(this.sid) || !titleInput(text))return
      if(this.naming){
        if(!this.naming.preview)this.naming.next=text
        return
      }
      const eligible=this.titleEligible
      this.titleEligible=false
      if(eligible && titleSettings().enabled)return this.suggestTitle(text,false,eligible==='deferred')
    }

    get running() {
      return this.recovery.busy || this.active || this.compacting || this.compactQueue.busy || this.outstanding > 0 || this.dialogs.size > 0 || !!this.live || !!this.dictating
    }

    get busy() { return !!this.rewinding || this.running }

    get forceable() {
      const child = this.child
      return !!child?.pid && child.exitCode == null && child.signalCode == null && !child.killed &&
        (this.closing || (!!this.abortGuard?.sent && this.busy))
    }

    onCatalogReady() { inheritCatalog(this) }

    describe() {
      const { id, sid, cwd, busy, title } = this
      return { id, sid, cwd, busy, title, fuseRootSid:fuse.group(sid)?.rootSid, fuseQuiet:this.fuseQuiet, fuseManaged:this.fuseManaged, pending:[...this.dialogs.keys()], pid:this.child?.pid }
    }

    notify() {
      chat.observe(this)
      if (this.abortGuard && !this.busy) this.abortGuard = null
      if (this.closing || (this.last?.sid === this.sid && this.last.pid === this.child?.pid && this.last.busy === this.busy && this.last.title === this.title && this.last.pending.length === this.dialogs.size && this.last.pending.every(id=>this.dialogs.has(id)))) return
      this.last = this.describe()
      broadcast({ type: 'worker', ...this.last })
    }

    emit(frame) {
      chat.observe(this,frame)
      broadcast({ type: 'rpc', id: this.id, fuseRootSid:fuse.group(this.sid)?.rootSid, fuseQuiet:this.fuseQuiet, fuseManaged:this.fuseManaged, frame })
    }

    async start(resume, restoreModel) {
      try {
        // Native OMP can fork on first write to a held journal. Probe before opening
        // it so even session-start extensions cannot silently create a second chat.
        const requestedSid=this.sid
        const options = { cwd: this.cwd, windowsHide: true, shell: false }
        const { stdout } = await execute(ompPath, ['session', 'lease', '--json', '--', this.sid], {
          env: engineEnv(), windowsHide: true, timeout: 20000, maxBuffer: 1024 * 1024
        })
        checkOwnership(JSON.parse(stdout), this.sid)
        const journal = storage?.primary && await storage.checkout(this.sid)
        if(this.closing)throw Error('会话正在关闭')
        this.jobs = await require('./job-bridge.cjs')(this,broadcast,recordContext)
        const {args:extra,env,fuseTaskModel,pluginPaths}=await launchOptions(this,restoreModel,{resume,journal})
        this.pluginPaths=pluginPaths
        this.fuseTaskModel=fuseTaskModel
        const args = ['--mode', 'rpc-ui', resume ? '--resume' : '--session-id', this.sid,
          '--extension', path.join(__dirname,'forge-jobs.ts'), ...extra]
        env.FORGE_JOB_PIPE=this.jobs.pipe
        env.FORGE_FUSE_HOST='1'
        if (schedules) env.FORGE_SCHEDULE_HOST='1'
        else delete env.FORGE_SCHEDULE_HOST
        // OMP disables the `i` (concise intent / step title) tool parameter in non-TUI
        // RPC mode by default. Enable it and guide concise Chinese titles on every step.
        if (env.PI_INTENT_TRACING === undefined) env.PI_INTENT_TRACING = '1'
        if (env.PI_INTENT_DESC === undefined) {
          env.PI_INTENT_DESC = '简短中文步骤标题（4-14字动宾短语，概括本步目的，如“检查网关最近会话日志”）'
        }
        if (env.PI_INTENT_PROMPT === undefined) {
          env.PI_INTENT_PROMPT = '每次调用任何工具（含 bash、read、edit、write、grep、find）时，都必须在参数 i 中填写简短中文步骤标题（4-14字动宾短语，直接说明本步目的，如“排查 Magpie 采样参数日志”），切勿省略 i。'
        }

        this.launchedAt=Date.now()
        const child = this.child = spawn(ompPath, args, { ...options, env, stdio: 'pipe' })
        this.ready = Promise.withResolvers()
        const timer = setTimeout(() => this.ready.reject(new Error('等待 OMP 启动超时')), 60000)
        child.once('error', error => this.stop(error))
        child.stdin.on('error', error => this.stop(error))
        child.stdout.on('error', error => this.stop(error))
        child.stderr.on('error', error => this.stop(error))
        child.stderr.setEncoding('utf8').on('data', text => { this.stderr = (this.stderr + text).slice(-4096) })
        child.stdout.on('data', bytes => {
          if (this.broken) return
          try {
            this.decoder.push(bytes, frame => this.receive(frame))
          } catch (error) {
            this.broken = true
            this.stop(error)
          }
        })
        // close, unlike exit, follows the last stdout/stderr data.
        child.once('close', (code, signal) => {
          const terminated = this.initialized && windowsTermination(code, signal)
          // busy excludes admission before the first RPC and read-only requests.
          const interrupted = terminated && (this.busy || this.admitting > 0 || this.snapshotting || this.requests.size > 0 || this.forced)
          if (!this.failure && (!this.closing || code !== 0)) {
            const detail = this.notice || stripVTControlCharacters(this.stderr).trim()
            if (detail || !terminated || interrupted) this.failure = new Error(detail || `OMP 进程已退出 (${signal || code})`)
          }
          if (!this.failure && (this.decoder.sequence || this.decoder.length)) this.failure = new Error('OMP RPC 帧传输未完成')
          const reopen=code===1 && !this.closing && !isShuttingDown() && !this.abortGuard && !this.rewinding && this.busy && this.last && !this.dialogs.size && !this.live && !this.dictating &&
            !this.recovery.reopened && !this.recovery.cancelled && recoverySettings().enabled && !fuse.group(this.sid) &&
            outputOverflow(child.pid,this.launchedAt)
          this.finish(reopen, interrupted ? 'interrupted' : undefined)
        })
        const ready = await this.ready.promise.finally(() => clearTimeout(timer))
        // Only dialog opt-in and UI answers bypass extension startup. Do not await
        // negotiation before sending the opt-in, or a startup dialog may block it.
        const commands = []
        if (ready.supportedProtocolVersions?.includes(2)) commands.push(this.send({ type: 'negotiate_protocol', protocolVersion: 2 }))
        for (const option of [{ type: 'set_ask_dialog', enabled: true }, { type: 'set_subagent_subscription', level: 'progress' }]) {
          commands.push(this.send(option).catch(error => {
            if (!error.unsupported) throw error
          }))
        }
        await Promise.all(commands)
        this.initialized = true
        // --model bypasses the unavailable saved route for this launch only.
        // Persist the user's explicit choice through OMP, never edit the journal.
        if (restoreModel) {
          const state=await this.send({type:'get_state'})
          const {provider,id}=restoreModel
          if (state.sessionId!==requestedSid || state.model?.provider!==provider || state.model?.id!==id) throw Error('未能按指定模型恢复原对话，请重新选择')
          await this.send({type:'set_model',provider,modelId:id})
        }
      } catch (error) {
        this.stop(error)
        throw error
      }
    }

    stop(error) {
      if (error) this.failure ??= error
      // A timed-out shutdown may be cancelled. Keep draining until close even then.
      if (isShuttingDown()) {
        this.draining = true
        clearTimeout(this.killTimer)
      }
      if (this.closing) return
      this.closing = true
      if (!this.child) return this.finish()
      this.child.stdin.end()
      // Continue draining both pipes through OMP's disposal and spool flush.
      if (this.draining) return
      this.killTimer = setTimeout(() => {
        this.failure ??= new Error('OMP 关闭超时，未能确认会话写入完成')
        this.child.kill()
      }, 35000)
    }

    finish(reopen=false, failureKind = this.initialized ? 'execution' : 'open') {
      this.closing = true
      this.recovery.dispose()
      fuse.closed(this)
      chat.closed(this)
      clearTimeout(this.killTimer)
      this.jobs?.close()
      const error = this.failure || new Error('OMP 会话已关闭')
      this.ready?.reject(error)
      for (const req of this.requests.values()) {
        clearTimeout(req.timer)
        req.reject(error)
      }
      this.requests.clear()
      this.dialogs.clear()
      owners.delete(this.sid)
      if(!modes.has(this.id))storage?.unpin(this.sid)
      workers.delete(this.id)
      this.closed.resolve(this.failure)
      if(reopen){
        // Only after close, never take over a live process. Reserve the same ID
        // immediately so simultaneous window connections share the lease probe.
        const {id,sid,cwd}=this
        const loading=api.connect({id,sid,cwd})
        const next=workers.get(id)
        if(next){
          const recovery=next.recovery, epoch=recovery.epoch
          recovery.reopened=true
          recovery.publish('OMP 输出积压，正在重新连接原会话',true)
          loading.then(async snapshot=>{
            const point=await next.jobs.recoveryCheckpoint(this.recovery.userTime)
            if(next.closing||workers.get(id)!==next||next.sid!==sid)return
            if(epoch===recovery.epoch)recovery.afterReopen(this.recovery,snapshot,point)
            broadcast({type:'reload',id})
          }).catch(error=>{
            if(!next.closing&&workers.get(id)===next){
              if(epoch===recovery.epoch)recovery.finish('无法核实断点，请检查会话。'+error.message)
              broadcast({type:'reload',id})
            }
          })
          return
        }
        loading.catch(()=>{})
      }
      const held = this.failure?.code === 'session_held'
      // The caller of connect reports a missing route once, keeping the editor open.
      const missingModel = /^Could not restore model [^\r\n]+$/i.test(this.failure?.message || '')
      broadcast({ type: 'worker', ...this.describe(), busy: false, closed: true, held, failureKind, error: held || missingModel ? undefined : this.failure?.message })
    }

    encode(frame) {
      if (this.closing || !this.child?.stdin.writable) throw this.failure || new Error('OMP 会话已关闭')
      const line = JSON.stringify(frame) + '\n'
      if (Buffer.byteLength(line) > this.decoder.logical) throw new Error('内容超出 OMP 输入大小限制，请减少附件')
      return line
    }

    childEffort(row) {
      const level = this.childLevels.get(row?.subagentId ?? row?.id)
      if (!level) return
      row.resolvedThinkingLevel = level
      if (row.progress) row.progress.resolvedThinkingLevel = level
    }

    async send(cmd, guard) {
      if (cmd.type === 'set_thinking_level') {
        if (!cmd.level) throw Error('请选择思考强度')
        const patch = await this.jobs.effort(cmd.level)
        if (patch.effortError) throw Error(patch.effortError)
        return patch
      }
      const id = `forge-${++serial}`
      const line = this.encode({ ...cmd, id })
      const { type } = cmd
      const req = { ...Promise.withResolvers(), type }
      const timeout = LONG_RUNNING.has(type) ? 1800000 : 120000
      const expire = () => {
        // A real user may leave an approval waiting while revar_forge is in the background.
        if (this.dialogs.size) return req.timer.refresh()
        this.forget(id, req)
        req.reject(new Error(`等待 OMP 响应超时 (${type})`))
        this.notify()
      }
      req.timer = setTimeout(expire, timeout)
      this.requests.set(id, req)
      if (ACTIVE.has(type)) {
        this.abortGuard = null
        this.outstanding++
        this.notify()
      }
      this.child.stdin.write(line)
      if (guard) guard.sent = true
      const result = await req.promise
      if (type === 'get_state' && result.model && !this.closing) {
        const {thinking,...patch} = await this.jobs.effort()
        if (thinking) result.model.thinking = thinking
        Object.assign(result,patch)
      } else if (type === 'get_subagents' && this.childLevels.size) {
        for (const row of result.subagents ?? result) this.childEffort(row)
      }
      return result
    }

    forget(id, req) {
      this.requests.delete(id)
      clearTimeout(req.timer)
      if (ACTIVE.has(req.type)) this.outstanding--
    }

    respond(frame) {
      // A parse failure has no id. Only an unambiguous failure can be attributed.
      if (frame.command === 'parse' && frame.id == null && this.requests.size === 1) {
        const [id, req] = this.requests.entries().next().value
        this.forget(id, req)
        req.reject(new Error(frame.error))
        this.notify()
        return
      }
      const req = this.requests.get(frame.id)
      if (!req) {
        // A prompt can report a second, late error after its admission response.
        if (!frame.success) this.emit(frame)
        return
      }
      if (frame.command !== req.type) throw new Error(`OMP 响应与请求不匹配 (${req.type})`)
      const { data } = frame
      if (frame.success) {
        if (req.type === 'negotiate_protocol') this.decoder.v2 = true
        if (PROMPTS.has(req.type) && data?.agentInvoked !== false) this.active = true
        if (req.type === 'get_state') {
          this.claim(data.sessionId)
          this.settlement = typeof data.isSettled === 'boolean'
          this.active = this.settlement ? !data.isSettled : !!(data.isStreaming || data.hasPendingAsyncWork || data.queuedMessageCount)
          if (!this.compactionFrame) this.compacting = !!data.isCompacting
          this.compactQueue.state(data)
          this.compactQueue.flush()
          data.isCompacting = this.compactQueue.blocked
          this.title = data.sessionName || this.title
          this.hasName=!!data.sessionName
        }
        req.resolve(data)
      } else {
        const error = new Error(frame.error || `OMP 命令失败 (${req.type})`)
        error.code = frame.code
        error.unsupported = /unknown command|unsupported command/i.test(frame.error)
        req.reject(error)
      }
      this.forget(frame.id, req)
      this.notify()
    }

    receive(frame) {
      if (this.abortGuard && (frame.type === 'agent_start' || frame.type === 'session_settled' ||
          (frame.type === 'message_start' && frame.message?.role === 'user') ||
          frame.type === 'manual_compaction_start' || frame.type === 'auto_compaction_start' ||
          (frame.type === 'live_phase' && !this.live) || (frame.type === 'dictation_state' && !this.dictating))) this.abortGuard = null
      switch (frame.type) {
        case 'ready':
          this.decoder.configure(frame)
          this.supportsPrivateBash = frame.supportsBashExcludeFromContext === true
          this.ready.resolve(frame)
          return
        case 'response': return this.respond(frame)
        case 'extension_ui_request':
          if (frame.method === 'cancel') this.dialogs.delete(frame.targetId)
          else if (DIALOGS.has(frame.method)) this.dialogs.set(frame.id, frame)
          break
        case 'message_start':
          if(frame.message?.role==='assistant')this.requestStarted=Date.now()
          break
        case 'message_end':{
          const m=frame.message
          if(m?.role==='assistant'){
            this.health.requests++
            this.health.model=[m.provider,m.model].filter(Boolean).join('/')
            this.health.end=m.stopReason
            this.health.ttft=m.ttft
            this.health.duration=m.duration??(this.requestStarted?Date.now()-this.requestStarted:undefined)
            this.health.updated=Date.now()
            this.requestStarted=undefined
          }
          break
        }
        case 'auto_retry_start': this.health.retries++; break
        case 'agent_start':
          // Internal resumes and injected work can bypass the broker's RPC path.
          if (!this.active && !this.outstanding && !this.admitting) this.turn++
          this.active = true
          break
        case 'agent_end':
          // A yield can leave background jobs, a retry or queued work behind.
          if (!this.settlement && frame.isTerminal !== false && !frame.awaitingAsyncWork) this.active = false
          break
        case 'prompt_result':
          if (typeof frame.sessionSettled === 'boolean') this.active = !frame.sessionSettled
          break
        case 'session_settled': this.active = false; break
        case 'queue_update':
          this.compactQueue.native = frame
          frame = this.compactQueue.snapshot()
          break
        case 'manual_compaction_start': case 'auto_compaction_start': this.compactionFrame = this.compacting = true; break
        case 'manual_compaction_end': case 'auto_compaction_end':
          this.compactionFrame = this.compacting = false
          this.compactQueue.operation = undefined
          this.compactQueue.flush()
          break
        case 'live_phase': this.live = true; break
        case 'live_end': this.live = false; break
        case 'dictation_state': this.dictating = true; break
        case 'dictation_end': this.dictating = false; break
        case 'notice':
          if (frame.level === 'error' && (!this.last || frame.source === 'session-persistence')) this.notice = frame.message
          if (frame.source === 'session-persistence' && frame.level === 'warning') this.refresh()
          break
        case 'session_info_update': this.refresh(); break
      }
      if (this.childLevels.size && frame.type.startsWith('subagent_')) {
        const row = frame.payload || frame
        this.childEffort(row)
        if (row.progress) this.childEffort(row.progress)
      }
      this.recovery.observe(frame)
      fuse.observe(this,frame)
      this.emit(frame)
      this.notify()
    }

    refresh() {
      if (!this.closing) this.send({ type: 'get_state' }).catch(error => {
        if (!this.closing) this.emit({ type: 'notice', level: 'error', message: error.message })
      })
    }

    async answer(response) {
      if (response?.type !== 'extension_ui_response' || !this.dialogs.has(response.id)) throw new Error('此请求已处理或已过期')
      const line = this.encode(response)
      this.turn++
      this.abortGuard = null
      // Consume before yielding so two windows can never answer the same request.
      this.dialogs.delete(response.id)
      await new Promise((resolve, reject) => this.child.stdin.write(line, error => error ? reject(error) : resolve()))
      this.emit({ type: 'extension_ui_request', id: `forge-${++serial}`, method: 'cancel', targetId: response.id })
      this.notify()
    }

    async messages() {
      const snapshot=await this.readMessages()
      await restoreDisplay(snapshot.messages,this.jobs)
      return snapshot
    }

    async readMessages() {
      if (!this.decoder.v2) return this.send({ type: 'get_messages' })
      const messages = []
      let cursor, limit = 256, restarted = false
      for (;;) {
        try {
          const page = await this.send({ type: 'get_messages_page', cursor, limit })
          messages.push(...page.messages)
          cursor = page.nextCursor
          if (!cursor) return { messages }
        } catch (error) {
          // The limit counts messages, not bytes. Only replay the failed read,
          // preserving the cursor and never replaying a navigation or prompt.
          if (limit > 1 && oversized(error)) {
            limit >>= 1
            continue
          }
          if (error.code === 'stale_cursor' && !restarted) {
            messages.length = 0
            cursor = undefined
            restarted = true
            continue
          }
          if (error.code === 'session_busy' || error.unsupported) return this.send({ type: 'get_messages' })
          throw error
        }
      }
    }

    async snapshot() {
      await this.started
      const cached = this.compactQueue.current()
      if (cached?.sessionFile) {
        const leafId = await this.jobs.compactLeaf()
        if (this.compactQueue.blocked && leafId) {
          const messages = await journalMessages(sessions,cached,async()=>({leafId,entries:[]}))
          const state = this.compactQueue.current()
          if (state) return {sid:this.sid,cwd:this.cwd,state,messages,compactLeaf:leafId,
            pending:[...this.dialogs.values()],busy:true,recovery:this.recovery.state}
        }
      }
      const state = await this.send({ type: 'get_state' })
      const { messages } = await this.messages().catch(async error => {
        if (!oversized(error) || state.sessionId !== this.sid) throw error
        const messages = await journalMessages(sessions, state, since => this.send({ type: 'get_entries', since }))
        if (state.sessionId !== this.sid) throw Error('会话已变化，请刷新后重试')
        return { messages }
      })
      const saved=this.recovery.checkpoint
      if(saved && !messages.some(m=>m.role==='assistant'&&m.timestamp===saved.timestamp)){
        const index=messages.findLastIndex(m=>m.role==='user'&&m.timestamp===this.recovery.userTime)
        if(index>=0){
          const next=messages.findIndex((m,i)=>i>index&&m.role==='user'&&m.attribution==='agent'&&m.timestamp>=saved.timestamp)
          messages.splice(next<0?messages.length:next,0,saved)
        }
      }
      this.titleEligible = !this.hasName && !messages.some(m=>m.role==='compactionSummary') &&
        (messages.some(titleUserText) ? 'deferred' : true)
      this.notify()
      return { sid: this.sid, cwd: this.cwd, state, messages, pending: [...this.dialogs.values()], busy: this.busy, recovery:this.recovery.state }
    }

    async rewind({ type, sid, action, target, files, images }) {
      const preview = type === 'forge_rewind_plan', retry = action === 'retry'
      const { role, timestamp, text } = target || {}
      const fileMode = preview || !!files
      const afterReply = action === 'after'
      if ((afterReply ? fileMode || images !== undefined || role !== 'assistant' :
          role !== 'user' || (preview ? retry : action !== 'edit' && !retry)) || !Number.isFinite(timestamp) ||
          (typeof text !== 'string' && !(fileMode && text === undefined))) throw Error('无效的回退目标')
      const { id } = this
      const check = () => {
        if (this.sid !== sid || owners.get(sid) !== this || lookup(id) !== this) throw Error('会话已变化，请刷新后重试')
        if (fuse.group(sid)) throw Error('二级会话不能切换到另一个分支')
        if (this.running || this.snapshotting || this.admitting || fuse.api.fuseState({id}).groups.some(g => ['starting','running','recovering'].includes(g.status))) {
          throw Error('请等待当前任务结束后再切换分支')
        }
      }
      const checkIdle = state => {
        check()
        if (state.sessionId !== sid || state.isStreaming || state.hasPendingAsyncWork || state.queuedMessageCount ||
            state.queuedMessages?.followUp?.length || state.queuedMessages?.steering?.length) throw Error('会话仍有任务或排队消息')
      }
      check()
      if (retry && images !== undefined && (!Array.isArray(images) || images.some(b => b?.type !== 'image' || !b.data))) {
        throw Error('原消息图片未完整加载，请刷新后重试')
      }
      // Fence the entire asynchronous journal walk, including concurrent windows,
      // before yielding to the first RPC. A second click must never get queued.
      this.rewinding = true
      this.abortGuard = null
      this.turn++
      this.notify()
      try {
        await this.started
        const state = await this.send({ type: 'get_state' })
        checkIdle(state)
        const point = await locateRewind(sessions, state, { role, timestamp, text }, fileMode,
          since => this.send({ type: 'get_entries', since }))
        check()
        if (preview) return point
        if (files && (files.entryId !== point.entryId || files.leafId !== point.leafId)) throw Error('分支已变化，请重新预览')
        const command = { type: 'navigate_tree', entryId: point.entryId }
        await this.recovery.interrupt(command)
        check()
        fuse.interrupt(this)
        const result = await this.send(command)
        if (result?.cancelled) return { cancelled: true, sessionId: sid }
        const after = await this.send({ type: 'get_state' })
        const { sessionId, sessionName } = after
        if (sessionId !== sid || this.sid !== sessionId || owners.get(sessionId) !== this) {
          throw Error('无法确认切换后的会话，请刷新后检查')
        }
        if (afterReply) return { sessionId, sessionName }
        const navigation = { sessionId, sessionName, editorText: result?.editorText ?? result?.text }
        if (!retry) return navigation
        try {
          checkIdle(after)
          // File restores must finish before prompting. Bind that later request
          // to this exact worker and turn so another window cannot redirect it.
          if (files) return { ...navigation, expected: { id, sid, pid: this.child.pid, turn: this.turn } }
          // Keep the rewind lock through admission. The renderer may still see
          // the busy event generated by this very navigation.
          const response = await this.admit({ type: 'prompt', message: navigation.editorText || text, ...(images?.length ? { images } : {}) })
          if (response?.agentInvoked === false) throw Error('原消息已作为本地命令处理，未调用模型')
          return { ...navigation, resubmitted: true }
        } catch (error) {
          return { ...navigation, retryError: error.message }
        }
      } finally {
        this.rewinding = false
        this.notify()
      }
    }

    async admit(cmd, source) {
      // Invalidate before the first await, including Fuse dispatches. A stale
      // abort must neither reach a new turn nor authorize its forced shutdown.
      this.turn++
      this.abortGuard = null
      this.admitting++
      try { return await this.dispatch(cmd,undefined,undefined,source) } finally { this.admitting-- }
    }

    async rpc(cmd, expected, source) {
      if (!cmd || typeof cmd.type !== 'string' || !cmd.type || SIDE_CHANNELS.has(cmd.type)) throw new Error('无效的 OMP 命令')
      if (cmd.type==='fork'||cmd.type==='branch'||cmd.type==='forge_rewind'&&cmd.action==='fork') throw Error('请重新加载窗口后使用独立分支')
      if (forking.has(this.sid)&&(TRANSITIONS.has(cmd.type)||cmd.type==='forge_rewind')) throw Error('正在创建分支，请稍后再切换历史')
      if (this.rewinding && !cmd.type.startsWith('get_')) throw Error('正在切换分支，请稍后重试')
      if(cmd.type==='set_session_name'||cmd.type==='forge_rewind'||TRANSITIONS.has(cmd.type)||cmd.type.startsWith('abort'))this.cancelTitle()
      if (cmd.type === 'forge_rewind' || cmd.type === 'forge_rewind_plan') return this.rewind(cmd)
      if (ACTIVE.has(cmd.type) || cmd.type === 'forge_resume_interrupted') return this.admit(cmd, source)
      const guard = expected && cmd.type === 'abort_and_restore_queue' ? (this.abortGuard = {sent:false}) : null
      const run = () => this.dispatch(cmd, expected, guard)
      if ((cmd.type === 'abort' || cmd.type === 'abort_and_restore_queue') && this.compactQueue.holding) {
        // Freeze the unsent tail before waiting on recovery or the native RPC.
        return this.compactQueue.abort(run,cmd.type === 'abort_and_restore_queue')
      }
      return run()
    }

    async dispatch(cmd, expected, guard, source) {
      await this.started
      if (cmd.type === 'get_messages') return this.messages()
      if (cmd.type === 'get_tree') {
        const sid = this.sid, state = await this.send({ type: 'get_state' })
        if (state.sessionId !== sid) throw Error('会话已变化，请刷新后重试')
        const tree = await require('./history-pages.cjs').journalTree(sessions, state,
          since => this.send({ type: 'get_entries', since }))
        if (this.sid !== sid) throw Error('会话已变化，请刷新后重试')
        return tree
      }
      if (cmd.type === 'forge_subagent_queue') {
        const { subagentId, action, message, queue } = cmd, sid = this.sid
        const roster = await this.send({ type: 'get_subagents' })
        const agent = roster.subagents.find(a => a.id === subagentId)
        if (this.sid !== sid || this.closing || !agent?.sessionFile || !['running','pending'].includes(agent.status)) {
          throw Error('此子代理不在当前会话中运行')
        }
        return this.jobs.childQueue({ subagentId, sessionFile: agent.sessionFile, action, message, queue })
      }
      if (cmd.type === 'get_state' && this.compactQueue.blocked) return this.compactQueue.current() || this.send(cmd)
      if (this.compactQueue.holding && TRANSITIONS.has(cmd.type)) throw Error('请等压缩和排队消息处理完毕后再切换分支')
      const held = this.compactQueue.intercept(cmd,source)
      if (held) return held
      if (cmd.type === 'forge_resume_interrupted') return this.recovery.confirm(cmd.token)
      if(fuse.group(this.sid)&&TRANSITIONS.has(cmd.type))throw Error('二级会话不能切换到另一个分支')
      if (guard && guard !== this.abortGuard) throw Error('会话任务已变化，请重新确认')
      if(TRANSITIONS.has(cmd.type)||cmd.type.startsWith('abort'))fuse.interrupt(this)
      if(ACTIVE.has(cmd.type)||cmd.type.startsWith('abort')||['set_model','set_thinking_level'].includes(cmd.type))await this.recovery.interrupt(cmd)
      if (cmd.type === 'bash' && cmd.excludeFromContext && !this.supportsPrivateBash) throw new Error('当前 OMP 不支持从上下文排除命令输出')
      if (TRANSITIONS.has(cmd.type)) {
        const target = cmd.sessionId !== this.sid && cmd.sessionId
        if (target && owners.has(target)) throw new Error('目标会话已打开')
        if (target) { owners.set(target, this);storage?.pin(target) }
        try {
          if (target) checkOwnership(await this.send({ type: 'get_session_lease', sessionIds: [target] }), target)
          if (target && storage?.primary) await storage.checkout(target)
          const data = await this.send(cmd)
          if (!data?.cancelled) await this.send({ type: 'get_state' })
          return data
        } finally {
          if (target && target !== this.sid && owners.get(target) === this) { owners.delete(target);storage?.unpin(target) }
        }
      }
      const send=()=>{
        if(guard && (guard!==this.abortGuard || lookup(this.id,expected)!==this))throw Error('会话任务已变化，请重新确认')
        const result = this.send(cmd,guard)
        if (cmd.type === 'abort' || cmd.type === 'abort_and_restore_queue') this.compactQueue.interruptManual()
        return result
      }
      if (cmd.type === 'compact') {
        this.compactQueue.manual++
        try {
          await this.jobs.prepareCompact()
          return await send()
        }
        finally {
          this.jobs.clearCompactPreparation()
          this.compactQueue.manual--
          this.compactQueue.flush()
        }
      }
      const data = await (['abort','abort_and_restore_queue'].includes(cmd.type)?fuse.abortCaptain(this,send):send())
      if (cmd.type === 'set_session_name') {
        this.title = cmd.name.trim()
        this.hasName=true
        storage?.schedule(true,0)
        this.notify()
      } else if (PROMPTS.has(cmd.type) && cmd.message?.trimStart().startsWith('/')) this.refresh()
      return data
    }
  }

  async function launchOptions({id,sid,cwd},restoreModel,start) {
    const captain=fuse.group(sid)
    const scope={dataDir,cwd,id:captain?.rootSid||sid||id,sid}
    const scopes=require('./scopes.cjs')
    const config=scopes.resolve(scope)
    const plugin=await require('./plugins.cjs').workerOptions({...scope,config,ompPath})
    if(captain){
      const c=fuse.config({sid,cwd})
      config.task={...config.task,maxRecursionDepth:1,maxConcurrency:c.maxPerCaptain,speculativeLaunch:false,autoParallel:'off'}
      config.fuseCaptain=true
      // OMP restores a stopped agent from its task role before saved model hints.
      // Pin that role inside this captain's private overlay, never in user settings.
      const worker=c.worker.model
      const routes=new Set(captain.plan?.tasks.filter(t=>t.agent!=='scout').map(t=>t.profile?.route))
      const assigned=routes.size===1?routes.values().next().value:undefined
      const taskRoute=assigned||(worker&&`${worker.provider}/${worker.id}`)
      if(taskRoute)config.fuseTaskModel=taskRoute+(['auto','delegate',...managedDepths].includes(c.worker.level)?'':':'+c.worker.level)
    }
    const args=['--extension',path.join(__dirname,'forge-changes.ts'),...scopes.args(config,dataDir),...(plugin.args||[])]
    if(restoreModel)args.push('--model',`${restoreModel.provider}/${restoreModel.id}`)
    // --thinking outranks even a manual choice saved on the active branch.
    // SQLite also opens brand-new, header-only conversations with --resume.
    const env={...engineEnv(),...agentDirectories(agent,dataDir),...plugin.env,
      FORGE_CHANGE_WORKER:id,FORGE_APPROVAL_MODE:config.approvalMode||'yolo',FORGE_TOPIC_ACCESS:'1',
      COMFY_SESSION_ID:sid,COMFY_WORKSPACE:plugin.env.FORGE_PLUGIN_WORK_DIR||cwd}
    delete env.FORGE_DEFAULT_EFFORT
    if(!captain && start && config.thinkingLevel && (!start.resume || scopes.isEmptyJournal(start.journal,sid))) {
      if (!managedDepths.includes(config.thinkingLevel)) args.push('--thinking',config.thinkingLevel)
      env.FORGE_DEFAULT_EFFORT=config.thinkingLevel
    }
    env.FORGE_COMPACTION_MODEL=config.compactionModel || 'parent'
    env.FORGE_COMPACTION_EFFORT=config.compactionThinkingLevel || ''
    if(captain)env.FORGE_FUSE_CAPTAIN='1'
    else delete env.FORGE_FUSE_CAPTAIN
    delete env.PI_TERMINAL_OWNER_PID
    delete env.WT_SESSION
    return {args,env,fuseTaskModel:config.fuseTaskModel,pluginPaths:plugin.pluginPaths}
  }

  function jobChannel(id) {
    return modes.get(id)?.jobs || lookup(id).jobs
  }
  function lookup(id,expected,allowClosing=false) {
    const worker = workers.get(id)
    if (!worker || (worker.closing && !allowClosing)) throw new Error('OMP 会话未连接，请重新打开')
    if(expected&&(expected.id!==id||expected.sid!==worker.sid||!Number.isInteger(expected.pid)||expected.pid!==worker.child?.pid))throw Error('会话进程已变化，请重新确认')
    if(expected?.turn!==undefined&&expected.turn!==worker.turn)throw Error('会话任务已变化，请重新确认')
    return worker
  }

  let restoreCatalogCache, restoreCatalogInflight, lastGateway, refreshing
  const catalogStamp = ()=>fs.statSync(path.join(agent,'models.yml'),{throwIfNoEntry:false})?.mtimeMs
  function inheritCatalog(worker) {
    if (!lastGateway || worker.closing || lastGateway.stamp!==catalogStamp()) return
    worker.jobs.catalog({action:'sync',provider:'magpie',rows:lastGateway.rows}).catch(error=>{
      if (!worker.closing) console.warn('新会话同步模型目录失败',error.message)
    })
  }
  // One online discovery per refresh. Do not forward credentials, a worker's
  // active model or the raw discovery response to the renderer.
  function refreshAll(source,provider,load) {
    if (refreshing && refreshing.source===source && refreshing.provider===provider) return refreshing.promise
    const run = async()=>{
      const stamp=catalogStamp()
      const {models,rows,configError}=await load()
      if (configError) return {models,configError}
      if (!provider || provider==='magpie') lastGateway=rows?.length ? {rows,stamp} : undefined
      const options={action:'sync',provider,rows:rows || []}
      let failed=0
      await Promise.all([...workers.values(),...modes.values()].map(async worker=>{
        // A process still starting picks up the snapshot on pipe connection.
        if (worker===source || worker.closing || !worker.jobs?.connected) return
        const sid=worker.sid
        try {
          const result=await worker.jobs.catalog(options)
          if (result.configError && !worker.closing && worker.sid===sid) failed++
        } catch (error) {
          if (!worker.closing && worker.sid===sid) {
            failed++
            console.warn('会话同步模型目录失败',error.message)
          }
        }
      }))
      restoreCatalogInflight=null
      restoreCatalogCache=models
      broadcast({type:'modelCatalogChanged',models,failed})
      return {models,configError,failed}
    }
    const promise=refreshing ? refreshing.promise.then(run,run) : run()
    refreshing={source,provider,promise}
    const clear=()=>{if(refreshing?.promise===promise) refreshing=null}
    promise.then(clear,clear)
    return promise
  }
  async function overlayMagpieModels(mapped,refresh,discovery) {
    const file=path.join(agent,'models.yml')
    if(!fs.existsSync(file))return mapped
    // The CLI JSON catalog omits api. A group may also omit native_endpoints,
    // so use its own configured protocol before the provider default.
    const raw=fs.readFileSync(file,'utf8'), apis=new Map()
    let baseUrl,apiKey,api
    if(raw.trimStart().startsWith('{')){
      const cfg=JSON.parse(raw).providers?.magpie
      if(!cfg)return mapped
      ;({baseUrl,apiKey,api}=cfg)
      for(const row of cfg.models||[])if(row.api)apis.set(row.id,row.api)
    }else{
      const block=/^  magpie:[ \t]*\r?\n((?: {4}[^\n]*\n?|[ \t]*\r?\n)*)/m.exec(raw)?.[1]
      if(!block)return mapped
      const value=(s)=>s?.replace(/^['"]|['"]$/g,'')
      baseUrl=value(/^    baseUrl:\s*(\S+)/m.exec(block)?.[1])
      apiKey=value(/^    apiKey:\s*(\S+)/m.exec(block)?.[1])
      api=value(/^    api:\s*(\S+)/m.exec(block)?.[1])
      for(const [,id,fields] of block.matchAll(/^      - id: +(\S+)[^\n]*\n((?: {8}[^\n]*\n?)*)/gm)){
        const modelApi=value(/^        api:\s*(\S+)/m.exec(fields)?.[1])
        if(modelApi)apis.set(value(id),modelApi)
      }
    }
    if(!baseUrl) return mapped
    try {
      const list=await gatewayModels({baseUrl,apiKey})
      if (!refresh) {
        const rows=new Map(list.map(row=>[row.id,row]))
        return mapped.map(m=>m.provider==='magpie'?withDepths({...m,api:apis.get(m.id)||api},rows.get(m.id)):m)
      }
      discovery.rows=list
      const magpieRows=list.map(m=>{
        const efforts=gatewayDepths(m,apis.get(m.id)||api) || []
        const contextWindow=m.context>0?m.context:undefined
        const maxOut=m.output
        const maxTokens=maxOut>0?Math.min(maxOut,contextWindow||maxOut):undefined
        const hasImage=!!(m.images||(Array.isArray(m.modalities?.input)&&m.modalities.input.includes('image')))
        return {
          provider:'magpie',
          id:m.id,
          name:m.name,
          contextWindow,
          maxTokens,
          reasoning:efforts.length>0||!!m.reasoning,
          input:hasImage?['text','image']:['text'],
          thinking:efforts.length?efforts:undefined
        }
      })
      return [...magpieRows, ...mapped.filter(m=>m.provider!=='magpie')]
    } catch (error) {
      if (refresh) throw error
      return mapped
    }
  }
  const api={
    ...fuse.api,
    chatTarget:chat.chatTarget,
    async topics(p){
      if(p.op==='forget')return topics.forget(p.sid)
      if(['brief','ack'].includes(p.op))throw Error('仅限对话读取自己的同步进度')
      if(['create','add'].includes(p.op))await validate(p)
      return topics.run(p)
    },
    nativeModes(){return [...modes.values()]},
    recoverySettings(params){
      const value=recoverySettings(params)
      if(!value.enabled)for(const w of workers.values())if(w.recovery.state)void w.recovery.interrupt({type:'disable'})
      return value
    },
    sessionHealth({id}){return lookup(id).health},
    async enterNativeMode({id,command,args=''}) {
      if(!['/vibe','/plan','/precise','/loop','/goal','/guided-goal','/plan-review'].includes(command))throw Error('无效的模式命令')
      if(typeof args!=='string'||args.length>16000||args.includes('\0'))throw Error('请进入原生终端后再输入参数')
      const worker=lookup(id)
      const {sid,cwd}=worker
      if(fuse.group(sid))throw Error('二级会话由 Fuse 管理')
      const spec=await launchOptions(worker)
      if(worker!==lookup(id)||worker.sid!==sid||worker.busy||worker.snapshotting||modes.has(id))throw Error('请等待当前任务结束后切换模式')
      const mode={id,sid,cwd,command,key:`mode-${randomUUID()}`}
      Object.defineProperty(mode,'pluginPaths',{value:spec.pluginPaths})
      modes.set(id,mode)
      broadcast({type:'nativeMode',id,mode})
      try {
        worker.stop()
        const error=await worker.closed.promise
        if(error)throw error
        const {stdout}=await execute(ompPath,['session','lease','--json','--',sid],{env:engineEnv(),windowsHide:true,timeout:20000})
        checkOwnership(JSON.parse(stdout),sid)
        Object.defineProperty(mode,'chatRequest',{value:payload=>{
          if(payload.action!=='topic'||payload.topic?.op!=='access')throw Error('原生模式只支持查询自身工具权限')
          return topics.access(sid)
        }})
        Object.defineProperty(mode,'onCatalogReady',{value:()=>inheritCatalog(mode)})
        const jobs=await require('./job-bridge.cjs')(mode,broadcast,recordContext)
        // Keep the channel private when sending terminal metadata to the UI.
        Object.defineProperty(mode,'jobs',{value:jobs})
        spec.env.FORGE_JOB_PIPE=jobs.pipe
        if(storage?.primary)await storage.checkout(sid)
        spec.args.unshift('--session-id',sid,'--extension',path.join(__dirname,'forge-mode.ts'),'--extension',path.join(__dirname,'forge-jobs.ts'))
        spec.env.FORGE_EDITOR_MODE=command
        spec.env.FORGE_EDITOR_ARGS=args
        openNative(mode,spec)
        broadcast({type:'nativeReady',id,mode})
        return mode
      }catch(error){mode.jobs?.close();modes.delete(id);if(!owners.has(sid))storage?.unpin(sid);broadcast({type:'nativeMode',id,mode:null});throw error}
    },
    async defaultThinking({cwd}) {
      if(typeof cwd!=='string'||!path.isAbsolute(cwd))throw Error('请选择有效的项目')
      // Read only the native defaults needed for the preview, never open a session.
      const {stdout}=await execute(ompPath,['config','list','--json'],{
        env:engineEnv(),cwd,windowsHide:true,timeout:15000,maxBuffer:4*1024*1024
      })
      const {defaultThinkingLevel,modelRoles}=JSON.parse(stdout)
      const model=modelRoles?.value?.default
      return {level:defaultThinkingLevel?.value,model:typeof model==='string'?model:undefined}
    },
    async restoreCatalog({cwd,refresh}) {
      if(typeof cwd!=='string'||!path.isAbsolute(cwd))throw Error('请选择有效的项目')
      if(!refresh && refreshing) return (await refreshing.promise).models
      if(!refresh && restoreCatalogCache) return restoreCatalogCache
      if(!refresh && restoreCatalogInflight) return restoreCatalogInflight
      const load=async()=>{
        // No live session exists. Ask OMP for its own catalog without opening a journal.
        const args=['models',...(refresh?['refresh']:[]),'--json']
        const {stdout}=await execute(ompPath,args,{env:engineEnv(),cwd,windowsHide:true,timeout:30000,maxBuffer:16*1024*1024})
        const {models}=JSON.parse(stdout)
        if(!Array.isArray(models))throw Error('OMP 未返回模型目录')
        const mapped=models.map(({provider,id,name,contextWindow,maxTokens,reasoning,input,thinking,api})=>({provider,id,name,contextWindow,maxTokens,reasoning,input,thinking,api}))
        const discovery={}
        discovery.models=await overlayMagpieModels(mapped,refresh,discovery)
        return discovery
      }
      if(refresh) return (await refreshAll(null,undefined,load)).models
      const run=load().then(({models})=>{
        if(restoreCatalogInflight===run) restoreCatalogCache=models
        return restoreCatalogCache ?? models
      }).finally(()=>{if(restoreCatalogInflight===run) restoreCatalogInflight=null})
      restoreCatalogInflight=run
      return run
    },
    async connect({ id, cwd, sid, restoreModel, existingOnly }) {
      if ([id,sid].some(value=>typeof value==='string' && value.startsWith('legacy:'))) throw Error('原版 OMP 历史仅供查看')
      if (typeof id !== 'string' || !id || typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('请选择有效的会话和工作目录')
      if (sid != null && (typeof sid !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(sid))) throw new Error('无效的 OMP 会话 ID')
      if(modes.has(id)||[...modes.values()].some(mode=>mode.sid===sid))throw Error('当前会话由 OMP 原生模式接管')
      if(restoreModel && (!sid || fuse.group(sid) || ![restoreModel.provider,restoreModel.id].every(s=>typeof s==='string'&&/^[^\s\x00-\x1f-][^\s\x00-\x1f]{0,511}$/.test(s))))throw Error('无效的会话恢复模型')
      let worker = workers.get(id)
      if (worker?.closing) {
        if (worker.draining || isShuttingDown()) throw Error('会话正在关闭')
        const error = await worker.closed.promise
        if (error) throw error
        if (worker.draining) throw Error('会话已关闭')
        worker = workers.get(id)
      }
      if (isShuttingDown()) throw Error('后台正在退出')
      if (worker) {
        if ((sid && worker.sid !== sid) || path.relative(worker.cwd, cwd)) throw new Error('会话标识或工作目录已变更，请刷新会话列表')
        if (worker.rewinding) throw Error('正在切换分支，请稍后重试')
        // Startup or a serialized extension command may be waiting on these dialogs
        // before it can answer get_state. A newly opened window missed the originals.
        for (const dialog of worker.dialogs.values()) worker.emit(dialog)
      } else {
        if (existingOnly) throw Error('该会话进程已退出')
        worker = new Worker(id, path.resolve(cwd), sid || (UUID.test(id) ? id : randomUUID()))
        workers.set(id, worker)
        worker.started = worker.start(!!sid,restoreModel)
      }
      // Concurrent mounts and detached windows share the launch and initial history walk.
      worker.snapshotting ??= worker.snapshot().finally(() => { worker.snapshotting = null })
      return worker.snapshotting
    },
    async forkConversation({id,sid,target,title}) {
      if(typeof sid!=='string'||!UUID.test(sid)||!['user','assistant'].includes(target?.role)||!Number.isFinite(target.timestamp)||
          typeof target.text!=='string'||typeof title!=='string'||!title.trim())throw Error('无效的分支目标')
      if(forking.has(sid))throw Error('正在创建分支，请稍候')
      const worker=workers.get(id)
      const check=()=>{
        if(isShuttingDown()||worker?.closing||worker?.rewinding||modes.has(id)||fuse.group(sid)||
            workers.get(id)!==worker||owners.get(sid)!==worker||(worker?worker.sid!==sid:id!==sid))throw Error('当前会话状态不允许创建分支')
      }
      check()
      forking.add(sid)
      try {
        // The private cursor remains available while the normal RPC queue is
        // busy compacting. No prompt, navigation or worker handoff is involved.
        const rows=call?call('projectRows'):require('./history.cjs')({ompPath,storage}).projectRows()
        const [catalog,leafId]=await Promise.all([rows,worker?.jobs?.compactLeaf()])
        check()
        const source=catalog.find(r=>r.id===sid)
        if(!source?.file||worker&&path.relative(worker.cwd,source.cwd))throw Error('会话尚未保存或已移动，请稍后重试')
        const {file,cwd}=source, next=randomUUID()
        const params={sid,id:next,target,title:title.trim().slice(0,120).replace(/[\uD800-\uDBFF]$/,''),file,cwd,leafId}
        const row=await require('./scopes.cjs').forkScope(dataDir,sid,next,async projectId=>{
          const undo=forkPolicy?.(cwd,sid,next)
          let rollbackMemo
          try {
            rollbackMemo=await require('./memo.cjs').forkMemo(dataDir,sid,next)
            check()
            const args={...params,projectId}
            return storage?.primary ? await storage.createFork(args) : await require('./fork-conversation.cjs').nativeFork(sessions,args)
          } catch(error) {
            try { await rollbackMemo?.() } finally { undo?.() }
            throw error
          }
        })
        broadcast({type:'scopeChanged',scope:'session',tree:true,id:next,projectId:row.projectId})
        broadcast({type:'reloadList'})
        return {...row,sid:next}
      } finally {forking.delete(sid)}
    },
    nativeJobs({id}) { return (modes.get(id)?.jobs || workers.get(id)?.jobs)?.list() || [] },
    nativeJobOutput({id,jobId,revision}) { return (modes.get(id)?.jobs || workers.get(id)?.jobs)?.output(jobId,revision) ?? null },
    cancelJob({id,jobId}) { return jobChannel(id).cancel(jobId) },
    compactionExcerpt({id,sid,entryId}) {
      const worker=modes.get(id) || workers.get(id)
      return worker?.sid===sid && entryId && !worker.closing ? worker.jobs?.compactionExcerpt(entryId) ?? null : null
    },
    contextBreakdown({id}) { return jobChannel(id).contextBreakdown() },
    modelCatalog({id,action,provider}) {
      const source=modes.get(id) || lookup(id)
      if(!source.jobs) throw Error('OMP 会话通道尚未连接')
      if(action!=='refresh') {
        if(!['snapshot','open','provider'].includes(action)) throw Error('未知的模型目录操作')
        return source.jobs.catalog({action,provider})
      }
      return refreshAll(source,provider || undefined,()=>source.jobs.catalog({action,provider}))
    },
    workspacePanelResult({id,sid,requestId,error}) { return jobChannel(id).panelResult({sid,requestId,error}) },
    async workers() {
      return [...workers.values()].filter(worker => !worker.closing).map(worker => worker.describe())
    },
    titleSettings,
    async suggestTitle({id,sid}) {
      const worker=lookup(id)
      if(worker.sid!==sid)throw Error('会话已切换')
      const title=await worker.suggestTitle('',true)
      if(!title)throw Error('没有可用的标题，请输入更具体的内容后再试')
      return title
    },
    async rpc({id,cmd,expected,titleText}) {
      const worker=lookup(id,expected),sid=worker.sid
      const result=await worker.rpc(cmd,expected)
      if(cmd.type==='prompt' && worker.sid===sid && result?.agentInvoked!==false && !result?.queued){
        void worker.autoTitle(titleText)?.catch(()=>console.warn('自动命名失败，保留原会话名称'))
      }
      return result
    },
    async forceWorker(expected) {
      const worker = lookup(expected.id,expected,true)
      if (!worker.forceable) throw Error('会话任务已变化或无法安全终止，请重新确认')
      if (!worker.child.kill('SIGKILL')) throw Error('无法终止 OMP 进程，请检查会话状态')
      worker.draining = worker.closing = worker.forced = true
      clearTimeout(worker.killTimer)
      await worker.closed.promise
    },
    async ui({ id, response }) { return lookup(id).answer(response) },
    async release({ id, expected, interrupt }) {
      const worker = expected ? lookup(id,expected) : workers.get(id)
      if (!worker) return
      if (!worker.closing) {
        if (worker.snapshotting || (worker.busy && !(expected && interrupt===true))) throw new Error('会话仍在运行，请等待完成后重试')
        worker.stop()
      }
      const error = await worker.closed.promise
      if (error) throw error
      // Publish the final journal and sidecars before a move or reconnect. Idle
      // reclamation probes leases across sessions and belongs to the storage timer.
      if (storage?.primary && !isShuttingDown()) await (worker.finalCheckpoint ??= storage.checkpoint(true))
    }
  }
  // A manual schedule binds to the same branch as the AI tool. Reading an
  // offline cursor must not start a model, acquire a lease or load a worker.
  Object.defineProperty(api,'scheduleOrigin',{value:async (sid,offline)=>{
    const worker = owners.get(sid)
    const verify = () => {
      if (typeof sid !== 'string' || !UUID.test(sid) || fuse.group(sid) || forking.has(sid) || modes.has(sid) ||
          owners.get(sid) !== worker || worker && (worker.sid !== sid || worker.closing || worker.rewinding || !worker.jobs?.connected))
        throw Error('请选择当前可用的普通 Forge 对话')
    }
    verify()
    const leaf = worker ? await worker.jobs.compactLeaf() : await offline(sid)
    verify()
    if (leaf === null) return `root:${sid}`
    if (typeof leaf !== 'string' || !leaf) throw Error('无法确认当前会话分支')
    return leaf
  }})
  // Resume an existing journal only. A timer must never open a replacement
  // conversation or interrupt recovery, user input, or a branch switch.
  Object.defineProperty(api,'wakeSchedule',{value:async (task,begin)=>{
    const {sid} = task
    const busy = {busy:true}
    if (isShuttingDown() || modes.has(sid) || fuse.group(sid)) return busy
    if (!owners.has(sid)) {
      const row = (await rows()).find(r=>r.source==='omp' && r.id===sid)
      if (isShuttingDown() || fuse.group(sid)) return busy
      if (!owners.has(sid)) {
        if (!row) return {error:'未找到原会话，定时任务已暂停'}
        if (workers.has(sid)) return busy
        const snapshot = await call('connect',{id:sid,sid,cwd:row.cwd})
        if (snapshot.sid !== sid) return {error:'会话标识已改变，未投递'}
      }
    }
    const worker = owners.get(sid)
    if (!worker || worker.sid !== sid || worker.closing || worker.busy || worker.admitting || worker.snapshotting ||
        !worker.initialized || !worker.jobs?.connected || forking.has(sid) || fuse.group(sid) || !begin()) return busy
    worker.turn++
    worker.abortGuard = null
    worker.admitting++
    try { return await worker.jobs.wakeSchedule(task) }
    finally { worker.admitting-- }
  }})
  // Private broker operations. Check the entire set before closing any worker,
  // then synchronously fence admission before waiting for the last stdio close.
  Object.defineProperty(api,'shutdownWorkers',{value:()=>Array.from(workers.values(),w=>({
    id:w.id,sid:w.sid,pid:w.child?.pid??null,title:w.title||'',turn:w.turn,
    busy:w.busy||w.admitting>0,closing:w.closing,forceable:w.forceable
  }))})
  Object.defineProperty(api,'drain',{value:async()=>{
    if(forking.size)throw Error('正在创建分支，请稍后再退出')
    for (const w of workers.values()) {
      if (!w.closing && (w.busy || w.admitting || w.snapshotting)) throw Error('仍有任务或会话在运行，请先停止。')
    }
    const pending = [...workers.values()]
    for (const w of pending) w.stop()
    const errors = await Promise.all(pending.map(w=>w.closed.promise))
    const failure = errors.find((error,i)=>error && !pending[i].forced)
    if (failure) throw failure
    if (workers.size) throw Error('仍有 OMP 会话未关闭')
  }})
  // Used by the file protection service, not exported over the broker pipe.
  Object.defineProperty(api,'fuseParent',{value:sid=>fuse.group(sid)?.rootSid})
  Object.defineProperty(api,'mcpSessions',{value:()=>Promise.all([...workers.values(),...modes.values()].filter(w=>!w.closing).map(async w=>{
    const session={id:w.sid,title:w.title||w.sid,busy:!!w.busy}
    try {
      const servers=await w.jobs.mcpSnapshot()
      if(session.id===w.sid && !w.closing && Array.isArray(servers))return {...session,servers}
    } catch { /* Connecting or older workers cannot report live tool registrations. */ }
    return {...session,servers:null}
  }))})
  Object.defineProperty(api,'editFuseProject',{value:fuse.editProject})
  // Use the actual launch snapshot even after a grant is switched off in settings.
  Object.defineProperty(api,'pluginInUse',{value:dir=>[...workers.values(),...modes.values()].some(w=>
    w.pluginPaths?.some(p=>!path.relative(p,dir)))})
  return api
}
