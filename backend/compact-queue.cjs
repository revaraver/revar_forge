'use strict'

// The daemon owns the gap while OMP is summarizing. Only the unsent tail
// belongs to us. Once admitted, OMP owns ordering, editing and cancellation.
class CompactQueue {
  pending = []
  native = {}
  manual = 0
  stopping = 0
  constructor(worker) { this.worker = worker }
  get blocked() { return this.manual > 0 || this.worker.compacting }
  get busy() { return !!(this.pending.length || this.sending || this.stopping) }
  get holding() { return this.blocked || this.busy }
  set operation(id) {
    this.operationId = id
    if (this.stopRequested) this.interruptManual()
  }
  interruptManual() {
    if (!this.manual || !this.stopping) return
    // The user may stop before the extension has announced this operation.
    this.stopRequested = !this.operationId
    if (this.operationId) this.worker.jobs.stopCompaction(this.operationId).catch(()=>{})
  }
  snapshot() {
    const list = key => [...(this.native[key] || []), ...this.pending.filter(p => p.key === key).map(p => p.cmd.message)]
    return { ...this.native, steering: list('steering'), followUp: list('followUp') }
  }
  current() {
    if (!this.blocked || this.last?.sessionId !== this.worker.sid) return
    const queuedMessages = this.snapshot()
    return {...this.last, isCompacting:true, isSettled:false, queuedMessages,
      queuedMessageCount:queuedMessages.steering.length + queuedMessages.followUp.length}
  }
  state(data) {
    this.last = {...data,queuedMessages:undefined}
    this.native = data.queuedMessages || {}
    if (this.pending.length) {
      data.queuedMessages = this.snapshot()
      data.queuedMessageCount = data.queuedMessages.steering.length + data.queuedMessages.followUp.length
      data.isSettled = false
    }
    if (this.manual) data.isCompacting = true
  }
  publish() {
    const frame = { ...this.snapshot(), type:'queue_update' }
    this.worker.recovery.observe(frame)
    this.worker.emit(frame)
    this.worker.notify()
  }
  intercept(cmd,source) {
    if (cmd.type === 'prompt' && this.holding) {
      if (source==='fuse') throw Error('二级正在压缩或处理排队消息，请稍后重新发送指令')
      if (this.paused) throw Error('请先撤回并核对未送达的压缩队列')
      if (typeof cmd.message !== 'string') throw Error('消息格式无效')
      this.worker.encode({...cmd, id:'forge-0000000000000000'})
      this.pending.push({key:cmd.streamingBehavior === 'steer' ? 'steering' : 'followUp', cmd})
      this.publish()
      return {queued:true}
    }
    const promote = cmd.type === 'promote_queued_message'
    if (!promote && cmd.type !== 'remove_queued_message') return
    const key = promote ? 'followUp' : cmd.queue
    if (this.native[key]?.includes(cmd.message)) {
      if (this.blocked) throw Error('该消息已经交给 OMP，请等压缩结束后再操作')
      return
    }
    const i = this.pending.findIndex(p => p.key === key && p.cmd.message === cmd.message)
    if (i < 0) {
      if (this.blocked) return promote ? {promoted:false} : {removed:false}
      return
    }
    const [item] = this.pending.splice(i,1)
    if (promote) {
      item.key = 'steering'
      item.cmd = {...item.cmd, streamingBehavior:'steer'}
      this.pending.push(item)
    }
    if (!this.pending.length) this.paused = false
    this.publish()
    return promote ? {promoted:true} : {removed:true, images:item.cmd.images}
  }
  async abort(send, restore = true) {
    this.stopping++
    const queued = new Set(this.pending)
    try {
      const result = await send()
      for (const item of this.pending) if (restore && queued.has(item)) {
        const {key,cmd} = item
        result[key] ??= []
        result[key].push({text:cmd.message, images:cmd.images})
      }
      this.pending = this.pending.filter(item => !queued.has(item))
      if (!this.pending.length) this.paused = false
      this.publish()
      return result
    } finally {
      if (!--this.stopping) this.stopRequested = false
      this.flush()
      this.worker.notify()
    }
  }
  flush() {
    if (this.sending || this.stopping || this.paused || this.blocked || !this.pending.length || this.worker.closing) return
    this.sending = true
    // Let OMP commit its end frame and finish resuming the interrupted turn.
    setImmediate(async () => {
      try {
        while (!this.stopping && !this.blocked && !this.worker.closing && this.pending.length) {
          const i = this.pending.findIndex(p => p.key === 'steering')
          const [item] = this.pending.splice(Math.max(0,i),1)
          try { await this.worker.send(item.cmd) }
          catch (error) {
            // Delivery may be uncertain. Never replay on a timeout.
            this.pending.unshift(item)
            this.paused = true
            this.publish()
            this.worker.emit({type:'notice',level:'error',message:'压缩后消息未确认送达，请撤回并核对。'+error.message})
            break
          }
          this.publish()
        }
      } finally { this.sending = false; this.worker.notify() }
    })
  }
}
module.exports = CompactQueue
