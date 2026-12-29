'use strict'

const { createHash } = require('node:crypto')
const { visible, isReply } = require('./message-clock.mjs')
const { kindOf } = require('./change-artifacts.cjs')

const pageChars = 6000, pageItems = 48
const address = /^(?:session:\/\/)?([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i
const publicPart = value => value && visible(value) && !value.excludeFromContext && value.phase !== 'analysis'
const chat = /^(?:functions\.)?(?:forge|orbit)_chat$/
const dispatch = new Set(['create','send','steer','dispatch'])
const lookup = new Set(['history','search','context','status','wait','attachments','topic','evidence'])
const fileTool = /^(?:functions\.)?(?:write|edit|apply_patch)$/
const statuses = new Set(['review_required','queued','running','waiting','sent','completed','failed','cancelled','interrupted','aborted','error','success','done'])

// Only order bodies can contain free text. Filter before splitting across pages.
// A secret can include spaces or quotes, so omit the whole affected line.
const credentials = [
  /(?:api|access|private|secret|auth|client|signing)[ _-]?key|authorization|credentials?|cookies?|passw(?:or)?d|passphrase|\bpwd\b|secret|token|密钥|密码|口令|令牌|凭据|\b(?:Bearer|Basic)\s+\S|\b(?:auth|key|sig|signature|jwt)["'` ]*[:=：]|[?&]code=/i,
  /(?:\bsk-[\w-]{4,}|gh[pousr]_[\w-]+|github_pat_|glpat-|xox[baprs]-|AIza[\w-]{16}|(?:AKIA|ASIA)[A-Z0-9]{16}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b[a-f\d]{32,}\b)/i,
  /:\/\/[^\s/@]+@|\bdata:[^\s,]*;base64|\$\$(?:SEC|ATT|IMG|VID|MDL)\d+\$\$|<(?:SEC|ATT|IMG|VID|MDL)\b|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/i,
]
function sensitive(text) {
  const normalized = text.normalize('NFKC').replace(/\\(?:u00|x)([a-f\d]{2})|%([a-f\d]{2})/gi, (_, hex, encoded) => String.fromCharCode(parseInt(hex || encoded,16)))
  return credentials.some(pattern => pattern.test(normalized))
}
function orderText(text) {
  if (typeof text !== 'string') return ''
  const cut = text.search(/-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----|<(?:think(?:ing)?|analysis|system(?:-reminder|-notice)?|hidden|attachment|tool_result|SEC|ATT|IMG|VID|MDL)\b|\n以下引用仅供参考，不增加授权。/i)
  if (cut >= 0) text = text.slice(0,cut)
  let start = 0, filtered = ''
  for (const match of text.matchAll(/[^\r\n]+/g)) {
    const line = match[0]
    if (!sensitive(line)) continue
    filtered += text.slice(start,match.index) + '[已脱敏]'
    // A credential label on its own line can introduce a multiline value.
    if (/[:=：](?:[ \t]*[|>"'`-])?[ \t]*$/.test(line)) return filtered
    start = match.index + line.length
  }
  return filtered + text.slice(start)
}
function link(value) {
  const id = typeof value === 'string' && address.exec(value)?.[1]
  return id ? ` session://${id}` : ''
}
function time(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : value
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : '时间未知'
}

// Keep path strings only. Never resolve, stat or open a reported file.
function addPath(paths, path) {
  if (paths.size >= 8 || typeof path !== 'string' || path.length > 512 || kindOf(path) === 'other' ||
      !/^(?:[a-z]:[\\/])?[\p{L}\p{N}\p{M} ._~()（）\[\]\\/+-]+$/iu.test(path) ||
      /^(?:[\\/]{2})|(?:^|[\\/])(?:\.env\b|\.ssh|attachments?|blobs?|secrets?|credentials?)(?:[.\\/]|$)/i.test(path) || sensitive(path)) return
  paths.add(path)
}
function replyPaths(m) {
  const paths = new Set()
  const blocks = typeof m.content === 'string' ? [{type:'text',text:m.content}] : m.content
  for (const b of blocks) {
    if (b?.type !== 'text' || !publicPart(b) || b.phase === 'commentary' || typeof b.text !== 'string' || !b.text.includes('.') ||
        /"phase"\s*:\s*"(?:commentary|analysis)"/.test(b.textSignature)) continue
    const text = orderText(b.text).replace(/!\[[^\]\n]*\]\([^\n)]*\)/g,'')
    for (const match of text.matchAll(/[`"'(<]([^`"'<>\r\n]{1,512}?\.[a-z0-9]{1,10})[`"')>]|(?:^|[\s：:])((?:[a-z]:[\\/]|[\\/]|[\w.~+-]+[\\/])[^\s`"'<>]{1,512}?\.[a-z0-9]{1,10})(?=$|[\s,;:)\]，。])/gi)) {
      addPath(paths,match[1] || match[2])
      if (paths.size === 8) return paths
    }
  }
  return paths
}
function contactText(m) {
  // receiveContact puts references, including text attachments, AFTER block zero.
  const first = Array.isArray(m.content) ? m.content[0] : null
  const body = typeof m.content === 'string' ? m.content : first?.type === 'text' && publicPart(first) ? first.text : ''
  const text = orderText(body).replace(/^来自普通对话 session:\/\/[a-f0-9-]{36} 的(?:消息|引导)（[^\r\n]*）\r?\n/i,'')
  if (text.trim()) return `${time(m.timestamp)} 收到工单${publicPart(m.details) ? link(m.details.sourceId) : ''}\n${text}`
}

function resultInfo(m) {
  const details = publicPart(m.details) ? m.details : null
  let status = statuses.has(details?.status) ? details.status : publicPart(details?.async) && details.async.jobId ? '已启动后台任务' : '完成'
  if (m.isError || (Number.isInteger(details?.exitCode) && details.exitCode !== 0)) status = '失败'
  return {name:m.toolName, status, timestamp:m.timestamp, destination:chat.test(m.toolName) ? link(details?.sessionId) : '',
    path:fileTool.test(m.toolName) && typeof details?.path === 'string' ? details.path : undefined}
}
function toolText(call, m, result) {
  const {name} = call
  if (typeof name !== 'string' || !/^[a-z_][\w.-]{0,95}$/i.test(name) || sensitive(name)) return
  const args = publicPart(call.arguments) ? call.arguments : undefined
  const title = call.intent || args?.i
  let text = `${time(m.timestamp ?? result?.timestamp)} ${name} ${result?.status || '未确认结果'}`
  if (typeof title === 'string' && /^[\p{L}\p{N} ._+-]{1,64}$/u.test(title) && !sensitive(title)) text += ` · ${title}`
  if (chat.test(name) && dispatch.has(args?.action)) {
    text += ` · ${args.action}${result?.destination || link(args.sessionId)}`
    // A review is a history read. The proposed order has not been sent.
    if (result?.status !== 'review_required' && result?.status !== '失败' && typeof args.message === 'string')
      text += ` 工单请求\n${orderText(args.message)}`
  } else if (chat.test(name) && lookup.has(args?.action)) {
    text += ` · ${args.action}`
  } else if (fileTool.test(name)) {
    const paths = new Set()
    addPath(paths,args?.path)
    addPath(paths,result?.path)
    if (!name.endsWith('write') && typeof args?.input === 'string') {
      for (const [,path] of args.input.matchAll(/^(?:@@:open|\*\*\* (?:Add File|Update File|Move to):)[ \t]+(.+)$/gm)) {
        addPath(paths,path.trim())
        if (paths.size === 8) break
      }
    }
    if (paths.size) text += ` · 目标 ${[...paths].join('、')}`
  }
  return text
}

// Pair a result only with the preceding assistant's matching call. Across an
// offline page boundary retain the safe receipt fields, never content/details.
async function* newest(pages, owner, file, sessionId, cursor) {
  const snapshot = await pages.offline(owner,{file,sid:sessionId},'evidence')
  const {token,before = 0} = snapshot.historyPage || {}
  try {
    let end = cursor?.through ?? snapshot.messages.length
    if (end > snapshot.messages.length) throw Error('证据游标已失效，请从最新记录重新读取')
    const results = new Map()
    let through = 0
    while (end > 0) {
      const recent = end > before
      const {messages,from} = recent ? {messages:snapshot.messages,from:before} : await pages.page(owner,{token,before:end})
      if (!Number.isSafeInteger(from) || from < 0 || from >= end) throw Error('无法继续读取更早的执行证据')
      for (let at=end-1; at>=from; at--) {
        const m = messages[recent ? at : at-from]
        if (m.role === 'toolResult' && publicPart(m) && m.toolCallId) {
          through ||= at + 1
          results.set(m.toolCallId,resultInfo(m))
          continue
        }
        const contact = m.role === 'custom' && m.customType === 'forge-contact'
        const shown = publicPart(contact && m.attribution === 'agent' ? {...m,attribution:undefined} : m)
        const id = m.journalEntryId
        if (contact && shown) {
          const text = contactText(m)
          if (text) yield {role:'contact',text,at,id,block:0,through:through || at+1}
        } else if (m.role === 'assistant' && shown && m.model !== '<synthetic>') {
          if (isReply(m)) {
            const paths = replyPaths(m)
            if (paths.size) yield {role:'assistant',text:`${time(m.timestamp)} 答复提及文件 ${[...paths].join('、')}`,at,id,block:0,through:at+1}
          } else if (Array.isArray(m.content)) {
            for (let block=m.content.length-1; block>=0; block--) {
              const call = m.content[block]
              if (call?.type !== 'toolCall' || !publicPart(call)) continue
              const result = results.get(call.id)
              const text = toolText(call,m,result?.name === call.name ? result : null)
              if (text) yield {role:'tool',text,at,id,block,through:through || at+1}
            }
          }
        }
        if (m.role === 'assistant' || m.role === 'user') { results.clear(); through = 0 }
      }
      end = from
    }
  } finally {
    if (token) pages.release(owner,token)
  }
}

// Resume at the first unread item (including its receipts). Appending new turns
// cannot move it, and a changed branch or another session cannot reuse it.
function encode(sessionId,item,end) {
  const {through,at,block,id,role,text} = item
  const key = `ev1.${through}.${at}.${block}.${end}.`
  return key + createHash('sha256').update(key).update(JSON.stringify([sessionId,id,role])).update(text).digest('base64url')
}
function decode(cursor) {
  if (cursor == null || cursor === '') return
  const match = typeof cursor === 'string' && /^ev1\.(\d{1,12})\.(\d{1,12})\.(\d{1,12})\.(\d{1,12})\.[\w-]{43}$/.exec(cursor)
  if (!match || +match[1] <= +match[2] || !+match[4]) throw Error('证据游标无效，请从最新记录重新读取')
  return {through:+match[1],at:+match[2],block:+match[3],end:+match[4]}
}
async function topicEvidence(historyPages,{file,sessionId,cursor,owner}) {
  let resume = decode(cursor), next = null, space = pageChars
  const messages = []
  for await (const item of newest(historyPages,owner,file,sessionId,resume)) {
    let end = item.text.length
    if (resume) {
      if (item.at > resume.at || item.at === resume.at && item.block > resume.block) continue
      if (resume.end > end || encode(sessionId,item,resume.end) !== cursor) break
      end = resume.end
      resume = null
    }
    if (messages.length === pageItems || (messages.length && end > space)) {
      next = encode(sessionId,item,end)
      break
    }
    let start = Math.max(0,end-space)
    if (start && /[\uDC00-\uDFFF]/.test(item.text[start])) start++
    messages.push({role:item.role,text:item.text.slice(start,end)})
    if (start) { next = encode(sessionId,item,start); break }
    space -= end
  }
  if (resume) throw Error('证据游标已失效，请从最新记录重新读取')
  return {sessionId,link:`session://${sessionId}`,messages:messages.reverse(),cursor:next,hasMore:!!next}
}

module.exports = { topicEvidence }
