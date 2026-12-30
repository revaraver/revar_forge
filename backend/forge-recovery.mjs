// A Responses stream can end with an error event after HTTP 200. Match the
// provider code, not arbitrary diagnostics containing the word 'server'.
export function serverFailure(message) {
  if (message?.stopReason !== 'error' || (message.errorStatus >= 400 && message.errorStatus < 500)) return false
  const error = (message.errorMessage || '').trim()
  return /(?:^|\()server_error\)?$/i.test(error) ||
    /^An error occurred while processing your request\. You can retry your request, .*help\.openai\.com .*request ID [\w-]+ in your message\.$/i.test(error)
}

export const publicText = block => block.type === 'text' && !!block.text && !block.hidden && !block.redacted && block.display !== false
const kept = 'forge-kept-answer'
function canKeep(message) {
  return message?.role === 'assistant' && serverFailure(message) && Array.isArray(message.content) &&
    message.content.every(b=>['text','thinking','redactedThinking'].includes(b.type)) && message.content.some(publicText)
}
function asContext({api,provider,model,timestamp,usage,content}) {
  // Never replay a failed response ID, signed reasoning or partial tool args.
  return {role:'assistant',api,provider,model,timestamp,usage,stopReason:'stop',
    content:content.filter(publicText).map(({text})=>({type:'text',text}))}
}

function marker(message) {
  if(message?.role!=='user' || message.attribution!=='agent')return
  const text=typeof message.content==='string'?message.content:message.content?.[0]?.text
  return text?.match(/^\[forge-resume:v1:[a-f0-9-]{36}\]/)?.[0]
}
const interrupted = m => m?.role==='assistant' && (m.stopReason==='error' || m.stopReason==='aborted')
// Reopening an eval session can append a hidden kernel-state reminder.
// It is not a new turn. Do not skip other notices, gaps or branch boundaries.
const evalNotice = m => m.customType==='eval-state-context' && m.display===false && m.attribution==='agent'
export function previousReplyIndex(messages,index) {
  let i=index-1
  while(messages[i]?.role==='custom' && !messages[i].deferred && evalNotice(messages[i]))i--
  return i
}

// FOMP drops failed turns from its rebuilt messages. Match each receipt to
// its immediate source on the active branch, never by searching other turns.
export function recoveryFragments(manager,keys) {
  const wanted=new Set(keys), found=new Map()
  let source
  for(const entry of manager.getBranch()) {
    if(entry.type==='custom_message') {
      if(evalNotice(entry))continue
      if(entry.customType===kept && source?.id===entry.details?.sourceId &&
          source?.message?.timestamp===entry.details?.sourceTimestamp && canKeep(source?.message) && wanted.has(source.id)) {
        found.set(source.id,source.message)
      }
      source=undefined
    } else if(entry.type==='message') {
      const m=entry.message
      if(source) {
        const key=marker(m)
        if(wanted.has(key))found.set(key,source.message)
      }
      source=interrupted(m)?entry:undefined
    } else if(entry.type==='compaction'||entry.type==='branch_summary')source=undefined
  }
  const result=[]
  for(const [key,m] of found) {
    if(!Array.isArray(m.content)||!m.content.some(publicText))continue
    const {role,api,model,provider,timestamp,content}=asContext(m)
    result.push([key,{role,api,model,provider,timestamp,content,stopReason:m.stopReason,errorMessage:m.errorMessage}])
  }
  return result
}

export async function restoreDisplay(messages,jobs) {
  const missing=[]
  for(let i=0;i<messages.length;i++) {
    const m=messages[i]
    const key=m.role==='custom' && m.customType===kept ? m.details?.sourceId : marker(m)
    if(!key)continue
    const previous=previousReplyIndex(messages,i)
    if(!interrupted(messages[previous]))missing.push([previous+1,key])
  }
  if(!missing.length)return messages
  const sources=new Map(await jobs.recoveryFragments(missing.map(([,key])=>key)))
  // The RPC snapshot is private to this reader. Keep all original indices
  // valid while inserting omitted messages from the end.
  for(let j=missing.length-1;j>=0;j--) {
    const [index,key]=missing[j], source=sources.get(key)
    if(source)messages.splice(index,0,source)
  }
  return messages
}

export function registerRecovery(pi) {
  async function keepAnswer(args,ctx) {
    if (ctx.agent.kind !== 'main' || !ctx.isIdle() || ctx.hasPendingMessages() || ctx.getAsyncJobSnapshot()?.running?.length) {
      return ctx.ui.notify('请等待会话空闲后再保留正文','warning')
    }
    const entry = ctx.sessionManager.getBranch().findLast(e=>e.type==='custom_message' ? !evalNotice(e) :
      e.type==='message' || e.type==='compaction' || e.type==='branch_summary')
    const expected = args.trim()
    if (!canKeep(entry?.message) || (expected && entry.id !== expected)) {
      return ctx.ui.notify('当前断点已变化或没有可保留的服务端中断正文','warning')
    }
    // Append through the lease owner. The original failure stays in the
    // journal. A second invocation sees the marker and cannot append again.
    await pi.sendMessage({customType:kept,display:true,attribution:'agent',
      details:{sourceId:entry.id,sourceTimestamp:entry.message.timestamp},
      content:'已保留中断前的正文，可在本对话继续。'},{triggerTurn:false})
  }
  pi.registerCommand('forge-keep-answer',{
    description:'仅保留上次服务端中断前收到的正文，供后续对话使用。不发送模型请求或重做操作。',
    handler:keepAnswer
  })
  // RPC acknowledges a normal extension slash command before it runs. Handle
  // it at admission so the bridge receives agentInvoked:false and stays idle.
  pi.on('input',async ({text,source},ctx)=>{
    if(source!=='rpc' || !/^\/forge-keep-answer(?:\s|$)/.test(text))return
    await keepAnswer(text.slice('/forge-keep-answer'.length),ctx)
    return {handled:true}
  })
  pi.on('context',({messages},ctx)=>{
    let next, fragments
    for(let i=0;i<messages.length;i++) {
      const m=messages[i]
      if(m.role==='custom' && m.customType===kept && m.details?.sourceId) {
        // A rebuilt branch omits failed turns, while live history may include
        // them. Substitute the public part exactly once in either case.
        const source=ctx.sessionManager.getEntry(m.details.sourceId)?.message
        if(!canKeep(source) || source.timestamp!==m.details.sourceTimestamp) continue
        next??=messages.slice()
        const index=previousReplyIndex(messages,i), previous=messages[index]
        if(previous?.role==='assistant' && previous.timestamp===source.timestamp)next[index]=null
        next[i]=asContext(source)
        continue
      }
      const key=marker(m)
      if(!key)continue
      const index=previousReplyIndex(messages,i), prev=messages[index]
      if(!interrupted(prev)) {
        fragments??=new Map(recoveryFragments(ctx.sessionManager,messages.map(marker).filter(Boolean)))
        const source=fragments.get(key)
        if(!source)continue
        next??=messages.slice()
        next[i]=asContext(source)
        continue
      }
      if(!Array.isArray(prev.content) || !prev.content.some(publicText))continue
      next??=messages.slice()
      next[index]=asContext(prev)
      next[i]={...m,content:[{type:'text',text:'连接已恢复，直接从上文断点续写，勿重复已经输出的正文或执行过的操作。'}]}
    }
    if(next)return {messages:next.filter(Boolean)}
  })
}
