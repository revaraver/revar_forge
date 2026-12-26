// Read the active branch on demand. Never write to the journal or attach
// search results to future prompts. The OMP memory backend owns `recall`.
export const recallName = 'forge_recall'
export interface RecallArgs {
  query?: string
  role?: 'user' | 'assistant' | 'all'
  limit?: number
  budget?: number
  turn?: number
  offset?: number
  milestone?: string
}
export type Milestone = import('./milestone-store.ts').Milestone & {active?:boolean}
export type MilestoneLoader<Context=unknown> = (ctx:Context, value:string) => Milestone[]
export type MilestoneRecallOptions = {offset?: number, limit?: number, budget?: number}
type Count = (text: string) => number
type Row = { turn: number, role: 'user' | 'assistant', text: string, time: string }
type Visibility = {hidden?: boolean, redacted?: boolean, display?: boolean, synthetic?: boolean}
type Block = Visibility & {type: string, text?: string}
type Message = Visibility & {role: string, attribution?: string, content?: string | Block[], stopReason?: string, phase?: string}
type Entry = Visibility & {type: string, message?: Message, timestamp?: string}
const visible = (v: Visibility) => !v.hidden && !v.redacted && !v.synthetic && v.display !== false

function visibleText(m:Message) {
  return typeof m.content === 'string' ? m.content : Array.isArray(m.content)
    ? m.content.filter(b=>b?.type==='text' && visible(b) && typeof b.text === 'string').map(b=>b.text).join('\n') : ''
}

// An image-only turn advances the recall index. Runtime notices never do.
export function userTurn(entry:Entry):string | undefined {
  const m = entry.message
  if (entry.type!=='message' || m?.role!=='user' || m.attribution==='agent' || !visible(entry) || !visible(m)) return
  const clean = visibleText(m).replace(/<(system-reminder|system-notice)\b[^>]*>[\s\S]*?<\/\1>/g,'').trim()
  if (clean || (Array.isArray(m.content) && m.content.some(b=>b?.type==='image' && visible(b)))) return clean
}

export function finalAnswer(entry:Entry) {
  const m = entry.message
  if (entry.type!=='message' || m?.role!=='assistant' || !visible(entry) || !visible(m) || m.phase==='commentary' ||
    (m.stopReason && m.stopReason!=='stop') || (Array.isArray(m.content) && m.content.some(b=>b?.type==='toolCall'))) return ''
  return visibleText(m)
}

// A retention cut is exclusive and can fall inside a turn. Keep the same
// numbering as recall even across resets, but never replay pre-reset text.
export function priorRows(branch: Entry[], signal?: AbortSignal, cut?: number): Row[] {
  const rows: Row[] = []
  let turn = 0, currentStart = 0
  for (let i=0; i<(cut ?? branch.length); i++) {
    const entry = branch[i]
    if (cut !== undefined && entry.type === 'reset_boundary') rows.length = 0
    signal?.throwIfAborted()
    if (entry.type !== 'message' || !visible(entry)) continue
    const m = entry.message
    if (!m || !visible(m) || (m.role !== 'user' && m.role !== 'assistant')) continue
    const text = m.role==='user' ? userTurn(entry) : cut!==undefined ? finalAnswer(entry) : visibleText(m)
    if (text===undefined) continue
    if (m.role === 'user') {
      currentStart = rows.length
      turn++
    }
    if (!turn || !text.trim()) continue
    const time = typeof entry.timestamp === 'string' && entry.timestamp.endsWith('Z')
      ? entry.timestamp.match(/^\d{4}-\d\d-\d\dT\d\d:\d\d/)?.[0] ?? '' : ''
    rows.push({turn,role:m.role,text:text.trim(),time})
  }
  // Tool execution happens inside the newest user turn. Do not retrieve the
  // question itself, its in-progress answer or any earlier call in that turn.
  if (cut === undefined) rows.length = currentStart
  return rows
}

function label(row: Row) {
  return `[#${row.turn} ${row.role === 'user' ? '用户' : '助手'}${row.time ? ' '+row.time+'Z' : ''}]`
}
function boundary(s: string, index: number) {
  return index > 0 && /[\uDC00-\uDFFF]/.test(s[index]) ? index-1 : index
}

// Recount the entire rendered response, including headings, ellipses and the
// cursor. Token counts of adjacent substrings need not add up after BPE merges.
function fit(size: number, render: (n: number)=>string, budget: number, count: Count) {
  let lo = 0, hi = size, best = ''
  while (lo <= hi) {
    const n = Math.floor((lo+hi)/2)
    const candidate = render(n)
    if (count(candidate) <= budget) { best = candidate; lo = n+1 }
    else hi = n-1
  }
  return best
}

