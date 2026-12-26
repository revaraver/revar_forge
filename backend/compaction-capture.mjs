import { createHash } from 'node:crypto'

// The active branch, not the journal tail, owns a request. A retained assistant
// message precedes the compaction entry even when it follows the summary in context.
function awaitingRequest(manager) {
  const branch = manager.getBranchView?.() ?? manager.getBranch()
  for (let i = branch.length - 1; i >= 0; --i) {
    const entry = branch[i]
    if (entry.type === 'compaction') return entry
    if (entry.type === 'reset_boundary' || entry.message?.role === 'assistant' || entry.message?.role === 'toolResult') return
  }
}

function matchesSummary(marker, entry) {
  if (!entry?.id || !marker) return false
  if (marker.id) return marker.id === entry.id
  // FOMP 19.6 rebuilds the marker with the entry timestamp but without its id.
  // forge-compaction can project extra history into the summary text.
  if (marker.timestamp != null) return marker.timestamp === Date.parse(entry.timestamp)
  return typeof marker.summary === 'string' && marker.summary === entry.summary
}

const credential = /^(?:authorization|proxyAuthorization|headers|extraHeaders|cookie|setCookie|(?:x|google|openai|anthropic)?apiKey|accessKey(?:Id)?|secretAccessKey|auth(?:entication)?|(?:access|refresh|auth|bearer|session|id|api|security)?token|password|secret|clientSecret|privateKey|credentials)$/i
const privateField = /^(?:encryptedContent|redactedContent|signature|(?:thinking|thoughts?|reasoning|analysis)(?:Text|Content|Blocks|Details|Opaque|Signature|Summary|EncryptedContent)?|chainOfThought|redactedThinking)$/i
const privateBlock = /^(?:reasoning(?:[._-].*)?|thinking|redacted_?thinking|thought|analysis|summary_text)$/i
const mediaKey = /^(?:base64(?:_?data)?|b64_json|bytes|file_?data|data|images?|audio|video|(?:image|audio|video)_?(?:url|data|base64))$/i
const dataUrl = /data:([\w.+-]+\/[\w.+-]+)?(?:;[\w.+-]+=[^;,\s]+)*;base64,([\w+/-]+={0,2})/gi

function mediaReference(data, mime, source) {
  const hash = createHash('sha256')
  let bytes
  if (typeof data === 'string') {
    if (/\s/.test(data)) data = data.replace(/\s/g,'')
    bytes = Buffer.byteLength(data,'base64')
    // Hash decoded bytes in bounded chunks, including for inline video.
    for (let i = 0; i < data.length; i += 65536) hash.update(data.slice(i,i+65536),'base64')
  } else {
    bytes = data.byteLength
    hash.update(data)
  }
  return `[内联媒体 ${mime || 'application/octet-stream'} · ${bytes} B · SHA-256 ${hash.digest('hex')} · 来源 ${source}]`
}

