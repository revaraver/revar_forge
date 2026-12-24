import { BroadcastChannel, isMainThread } from 'node:worker_threads'
import { randomUUID } from 'node:crypto'

const entryType = 'forge-child-effort'
const channelName = `${entryType}:${process.pid}`
const childKey = (id,file) => id+'\0'+(file ?? '')
const spawnKey = (call,index) => call+':'+(index ?? 0)

// Prepared extensions are rebound for each child. Only the root owns the
// dispatch table, shared directly by all the bindings on the main thread.
let root

function openRoot(pi,report) {
  const staged = new Map(), children = new Map(), waiting = new Map()
  const channel = new BroadcastChannel(channelName)
  channel.unref?.()
  function reply(request,key) {
    waiting.delete(request)
    channel.postMessage({request,selection:children.get(key) ?? null})
  }
  channel.onmessage = ({data:{request,key,cancel}}) => {
    if (cancel) return waiting.delete(request)
    // The worker forwards started and asks for its decision on different
    // transports. Either message can arrive first.
    if (staged.size && !children.has(key)) waiting.set(request,key)
    else reply(request,key)
  }
  const unsubscribe = pi.events?.on('task:subagent:lifecycle', frame => {
    const {id,sessionFile,parentToolCallId,index,status} = frame
    const key = childKey(id,sessionFile)
    const call = spawnKey(parentToolCallId,index)
    const fresh = status === 'started' && staged.has(call)
    if (status !== 'started') children.delete(key)
    else if (fresh) children.set(key,staged.get(call))
    // A wake or republish keeps its decision. Record unrelated starts too so
    // another dispatch in flight cannot delay their worker's lookup.
    else if (!children.has(key)) children.set(key,null)
    staged.delete(call)
    for (const [request,target] of waiting) {
      if (target === key || !staged.size) reply(request,target)
    }
    if (fresh) return report(id,children.get(key))
  })
  return {staged,children,close(){
    unsubscribe?.()
    staged.clear()
    children.clear()
    for (const [request,key] of waiting) reply(request,key)
    channel.close()
  }}
}

async function fromWorker(key) {
  const channel = new BroadcastChannel(channelName)
  const request = randomUUID()
  const answer = Promise.withResolvers()
  const timeout = setTimeout(()=>{
    channel.postMessage({request,cancel:true})
    answer.reject(Error('无法核对父会话指定的子代理思考强度，已阻止请求'))
  },2000)
  try {
    channel.onmessage = ({data}) => {
      if (data.request === request && 'selection' in data) answer.resolve(data.selection)
    }
    channel.postMessage({request,key})
    return await answer.promise
  } finally {
    clearTimeout(timeout)
    channel.close()
  }
}

export function childEfforts(pi,report) {
  let owner, cached
  function start() {
    root?.close()
    root = owner = openRoot(pi,report)
  }
  function clear() {
    cached = undefined
    if (owner && owner === root) {
      root.close()
      root = undefined
    }
    owner = undefined
  }
  pi.on('session_start', (_event,ctx) => { if (ctx.agent.kind === 'main') start() })
  pi.on('session_switch', (_event,ctx) => {
    clear()
    if (ctx.agent.kind === 'main') start()
  })
  pi.on('session_shutdown', clear)

  function stage({parentToolCallId,itemIndex},selection) {
    if (parentToolCallId == null) return
    if (!owner) start()
    owner.staged.set(spawnKey(parentToolCallId,itemIndex),selection)
  }
  async function load(manager,id) {
    const entries = manager.getBranch()
    const saved = entries.findLast(e=>e.type === 'custom' && e.customType === entryType)
    if (saved) return saved.data
    const key = childKey(id,manager.getSessionFile())
    const selection = isMainThread ? root?.children.get(key) : await fromWorker(key)
    if (selection) pi.appendEntry(entryType,selection)
    return selection ?? null
  }
  function resolve({agent,sessionManager}) {
    if (agent.kind !== 'sub' || agent.depth === 0) return null
    const sid = sessionManager.getSessionId()
    if (cached?.sid !== sid || cached?.id !== agent.id) {
      cached = {sid,id:agent.id,value:load(sessionManager,agent.id)}
    }
    return cached.value
  }
  return {stage,resolve}
}