function pageText(title: string, cursor: string, text: string, offset: number, budget: number, count: Count) {
  if (offset >= text.length || offset !== boundary(text,offset)) return '无效的续读位置，请使用上次返回的 offset。'
  const render = (n: number) => {
    const end = boundary(text,offset+n)
    const more = end < text.length ? `\n… 续读${cursor ? ' '+cursor : ''} offset=${end}` : ''
    return `${title}\n${text.slice(offset,end)}${more}`
  }
  return fit(Math.min(text.length-offset,budget*10),render,budget,count) || '预算不足。'
}

function readTurn(rows: Row[], turn: number, offset: number, budget: number, count: Count) {
  const text = rows.filter(r=>r.turn===turn).map(r=>`${label(r)}\n${r.text}`).join('\n\n')
  if (!text) return '该轮没有符合条件的历史正文。'
  return pageText(`历史原文 #${turn}（仅供核实）`,`turn=${turn}`,text,offset,budget,count)
}

function search(rows: Row[], query: string, limit: number, budget: number, count: Count) {
  const phrase = query.toLowerCase(), terms = [...new Set(phrase.split(/\s+/))]
  if (terms.length > 12) return '请使用不超过 12 个关键词。'
  const hits: {row: Row, at: number, exact: boolean}[] = []
  const seen = new Set<string>()
  for (let i=rows.length-1; i>=0; i--) {
    const row = rows[i], body = row.text.toLowerCase()
    const at = body.indexOf(phrase)
    if (at < 0 && !terms.every(t=>body.includes(t))) continue
    const key = row.role+'\n'+row.text.replace(/\s+/g,' ')
    if (seen.has(key)) continue
    seen.add(key)
    hits.push({row,at:at < 0 ? body.indexOf(terms[0]) : at,exact:at >= 0})
  }
  if (!hits.length) return '当前分支的历史正文没有匹配项。可缩短关键词或切换角色。'
  // Stable sort keeps the newest match first within the same relevance class.
  hits.sort((a,b)=>Number(b.row.role==='user')-Number(a.row.role==='user') || Number(b.exact)-Number(a.exact))
  const selected = hits.slice(0,limit)
  let result = '历史片段（仅供核实，可按 turn 展开）'
  for (const [i,{row,at,exact}] of selected.entries()) {
    const head = `${result}\n${label(row)} `
    const endMatch = Math.min(row.text.length,at+(exact ? phrase.length : terms[0].length))
    const render = (radius: number) => {
      const start = Math.max(0,boundary(row.text,at-radius))
      const end = boundary(row.text,Math.min(row.text.length,endMatch+radius))
      return head+(start ? '…' : '')+row.text.slice(start,end).replace(/\s+/g,' ')+(end < row.text.length ? '…' : '')
    }
    const used = count(result)
    const target = Math.min(budget,Math.max(count(render(0)),used+Math.floor((budget-used)/(selected.length-i))))
    const next = fit(Math.min(row.text.length,240),render,target,count)
    if (!next) break
    result = next
  }
  return result.includes('\n') ? result : '关键词过长，请缩短关键词或提高预算。'
}

const isMilestoneId = (value: string) => /^P[0-9]{3,}$/.test(value)

function normalizeMilestone(value: unknown) {
  if (typeof value !== 'string') throw Error('milestone 参数无效')
  const milestone = value.trim()
  if (!milestone || milestone.length > 256) throw Error('milestone 须为 1-256 个字符')
  return milestone
}

function milestoneBudget(milestone: string, budget?: number) {
  const detail = isMilestoneId(milestone)
  const value = Math.min(budget ?? (detail ? 1800 : 800),detail ? 4000 : 1000)
  if (!Number.isSafeInteger(value) || value < 128) throw Error('预算至少为 128 tokens')
  return value
}

function milestoneOptions(milestone: string, options: MilestoneRecallOptions) {
  const offset = options.offset ?? 0, limit = options.limit ?? 5
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('续读位置无效')
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10) throw Error('检索选项无效')
  return {offset,limit,budget:milestoneBudget(milestone,options.budget)}
}

function milestoneRequest(args: RecallArgs) {
  if (args.milestone === undefined) return undefined
  if (args.query !== undefined || args.turn !== undefined || args.role !== undefined) throw Error('milestone 与 query、turn、role 互斥')
  const milestone = normalizeMilestone(args.milestone)
  return {milestone,...milestoneOptions(milestone,args)}
}