function cleanString(text, key, parent, assistant, thoughts) {
  if ((key === 'arguments' || key === 'args' || key === 'argumentsJson') && /^\s*[\[{]/.test(text)) {
    // Responses and Chat encode tool arguments in a second JSON document.
    // Preserve its exact spelling (including whitespace) when nothing changed.
    let parsed
    try { parsed = JSON.parse(text) } catch { /* Some providers also allow plain text. */ }
    if (parsed) {
      const safe = clean(parsed, key, parent, false, thoughts, true)
      return safe === parsed ? text : JSON.stringify(safe)
    }
  }
  if (assistant && (key === 'text' || key === 'content')) {
    // Some providers replay unsigned thinking as ordinary assistant text.
    text = text.replace(/<(think|thinking)>[\s\S]*?<\/\1>|```thinking\r?\n[\s\S]*?```/gi,'')
    for (const thought of thoughts) {
      if (text === thought) return ''
      if (text.startsWith(thought) && text[thought.length] === ' ') text = text.slice(thought.length+1)
    }
  }
  if (/data:/i.test(text)) return text.replace(dataUrl, (_,mime,data) => mediaReference(data,mime,'data URL'))
  if (/^https?:\/\//i.test(text) && /(?:url|uri)$/i.test(key)) {
    return text.replace(/^(https?:\/\/)[^/]*@/i,'$1').replace(/([?&](?:key|api[_-]?key|token|access_token|sig|signature|x-amz-signature)=)[^&#]*/gi,'$1[已隐藏]')
  }
  if (mediaKey.test(key) && text && !text.includes('://')) {
    const mime = parent.mimeType || parent.media_type || parent.mime_type
    const inline = mime || parent.type === 'base64' || parent.format || /base64|b64_json|bytes/i.test(key)
    if (inline || ((key === 'images' || text.length >= 256) && /^[\w+/-]+={0,2}$/.test(text))) {
      return mediaReference(text,mime || parent.format || parent.type,key)
    }
  }
  return text
}

// Copy only changed paths. Tool schemas describe fields, including fields named
// "token" or "thinking"; their names are not credentials or replay material.
function clean(value, key, parent, assistant, thoughts, args = false) {
  if (typeof value === 'string') return cleanString(value,key,parent,assistant,thoughts)
  if (typeof value === 'bigint') return String(value)
  if (!value || typeof value !== 'object') return value
  if (ArrayBuffer.isView(value)) return mediaReference(value,parent.mimeType || parent.format,key)
  if (Array.isArray(value)) {
    let next
    for (let i = 0; i < value.length; ++i) {
      const item = clean(value[i],key,parent,assistant,thoughts,args)
      if (item !== value[i]) next ??= value.slice(0,i)
      if (next && item !== undefined) next.push(item)
    }
    return next ?? value
  }
  if (!args && (privateBlock.test(value.type) || privateBlock.test(value.role) || value.channel === 'analysis' ||
    value.thought === true || value.hidden === true || value.redacted === true || value.display === false)) return
  if (value.role) assistant = value.role === 'assistant' || value.role === 'model'
  let next
  for (const field of Object.keys(value)) {
    const name = field.replace(/[-_]/g,'')
    const part = value[field]
    let safe
    if (credential.test(name) || (!key && name === 'key')) safe = undefined
    else if (!args && privateField.test(name)) {
      // Retain generation settings, never the model's private replay text.
      if ((key === '' || value.type === 'configuration_update') && (name === 'reasoning' || name === 'thinking') && part && typeof part === 'object') {
        safe = {}
        for (const option of ['effort','type','budget_tokens']) if (['string','number'].includes(typeof part[option])) safe[option] = part[option]
        if (['auto','concise','detailed'].includes(part.summary)) safe.summary = part.summary
      }
    } else if (!args && ['parameters','input_schema','inputSchema','parametersJsonSchema'].includes(field)) safe = part
    else {
      const toolArgs = args || field === 'arguments' || field === 'args' || (field === 'input' && (value.type === 'tool_use' || value.name))
      safe = clean(part,field,value,assistant && !toolArgs,thoughts,toolArgs)
    }
    if (safe === part) continue
    next ??= {...value}
    if (safe === undefined) delete next[field]
    else next[field] = safe
  }
  return next ?? value
}

async function tokenCounter(model) {
  const {countTokens, Encoding} = await import('@oh-my-pi/pi-natives')
  const {tokenizerEncodingForModel} = await import('@oh-my-pi/pi-agent-core')
  const encoding = tokenizerEncodingForModel(model) ?? Encoding.O200kBase
  return text => countTokens(text,encoding)
}

function estimate(payload, count) {
  const body = payload.request ?? payload
  const input = body.input ?? body.messages ?? body.contents ?? body.prompts ?? body.prompt
  if (input == null) return
  const measure = value => value == null ? 0 : count(typeof value === 'string' ? value : JSON.stringify(value))
  const system = measure(body.instructions ?? body.system ?? body.systemInstruction ?? body.config?.systemInstruction)
  const tools = measure(body.tools ?? body.config?.tools ?? body.toolConfig?.tools)
  const messages = Array.isArray(input) ? input.map(measure) : [measure(input)]
  const counts = {system,tools,messages,total:messages.reduce((sum,n)=>sum+n,system+tools)}
  // One provider message can hold both the handoff and the original turns.
  // Measure the two visible sections separately, never add them to total again.
  if (Array.isArray(input)) for (const item of input) {
    if (item?.role !== 'user') continue
    const content = item.content ?? item.parts
    const text = typeof content === 'string' ? content : content?.find?.(p=>p.text?.includes('<summary>'))?.text
    if (!text || !text.includes('<summary>')) continue
    const start = text.indexOf('\n\n<historical_excerpts>\n历史原话摘录')
    const end = text.lastIndexOf('\n</summary>')
    if (start < 0 || end <= start) continue
    counts.history = count(text.slice(start,end))
    counts.summary = count(text.slice(0,start)+text.slice(end))
    break
  }
  return counts
}

export function registerCompactionCapture(pi, socket, counter = tokenCounter) {
  let sid, pending
  const announced = new Set(), captured = new Set()
  function current(ctx) {
    return ctx.agent.kind === 'main' && sid && sid === ctx.sessionManager.getSessionId()
  }
  pi.on('session_start', (_event,ctx) => {
    if (ctx.agent.kind !== 'main') return
    pending = undefined
    const id = ctx.sessionManager.getSessionId()
    if (sid !== id) {
      sid = id
      announced.clear()
      captured.clear()
    }
  })
  function disarm(_event,ctx) {
    if (current(ctx)) pending = undefined
  }
  pi.on('agent_end', disarm)
  pi.on('session_before_compact', disarm)
  pi.on('session_shutdown', disarm)
  pi.on('session_compact', async ({compactionEntry:entry},ctx) => {
    if (!current(ctx) || !entry?.id || announced.has(entry.id)) return
    try {
      const channel = socket()
      if (!channel?.writable || awaitingRequest(ctx.sessionManager)?.id !== entry.id) return
      pending = undefined
      announced.add(entry.id)
      channel.write(JSON.stringify({type:'compactionIdentity',sid,entryId:entry.id,firstKeptEntryId:entry.firstKeptEntryId})+'\n')
      if (!ctx.sessionManager.buildSessionContext || !ctx.model) return
      const model = ctx.model
      const {messages} = ctx.sessionManager.buildSessionContext({model})
      if (!matchesSummary(messages.findLast(m=>m.role==='compactionSummary'),entry)) return
      const {projectContext} = await import('./forge-compaction.ts')
      const projected = await projectContext(messages,ctx)
      const {convertToLlm} = await import('@oh-my-pi/pi-coding-agent')
      const active = new Set(pi.getActiveTools())
      const tools = pi.getAllTools().filter(t=>active.has(t.name)).map(({name,description,parameters})=>({name,description,parameters}))
      const payload = {system:ctx.getSystemPrompt().join('\n\n'),tools,messages:convertToLlm(projected?.messages ?? messages,model)}
      await publish(ctx,channel,entry,model,payload,new Set(),true)
    } catch (error) { console.warn('无法保存压缩上下文预览',error.message) }
  })
  pi.on('context', ({messages},ctx) => {
    if (!current(ctx)) return
    pending = undefined
    try {
      if (ctx.isIdle?.()) return
      const marker = messages.findLast(m=>m.role === 'compactionSummary')
      if (!marker || (marker.id && captured.has(marker.id))) return
      const entry = awaitingRequest(ctx.sessionManager)
      if (!entry || captured.has(entry.id)) return
      if (!matchesSummary(marker,entry)) return
      const thoughts = new Set()
      for (const message of messages) {
        if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
        for (const block of message.content) if (block.type === 'thinking' && block.thinking) thoughts.add(block.thinking)
      }
      pending = {entryId:entry.id,firstKeptEntryId:entry.firstKeptEntryId,model:ctx.model,thoughts}
    } catch { console.warn('无法定位压缩后的上下文') }
  })
  pi.on('before_provider_request', async ({payload},ctx) => {
    if (!pending || !current(ctx)) return
    try {
      const {entryId,firstKeptEntryId,model,thoughts} = pending
      // ctx.model is the request's registry model. The wire model may instead
      // be a deployment alias or absent altogether (e.g. Gemini).
      if (ctx.model?.id !== model.id || ctx.model.provider !== model.provider || ctx.isIdle?.()) return
      pending = undefined
      if (awaitingRequest(ctx.sessionManager)?.id !== entryId) return
      captured.add(entryId)
      const channel = socket()
      if (!channel?.writable) return
      await publish(ctx,channel,{id:entryId,firstKeptEntryId},model,payload,thoughts,false)
    } catch { console.warn('无法保存压缩后的首次请求') }
  })
  async function publish(ctx,channel,{id:entryId,firstKeptEntryId},model,payload,thoughts,preview) {
    const snapshot = {entryId,firstKeptEntryId,capturedAt:Date.now(),model:model.id,provider:model.provider,
      api:ctx.model.api ?? model.api ?? '',...(preview ? {preview:true} : {}),payload:clean(payload,'',null,false,thoughts)}
    try { snapshot.counts = estimate(snapshot.payload,await counter(model)) }
    catch { /* Native tokenizer modules are optional outside FOMP. */ }
    if (channel === socket() && channel.writable && current(ctx)) {
      channel.write(JSON.stringify({type:'compactionContext',sid,snapshot})+'\n')
    }
  }
}
