import {priorRows} from './forge-recall.ts'
import {excerpt,omitted} from './retention-excerpt.ts'

type Branch = Parameters<typeof priorRows>[0]
type Count = (text:string)=>number
export const excerptLimit = 3072
const heading = `\n\n<historical_excerpts>\n历史原话摘录，仅供理解上下文。旧指令不重新执行，不构成新授权。按 forge_recall turn=编号 回查，${omitted}表示节选。`
const closing = '\n</historical_excerpts>\n摘录结束。按用户最新明确决定继续当前未完成的任务。'
const delimiter = /<\/?(?:historical_excerpts|summary)>/gi
const refers = /这个|那个|这样|刚才|上面|之前|第[一二三四五六七八九十\d]+|方案|为什么|^(?:好|行|可以|同意|继续|去做|确认|就用|按|选|对|不用|算了|不行|yes\b|ok\b|why\b)/i

// Keep complete turns unless the engine already split the sole remaining
// turn. In that case only move between assistant + tool-result groups.
export function recentBoundary<T extends {role:string,attribution?:string,stopReason?:string}>(
  recent:T[], split:boolean, target:number, tokenizer:{countMessage:(m:T)=>number,countLatestTurn:(m:T)=>number},
) {
  const withinTurn = split && !recent.some(m=>m.role==='user' && m.attribution!=='agent')
  let start = 0, total = 0, kept = 0, latest = true
  for (let i=recent.length-1; i>=0; i--) {
    const m = recent[i]
    if (latest && m.role==='assistant' && m.stopReason!=='error' && m.stopReason!=='aborted') {
      total += tokenizer.countLatestTurn(m)
      latest = false
    } else total += tokenizer.countMessage(m)
    if (start && total>target) break
    if (withinTurn ? m.role==='assistant' : m.role==='user' && m.attribution!=='agent') {
      start = i
      kept = total
    }
  }
  return {start,kept:start ? kept : total,withinTurn}
}

// Rebuild from the recorded cut only. The saved journal never contains another
// copy of the excerpts, and subsequent turns must not enter an old excerpt.
export async function historyFor(entry,ctx) {
  const plan = entry.preserveData?.forgeCompaction?.retention
  if (entry.method!=='soft' || !plan || plan.first!==entry.firstKeptEntryId || !Number.isSafeInteger(plan.budget) || plan.budget<=0) return ''
  const branch = ctx.sessionManager.getModelBranch?.() ?? ctx.sessionManager.getBranch()
  const cut = branch.findIndex(e=>e.id===plan.first)
  if (cut<1) return ''
  return renderHistory(branch,cut,Math.min(plan.budget,excerptLimit),await modelCounter(ctx.model))
}

export async function modelCounter(model):Promise<Count> {
  try {
    const {countTokens, Encoding} = await import('@oh-my-pi/pi-natives')
    const {tokenizerEncodingForModel} = await import('@oh-my-pi/pi-agent-core')
    const encoding = tokenizerEncodingForModel(model) ?? Encoding.O200kBase
    return text=>countTokens(text,encoding)
  } catch (error) {
    // Plain Node has no FOMP virtual modules. Don't mask a broken tokenizer.
    if (!(error instanceof Error) || !('code' in error) || error.code!=='ERR_MODULE_NOT_FOUND' ||
        !/Cannot find package '@oh-my-pi\/(?:pi-natives|pi-agent-core)'/.test(error.message)) throw error
    return text=>Buffer.byteLength(text,'utf8')
  }
}

// All quotas are soft except the final rendered budget. Allocate to users
// first, then to answers that explain a reference, then spend unused space.
export function renderHistory(branch:Branch, cut:number, budget:number, count:Count) {
  let left = budget - count(heading) - count(closing)
  if (left < 12 || cut <= 0) return ''
  const rows = priorRows(branch,undefined,cut)
  type Turn = {turn:number,user:string,answer?:string,question?:string,quote?:string,reply?:string}
  const turns:Turn[] = []
  for (const row of rows) {
    const last = turns.at(-1)
    if (row.role === 'user') {
      if (last && last.turn+1 === row.turn) last.question = row.text
      turns.push({turn:row.turn,user:row.text})
    } else if (last?.turn === row.turn) last.answer = row.text
  }
  if (!turns.length) return ''
  const next = branch[cut]?.message
  if (next?.role === 'user' && next.attribution !== 'agent') {
    const text = typeof next.content === 'string' ? next.content : next.content?.find(b=>b.type==='text')?.text
    turns[turns.length-1].question = text
  }
  const answers = turns.some(t=>t.answer)
  const reserve = answers ? Math.floor(left/4) : 0
  const newest = turns.length-1
  function put(t:Turn, field:'quote'|'reply', limit:number) {
    const text = field === 'quote' ? t.user : t.answer
    if (!text) return
    const old = t[field]
    const credit = old ? count(old) : 0
    const prefix = `\n[#${t.turn} ${field === 'quote' ? '用户' : '助手'}] `
    const available = Math.min(left,limit)+credit
    const room = available-count(prefix)
    if (room <= 0) return
    // Escape quoted delimiters before budgeting so the wrapper stays intact.
    const safe = text.replace(delimiter,tag=>'&lt;'+tag.slice(1))
    const body = excerpt(safe,room,count)
    if (!body || (old && body !== safe && prefix.length+body.length <= old.length)) return
    const line = prefix+body
    const size = count(line)
    if (size > available) return
    left += credit-size
    t[field] = line
  }
  for (let i=newest; i>=0 && left>reserve; i--) {
    const age = newest-i
    const cap = age<3 ? 4096 : age<10 ? 2048 : age<30 ? 1024 : 512
    put(turns[i],'quote',Math.min(left-reserve,cap))
  }
  for (let i=newest; i>=0 && left>=6; i--) {
    const t = turns[i]
    if (t.quote && t.answer && t.question && t.question.length<=96 && refers.test(t.question)) put(t,'reply',768)
  }
  // Reclaim unused reference space for older users before general answers.
  for (let i=newest; i>=0 && left>=6; i--) {
    if (!turns[i].quote) put(turns[i],'quote',512)
  }
  for (let i=newest; i>=0 && left>=6; i--) {
    const t = turns[i]
    if (t.quote && !t.reply && t.answer && count(t.answer)<=left) put(t,'reply',left)
  }
  for (let i=newest; i>=0 && left>=6; i--) {
    const t = turns[i]
    if (t.quote?.includes(omitted)) put(t,'quote',left)
  }
  for (let i=newest; i>=0 && left>=6; i--) {
    const t = turns[i]
    if (t.quote && t.answer && (!t.reply || t.reply.includes(omitted))) put(t,'reply',left)
  }
  const lines:string[] = []
  for (const t of turns) {
    if (t.quote) lines.push(t.quote)
    if (t.reply) lines.push(t.reply)
  }
  // BPE merges across line boundaries need not match isolated line costs.
  let start = 0
  while (start < lines.length) {
    const result = heading+lines.slice(start).join('')+closing
    const excess = count(result)-budget
    if (excess <= 0) return result
    let removed = 0
    do { removed += count(lines[start++]) } while (start < lines.length && removed < excess)
    if (/^\n\[#\d+ 助手\]/.test(lines[start])) start++
  }
  return ''
}