export function resolveMilestones<Context>(args: RecallArgs, ctx:Context, load?: MilestoneLoader<Context>) {
  const request = milestoneRequest(args)
  if (!request) return undefined
  return load?.(ctx,request.milestone) ?? []
}

function orderedMilestones(records: Milestone[], signal?: AbortSignal) {
  const ordered: Milestone[] = [], seen = new Set<string>()
  // Cold snapshots list records oldest first. Keep the nearest occurrence of
  // each ID and render newest first without touching storage or branch files.
  for (let i=records.length-1; i>=0; i--) {
    signal?.throwIfAborted()
    const row = records[i]
    if (!row || typeof row.id !== 'string' || !isMilestoneId(row.id)
      || typeof row.requirement !== 'string' || !row.requirement.trim()
      || typeof row.evidence !== 'string' || (!row.active && !row.evidence.trim()) || seen.has(row.id)) continue
    seen.add(row.id)
    ordered.push(row)
  }
  return ordered
}

function clipText(s: string, start: number, max: number) {
  const from = boundary(s,Math.max(0,Math.min(s.length,start)))
  const to = boundary(s,Math.min(s.length,from+max))
  return (from > 0 ? '…' : '')+s.slice(from,to)+(to < s.length ? '…' : '')
}

function clue(record: Milestone, terms: string[]) {
  const line = (s: string) => s.replace(/[\s\u0000-\u001f\u007f]+/g,' ').trim()
  const requirement = line(record.requirement), evidence = line(record.evidence)
  if (!terms.length) return clipText(requirement,0,96)
  for (const term of terms) {
    const lower = term.toLowerCase()
    for (const [prefix,body] of [['',requirement],['依据：',evidence]] as const) {
      const at = body.toLowerCase().indexOf(lower)
      if (at >= 0) return prefix+clipText(body,Math.max(0,at-24),96)
    }
  }
  return clipText(requirement,0,96)
}

function pageList(title: string, text: string, offset: number, limit: number, budget: number, count: Count) {
  if (offset >= text.length || offset !== boundary(text,offset)) return '无效的续读位置，请使用上次返回的 offset。'
  let limitEnd = offset
  for (let n=0; n<limit && limitEnd<text.length; n++) {
    const nl = text.indexOf('\n',limitEnd)
    if (nl < 0) { limitEnd = text.length; break }
    limitEnd = nl+1
  }
  const render = (n: number) => {
    const end = boundary(text,Math.min(limitEnd,offset+n))
    const more = end < text.length ? `\n… 续读 offset=${end}` : ''
    return `${title}\n${text.slice(offset,end)}${more}`
  }
  return fit(Math.min(limitEnd-offset,budget*10),render,budget,count) || '预算不足。'
}

export function milestoneRecall(records: Milestone[], milestone: string, count: Count, options: MilestoneRecallOptions = {}, signal?: AbortSignal) {
  const value = normalizeMilestone(milestone)
  const {offset,limit,budget} = milestoneOptions(value,options)
  signal?.throwIfAborted()
  const ordered = orderedMilestones(records ?? [],signal)
  if (isMilestoneId(value)) {
    const hit = ordered.find(row=>row.id === value)
    if (!hit) return `没有找到冷记录 ${value}。`
    if (hit.active) {
      const text = `要求：${hit.requirement}`+(hit.evidence ? `\n执行记录：${hit.evidence}` : '')
      return pageText(`常驻记录 #${hit.id}（摘要记录，非用户原话或验收依据）`,'',text,offset,budget,count)
    }
    const text = `要求：${hit.requirement}\n验证依据：${hit.evidence}`
    return pageText(`冷记录 #${hit.id}（仅供回溯，非用户原话或验收依据）`,'',text,offset,budget,count)
  }
  const terms = value === '*' ? [] : [...new Set(value.toLowerCase().split(/\s+/).filter(Boolean))]
  if (terms.length > 12) return '请使用不超过 12 个关键词。'
  const matches = value === '*' ? ordered : ordered.filter(row=>{
    const hay = `${row.id}\n${row.requirement}\n${row.evidence}`.toLowerCase()
    return terms.every(term=>hay.includes(term))
  })
  if (!matches.length) return value === '*' ? '当前分支没有有效冷记录。' : '没有匹配的冷记录。可缩短关键词或使用 * 列出全部。'
  const text = matches.map(row=>`- ${row.id}：${clue(row,terms)}`).join('\n')
  return pageList('冷记录线索（仅供回溯，非用户原话或验收依据）',text,offset,limit,budget,count)
}

