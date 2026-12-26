const system = '系统与开发者指令', tools = '工具定义', environment = '记忆与环境信息'
const summary = '压缩与长期记忆', history = '历史原话摘录', recent = '近期保留对话'
const actions = '工具调用及结果', media = '图片与媒体附件', other = '其他字段'
const roles = new Map([['user','用户'],['assistant','助手'],['model','助手'],['system','系统提示词'],['developer','开发者指令']])
const display = value => typeof value === 'string' ? value : JSON.stringify(value,null,2)
const counted = n => Number.isFinite(n) && n >= 0

// Only parse turn labels inside a retained-history block. In particular a
// quoted Markdown heading inside one of the excerpts is still verbatim text.
const historyStart = /^(?:<historical_excerpts>|历史原话摘录(?:[（(，]|[ \t]*$))/m
const summaryStart = /^(?:## P0 长期硬约束与未完成目标[ \t]*$|旧要求与后续用户发言有关（|<(?:compaction-summary|summary|handoff)>)/m
const sections = /^(旧要求与后续用户发言有关（|## (P0 长期硬约束与未完成目标|当前进展与决策|续接所需信息|下一步)[ \t]*$|<files>|\*\*Turn Context \(split turn\):\*\*)/gm

function splitSummary(text, add) {
  const start = text.search(historyStart)
  // A later user can quote a marker while asking about compaction. Only a
  // handoff at the start of the part can supply historical turn references.
  if (!/^(?:Prior model work\/tool state available\.|<(?:compaction-summary|summary|handoff)>|旧要求与后续用户发言有关（|## P0 长期硬约束与未完成目标)/.test(text.trimStart())) return false
  const close = Math.max(text.lastIndexOf('</summary>'),text.lastIndexOf('</compaction-summary>'),text.lastIndexOf('</handoff>'))
  const end = close < 0 || close < start ? text.length : close
  const body = text.slice(0,start < 0 ? end : start)
  let at = 0, title = '压缩摘要'
  for (const match of body.matchAll(sections)) {
    if (match.index > at) add(summary,title,body.slice(at,match.index))
    at = match.index
    const marker = match[1]
    title = match[2] || (marker === '<files>' ? '历史文件记录' : marker.startsWith('**') ? '拆分轮次上下文' : '最新用户决定提示')
    if (marker === '<files>') break
  }
  if (at < body.length) add(summary,title,body.slice(at))
  if (start >= 0) {
    const tail = text.lastIndexOf('</historical_excerpts>')
    const block = text.slice(start,tail > start ? tail : end)
    let row, pos = 0
    function flush(next) {
      const raw = block.slice(pos,next)
      if (!row) add(summary,'摘录说明',raw)
      else {
        const title = `#${row[1]} ${row[2]}`+(raw.includes('〔省略〕') ? ' · 节选' : '')
        const body = raw.slice(row[0].length).replace(/^(?:[ \t]|\r?\n)/,'')
        add(history,title,body,Number(row[1]),raw)
      }
    }
    for (const match of block.matchAll(/^\[#([1-9]\d*) (用户|助手)\](?=[ \t\r\n]|$)/gm)) {
      if (!Number.isSafeInteger(Number(match[1]))) continue
      flush(match.index)
      row = match
      pos = match.index
    }
    flush(block.length)
    if (tail > start) {
      add(summary,'摘录结束',text.slice(tail))
      return true
    }
  }
  if (end < text.length) add(summary,'摘要结束',text.slice(end))
  return true
}

// Providers can join an injected reminder and the actual prompt in one part.
const injected = /^[ \t]*<(system-reminder|system-notice|project-context|workstation|environment[_-]context|environment|memories|memory|memory-context|skills)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*/gm
function splitText(text, role, title, add) {
  const group = role === 'system' || role === 'developer' ? system : roles.has(role) ? recent : other
  if (role === 'user' || group === system || role === 'compactionSummary') {
    let at = 0
    for (const match of text.matchAll(injected)) {
      const prefix = text.slice(at,match.index)
      if (summaryStart.test(prefix) || historyStart.test(prefix)) break
      if (/\S/.test(prefix)) {
        add(group,title,prefix)
        at = match.index
      }
      const tag = match[1]
      const end = match.index+match[0].length
      if (tag === 'skills') add(system,'技能目录',text.slice(at,end))
      else if (tag === 'system-notice') add('其他注入内容',tag,text.slice(at,end))
      else add(environment,tag,text.slice(at,end))
      at = end
    }
    if (at) {
      if (at === text.length) return
      text = text.slice(at)
    }
    if (splitSummary(text,add)) return
  }
  add(role === 'compactionSummary' ? summary : group,title,text)
}

function toolName(tool) {
  return tool?.function?.name || tool?.functionCall?.name || tool?.functionResponse?.name || tool?.toolSpec?.name || tool?.toolUse?.name || tool?.name
}
function isMedia(value) {
  const text = typeof value === 'string' ? value : value?.text
  return value?.inlineData || value?.fileData || value?.inline_data || value?.file_data || value?.image_url || value?.video_url ||
    value?.image || value?.document || value?.video || value?.audio ||
    /^(?:input_|output_)?(?:image|video|audio|file|document)(?:_url)?$/.test(value?.type) ||
    /^\[内联媒体 .+ · \d+ B · SHA-256 [a-f\d]{64} · 来源 .+\]$/.test(text)
}
function part(value, role, title, add) {
  const type = value?.type || ''
  const name = toolName(value) || value?.call_id || value?.tool_call_id || value?.tool_use_id || value?.toolResult?.toolUseId
  const result = role === 'tool' || role === 'function' || role === 'toolResult' || value?.toolResult || value?.functionResponse || /(?:_call_output|tool_result)$/.test(type)
  if (result || value?.functionCall || value?.toolUse || /(?:_call|tool_use|toolCall)$/.test(type)) {
    const label = (result ? '工具结果' : '工具调用')+(name ? ' · '+name : '')
    const blocks = value.content ?? value.output ?? value.toolResult?.content
    if (result && Array.isArray(blocks) && blocks.some(isMedia)) {
      for (const block of blocks) add(isMedia(block) ? media : actions,label,block)
    } else add(actions,label,value)
  } else if (isMedia(value)) {
    add(media,title+' · '+(type || value.inlineData?.mimeType || value.fileData?.mimeType || '附件'),value)
  } else if (typeof value === 'string' || typeof value?.text === 'string') {
    splitText(typeof value === 'string' ? value : value.text,role,title,add)
  } else add(other,title,value)
}

function message(value, path, add, fieldRole) {
  const role = fieldRole || value?.role
  const title = (roles.get(role) || role || path)+(value?.name ? ' · '+value.name : '')
  const content = value?.content ?? value?.parts ?? (role === 'compactionSummary' ? value.summary : undefined)
  if (role === 'tool' || role === 'function' || role === 'toolResult' || content == null && !value?.tool_calls && !value?.function_call) {
    part(value,role,title,add)
    return
  }
  if (Array.isArray(content)) {
    for (const block of content) part(block,role,title,add)
  } else if (content != null) part(content,role,title,add)
  for (const call of value.tool_calls || []) add(actions,'工具调用 · '+(toolName(call) || call.type),call)
  if (value.function_call) add(actions,'工具调用 · '+value.function_call.name,value.function_call)
}

// Consume escaped backslash pairs before line breaks so paths and source code
// retain their JSON spelling. Only the display string gets physical newlines.
export function readableJson(payload) {
  return JSON.stringify(payload,null,2).replace(/\\\\|\\r\\n|\\[rn]/g, escape => escape === '\\\\' ? escape : '\n')
}

function definitions(value, path, add) {
  const functions = value?.functionDeclarations || value?.function_declarations
  if (Array.isArray(functions) && functions.length) {
    for (const fn of functions) add(tools,fn.name || path,fn)
  } else add(tools,toolName(value) || value?.type || path,value)
}

export function contextGroups({payload,counts = {}}) {
  const groups = new Map()
  const body = payload.request ?? payload
  const systemInput = body.instructions ?? body.system ?? body.systemInstruction ?? body.config?.systemInstruction
  const toolInput = body.tools ?? body.config?.tools ?? body.toolConfig?.tools
  const messageInput = body.input ?? body.messages ?? body.contents
  // A count describes the whole provider message. Never prorate it between
  // sections or attach it to every item in a mixed message.
  function source(path, value, tokens, classify) {
    let first, size = 0
    function add(group,title,part,turn,raw) {
      const item = {title,text:display(part)}
      if (turn) {
        item.turn = turn
        item.raw = raw
      }
      if (!groups.has(group)) groups.set(group,{title:group,items:[],tokens:0})
      const bucket = groups.get(group)
      bucket.items.push(item)
      first ??= bucket
      size++
      if (first !== bucket || !counted(tokens)) {
        delete first.tokens
        delete bucket.tokens
      }
    }
    classify(add)
    if (!size) add(other,path,value)
    if (size === 1 && counted(tokens)) first.items.at(-1).tokens = tokens
    if (first.tokens != null) first.tokens += tokens
  }
  function fields(object,prefix = '') {
    for (const [key,value] of Object.entries(object)) {
      const path = prefix+key
      if (value && typeof value === 'object' && !Array.isArray(value) && (key === 'request' && Object.keys(value).length ||
        (key === 'config' || key === 'toolConfig') && ('systemInstruction' in value || 'system_instruction' in value || 'tools' in value))) {
        fields(value,path+'.')
      } else if (['instructions','system','systemInstruction','system_instruction'].includes(key)) {
        const tokens = value === systemInput ? counts.system : undefined
        source(path,value,tokens,add=>message(Array.isArray(value) ? {content:value} : value,path,add,'system'))
      } else if (['tools','functions'].includes(key) && Array.isArray(value) && value.length) {
        value.forEach((tool,i)=>{
          const location = `${path}[${i}]`
          source(location,tool,undefined,add=>definitions(tool,location,add))
        })
        if (value === toolInput && counted(counts.tools)) groups.get(tools).tokens = counts.tools
      } else if (['input','messages','contents'].includes(key) && (!Array.isArray(value) || value.length)) {
        function entry(item,i,location) {
          const tokens = value === messageInput ? counts.messages?.[i] : undefined
          const role = typeof item === 'string' && key !== 'messages' ? 'user' : undefined
          source(location,item,tokens,add=>message(item,location,add,role))
        }
        if (Array.isArray(value)) value.forEach((item,i)=>entry(item,i,`${path}[${i}]`))
        else entry(value,0,path)
      } else {
        const group = ['memory','memories','environment','cachedContent'].includes(key) ? environment : other
        source(path,value,undefined,add=>add(group,path,value))
      }
    }
  }
  fields(payload)
  const quotes = groups.get(history)
  if (quotes) {
    const users = quotes.items.filter(item=>item.title.includes(' 用户')).length
    quotes.detail = `用户 ${users} 条 · 助手 ${quotes.items.length-users} 条`
    if (counted(counts.history)) quotes.tokens = counts.history
    if (counted(counts.summary) && groups.has(summary)) groups.get(summary).tokens = counts.summary
  }
  return {groups:[...groups.values()]}
}
