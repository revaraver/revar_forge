import { BroadcastChannel } from 'node:worker_threads'
import { randomUUID } from 'node:crypto'

// Only known read tools skip the host. Shell, eval, LSP, task, agent:// writes,
// Fuse and unknown extension/MCP tools may all mutate the workspace. Chat has
// separate board, command and delegation checks on the daemon.
const reads = new Set(['read','find','glob','grep','web_search','wait','ask','todo',
  'forge_audio_read','forge_video_read','video_read','forge_recall','forge_skill_status','forge_workspace','forge_chat','forge_schedule'])
const unavailable = '无法核对话题组工程写入权限，已暂停本次操作。请检查后台连接或会话是否已切换。'
const readOnly = '当前话题组成员对工程只读。可以查阅文件、检索和使用获授权的 forge_chat 操作，不能写文件、执行命令、调用修改工具或派出本地子代理。'
const name = `forge-topic-access:${process.pid}`

// FOMP rebinds the extension for nested agents. A worker thread doesn't own
// the job pipe, so pin it to the root binding present when the child starts.
// Never use the child's journal UUID to look up membership.
let root
function openRoot(ctx,request) {
  const sid = ctx.sessionManager.getSessionId(), token = randomUUID()
  const channel = new BroadcastChannel(name)
  channel.unref?.()
  let pending
  function current() { return root === owner && ctx.sessionManager.getSessionId() === sid }
  async function check() {
    if (!current()) return null
    // Share concurrent checks only. A later tool must see a join, revocation,
    // grant or departure even in the middle of the same assistant turn.
    pending ??= request(ctx,{action:'topic',topic:{op:'access'}}).finally(()=>{pending = undefined})
    const access = await pending
    if (!current() || typeof access?.grouped !== 'boolean' || typeof access.write !== 'boolean') return null
    return !access.grouped || access.write
  }
  const owner = {check, close(){
    if (root === owner) root = undefined
    channel.close()
  }}
  channel.onmessage = async ({data})=>{
    if (!data.request) return
    const value = data.bind ? token : data.token === token ? await check().catch(()=>null) : null
    if (current()) channel.postMessage({reply:data.request,value})
  }
  root?.close()
  root = owner
  return owner
}

async function relay(packet) {
  const channel = new BroadcastChannel(name), request = randomUUID()
  const answer = Promise.withResolvers()
  const timeout = setTimeout(()=>answer.resolve(null),2000)
  try {
    channel.onmessage = ({data})=>{ if (data.reply === request) answer.resolve(data.value) }
    channel.postMessage({request,...packet})
    return await answer.promise
  } finally {
    clearTimeout(timeout)
    channel.close()
  }
}

function childCheck() {
  if (root) return root.check
  const binding = relay({bind:true}).catch(()=>null)
  return async ()=>{
    const token = await binding
    return token ? relay({token}) : null
  }
}

export function registerTopicAccess(pi,request) {
  let binding
  function clear() {
    binding?.owner?.close()
    binding = undefined
  }
  function start(_event,ctx) {
    clear()
    const owner = ctx.agent.kind === 'main' ? openRoot(ctx,request) : undefined
    binding = {owner,sid:ctx.sessionManager.getSessionId(),check:owner?.check ?? childCheck()}
  }
  pi.on('session_start',start)
  pi.on('session_switch',start)
  pi.on('session_shutdown',clear)
  async function guard(ctx) {
    const current = binding
    if (current && current.sid === ctx.sessionManager.getSessionId()) {
      const allowed = await current.check().catch(()=>null)
      if (current === binding && current.sid === ctx.sessionManager.getSessionId()) {
        if (allowed === true) return
        if (allowed === false) return {block:true,reason:readOnly}
      }
    }
    return {block:true,reason:unavailable}
  }
  pi.on('tool_call',(event,ctx)=>{
    if (!reads.has(event.toolName)) return guard(ctx)
  })
  // Speculative launches and direct dispatches need not have a task tool_call.
  pi.on('before_subagent_spawn',(_event,ctx)=>guard(ctx))
  return guard
}