export function recall(branch: Entry[], args: RecallArgs, count: Count, signal?: AbortSignal, milestones?: Milestone[]) {
  // In command mode OMP adds a newline and clips lines above 768 bytes,
  // appending an artifact notice. Stop the page before either can exceed the
  // budget or cause the next cursor to skip part of the original text.
  const wireCount = (s: string) => {
    if (s.split('\n').some(line=>Buffer.byteLength(line)>768)) return Infinity
    return Math.max(count(s),count(s+'\n'))
  }
  if (args.milestone !== undefined) {
    const request = milestoneRequest(args)!
    const text = milestoneRecall(milestones ?? [],request.milestone,wireCount,request,signal)
    signal?.throwIfAborted()
    const tokens = count(text)
    if (!Number.isSafeInteger(tokens) || tokens < 1 || !(wireCount(text) <= request.budget)) throw Error('无法保证输出预算，已停止返回冷记录')
    return {text,tokens,budget:request.budget}
  }
  const {turn, role='all', offset=0, limit=5} = args
  const query = args.query?.trim() ?? ''
  const detail = turn !== undefined
  const budget = Math.min(args.budget ?? (detail ? 1800 : 800),detail ? 4000 : 1000)
  if (!Number.isSafeInteger(budget) || budget < 128) throw Error('预算至少为 128 tokens')
  if (detail ? args.query !== undefined : !query) throw Error('请指定 query 或 turn，二选一')
  if (!detail && (query.length > 256 || args.offset !== undefined)) throw Error('关键词最长 256 个字符，offset 仅用于按轮次续读')
  if (detail && (!Number.isSafeInteger(turn) || turn < 1 || !Number.isSafeInteger(offset) || offset < 0)) throw Error('轮次或续读位置无效')
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10 || !['user','assistant','all'].includes(role)) throw Error('检索选项无效')
  const rows = priorRows(branch,signal).filter(row=>role==='all' || row.role===role)
  const text = detail ? readTurn(rows,turn,offset,budget,wireCount) : search(rows,query,limit,budget,wireCount)
  signal?.throwIfAborted()
  const tokens = count(text)
  if (!Number.isSafeInteger(tokens) || tokens < 1 || !(wireCount(text) <= budget)) throw Error('无法保证输出预算，已停止返回历史正文')
  return {text,tokens,budget}
}

export function registerRecall<Context>(pi, milestones?: MilestoneLoader<Context>) {
  const z = pi.zod
  pi.registerTool({
    name: recallName, label: '回查历史', approval: 'read', loadMode: 'discoverable',
    description: '历史决定或约束不清时用 query 查当前分支原话，优先用户，用 turn 展开。milestone 按 P001 编号查完整常驻或冷记录，关键词或 * 仅列冷档。摘要记录仅供回溯，非用户原话或验收。不例行调用。续读沿用参数和 offset。',
    parameters: z.object({
      query: z.string().max(256).optional(), role: z.enum(['user','assistant','all']).optional(),
      limit: z.number().int().min(1).max(10).optional().describe('最多几条，默认 5'),
      budget: z.number().int().min(128).max(4000).optional().describe('检索默认 800，最多 1000 tokens。按轮/编号展开默认 1800，最多 4000'),
      turn: z.number().int().min(1).optional().describe('从 1 开始，和 query 二选一'),
      offset: z.number().int().min(0).optional().describe('续读沿用查询参数和上次 offset'),
      milestone: z.string().max(256).optional().describe('P001 编号查完整记录，关键词（空格 AND）或 * 查冷档，与 query/turn/role 互斥')
    }),
    async execute(_id, args: RecallArgs, signal, _update, ctx) {
      signal?.throwIfAborted()
      const records = resolveMilestones(args,ctx,milestones)
      signal?.throwIfAborted()
      // OMP supplies these virtual packages only inside its extension host.
      // Deferring them keeps the same module importable in standalone Node tests.
      const {countTokens, Encoding} = await import('@oh-my-pi/pi-natives')
      const {tokenizerEncodingForModel} = await import('@oh-my-pi/pi-agent-core')
      const encoding = tokenizerEncodingForModel(ctx.model) ?? Encoding.O200kBase
      const {text,tokens,budget} = recall(ctx.sessionManager.getBranch(),args,s=>countTokens(s,encoding),signal,records)
      return {content:[{type:'text',text}],details:{tokens,budget,encoding}}
    }
  })
}
