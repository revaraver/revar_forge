'use strict'
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const {randomUUID} = require('node:crypto')
const {paths} = require('./engine.cjs')

// Follow the pinned 19.6 session-paths.ts naming rules without running OMP's
// startup migration or executing the destination project's extensions.
async function sessionBucket(cwd) {
  const canonical = await fs.realpath(cwd)
  const encode = value => value.replace(/[/\\:]/g, '-')
  for (const [base,prefix] of [[os.tmpdir(),'-tmp'],[os.homedir(),'-']]) {
    const root = await fs.realpath(base).catch(()=>path.resolve(base))
    const relative = path.relative(root,canonical)
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..'+path.sep)) continue
    return prefix + (relative && prefix === '-tmp' ? '-' : '') + encode(relative)
  }
  return `--${encode(canonical.replace(/^[/\\]/,''))}--`
}

function visibleText(message) {
  if (!['user','assistant'].includes(message?.role) || message.attribution === 'agent' || message.synthetic ||
      message.hidden || message.redacted || message.display === false) return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content.filter(b=>b?.type === 'text' && typeof b.text === 'string' && b.display !== false && !b.hidden && !b.redacted && !b.synthetic)
    .map(b=>b.text).join('\n')
}

// Keep all visible text for display. For long histories the model reads a
// deterministic local excerpt and a bounded tail through native compaction.
function compact(entries, texts) {
  const size = text => Buffer.byteLength(text) + 32
  const bytes = texts.reduce((n,t)=>n+size(t),0)
  if (bytes <= 32000) return ''
  let start = texts.length, budget = 18000
  while (start && (budget -= size(texts[start-1])) >= 0) start--
  const lines = [`Forge 续聊背景。较早的 ${start} 条历史消息保存在当前对话中。以下为本地摘录，仅供参考。`]
  const sample = new Set([0,...Array.from({length:Math.min(10,start)},(_,i)=>start-1-i)])
  for (const i of [...sample].sort((a,b)=>a-b)) {
    const text = texts[i].trim()
    const excerpt = text.length > 300 ? text.slice(0,150)+'…'+text.slice(-150) : text
    lines.push(`${entries[i+1].message.role === 'user' ? '用户' : '助手'} · ${excerpt}`)
  }
  const summary = lines.join('\n')
  entries.push({type:'compaction', id:randomUUID(), parentId:entries.at(-1).id, timestamp:new Date().toISOString(),
    firstKeptEntryId:entries[start+1]?.id || '', summary, shortSummary:'续聊历史摘录', fromExtension:true,
    tokensBefore:Math.ceil(bytes/3),tokensAfter:Math.ceil((Buffer.byteLength(summary)+texts.slice(start).reduce((n,t)=>n+size(t),0))/3)})
  return `已保留全部可恢复文字，模型将读取本地摘录${start < texts.length ? `和最近 ${texts.length-start} 条消息` : ''}。`
}

function buildContinuation({source,id,cwd,title,selection,messages,archive,includeMemo}) {
  const now = Date.now()
  const entries = [{type:'session',version:3,id,cwd,title,timestamp:new Date(now).toISOString()}]
  const texts = []
  function add(role,text,timestamp) {
    if (!text.trim()) return
    const assistant = role === 'assistant'
    const time = Number.isFinite(timestamp) && Number.isFinite(+new Date(timestamp)) ? timestamp : now
    const message = assistant ? {role,content:[{type:'text',text}],timestamp:time,stopReason:'stop',
      api:'forge-history',provider:'forge-history',model:'<synthetic>',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}} : {role,content:text,timestamp:time,attribution:'user'}
    entries.push({type:'message',id:randomUUID(),parentId:texts.length ? entries.at(-1).id : null,timestamp:new Date(time).toISOString(),message})
    texts.push(text)
  }
  if (selection) add('user',`原对话选区，仅作历史背景\n\n${selection}`)
  else {
    if (source === 'agy' && includeMemo && archive?.memo?.trim()) add('user',`Antigravity 备忘录，仅作历史背景\n\n${archive.memo}`)
    for (const message of messages || archive?.messages || []) {
      const text = visibleText(message)
      if (text) add(message.role,text,message.timestamp)
    }
  }
  if (!texts.length) throw Error('没有可复制的正文。若原对话有备忘录，可勾选带入备忘录文字。')
  return {entries,notice:compact(entries,texts)}
}

async function createForgeConversation(entries) {
  const {id,cwd,timestamp} = entries[0]
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('无效的新对话 ID')
  const root = paths().sessions
  const bucket = path.join(root,await sessionBucket(cwd))
  await fs.mkdir(bucket,{recursive:true})
  if (!(await fs.lstat(bucket)).isDirectory()) throw Error('历史目录不能是链接')
  const file = path.join(bucket,`${timestamp.replace(/[.:]/g,'-')}_${id}.jsonl`)
  const temp = path.join(bucket,`${randomUUID()}.tmp`)
  try {
    await fs.writeFile(temp,entries.map(e=>JSON.stringify(e)).join('\n')+'\n',{flag:'wx',mode:0o600,flush:true})
    // Atomic publication, refusing an existing name even across desktop windows.
    await fs.link(temp,file)
  } finally { await fs.rm(temp,{force:true}).catch(()=>{}) }
  return {id,cwd,file}
}
module.exports = {buildContinuation,createForgeConversation,sessionBucket}
