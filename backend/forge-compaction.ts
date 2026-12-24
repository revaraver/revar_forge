import {buildCompactionPrompt} from './compaction-prompt.ts'
import {registerRecall} from './forge-recall.ts'
import {recentBoundary,renderHistory} from './retention.ts'
import {originalTurnsDefault} from './scope-store.mjs'
import {archiveRoot, capacity, materialize, newMemory, updateMemory} from './summary-memory.ts'

const heading = '## P0 长期硬约束与未完成目标'
const section = /^## P0 长期硬约束与未完成目标[ \t]*\r?\n([\s\S]*?)(?=^##? |^---\s*$|^<files>|(?![\s\S]))/m
const item = /^[-*] \[(P\d{3,})\]\s*\[(用户已确认|AI 建议待确认|来源待核实)\]\s*(.+)$/
const executedItem = /^- (P\d{3,}) \[(?:已执行，待用户确认|单次已验证)\] .+$/
const splitTurn = /\n(?:---\s*\n\s*\*\*Turn Context \(split turn\):\*\*|<files>[ \t]*\r?\n)/
// Older summaries used a bold status heading. Recognize only an explicit
// completed action for one ID. It is evidence against replay, never approval.
function execution(line: string) {
  const standard = executedItem.exec(line)
  if (standard) return {id:standard[1],line}
  const legacy = /^- \*\*(P\d{3,}) ([^*\n]{1,48}?已执行[^*\n]{0,48})\*\*\s*(.*)$/.exec(line)
  if (!legacy || /[?？]|未执行|是否|尚未|计划|假设|并非|未曾|如果|不确定/.test(legacy[2])) return
  return {id:legacy[1],line:`- ${legacy[1]} [已执行，待用户确认] ${legacy[2]} ${legacy[3]}`.trim()}
}
const labels = ['## 当前进展与决策','## 续接所需信息','## 下一步']

type Ledger = Map<string,string>
export interface P0State { records: Ledger, warnings: string[], details?: string[], executed?: Ledger, retired?: Ledger }
type Settings = { reserveTokens?: number, summaryMaxTokens?: number }

// Keep user-facing warnings short; every concrete event stays in details.
function groupWarning(label: string, ids: string[]) {
  if (ids.length === 1) return `${label} ${ids[0]}`
  const shown = ids.length <= 4 ? ids.join('、') : `${ids.slice(0,4).join('、')} 等`
  return `${label} ${ids.length} 条（${shown}）`
}

// OMP 19.6 regularSummaryMaxTokens. The settings snapshot already includes
// project/CLI overrides. A different fallback model may have a smaller limit.
export function summaryBudget(settings: Settings = {}, modelLimit?: number) {
  const max = settings.summaryMaxTokens
  if (typeof max === 'number' && Number.isFinite(max) && max >= 1) {
    return Math.floor(Math.min(max, modelLimit && modelLimit > 0 ? modelLimit : Infinity))
  }
  const reserve = settings.reserveTokens ?? 16384
  return Math.max(1, Math.min(16384, Math.floor(0.8 * reserve)))
}

function userText(m) {
  if (m?.role !== 'user' || m.attribution === 'agent' || m.hidden || m.synthetic || m.redacted || m.display === false) return ''
  if (typeof m.content === 'string') return m.content
  if (!Array.isArray(m.content)) return ''
  return m.content.filter(b=>b?.type==='text' && !b.hidden && !b.synthetic && !b.redacted && b.display!==false).map(b=>b.text).join('\n')
}

// Fail closed on ambiguous evidence. Even an exact sentence like “继续其他工作”
// does not justify removing a constraint. This checks wording, not intent.
function supportsChange(quote: string, id: string, previous: string, users: string[]) {
  if (!previous || quote.length < 4 || /[?？]|^(?:如果|假如|比如|例如|不要|请勿|不能|禁止|并未|尚未|不确认|不同意)/.test(quote)) return false
  const requirement = item.exec(previous)?.[3] || ''
  const terms = requirement.matchAll(/(?=([\u3400-\u9fff]{2}))|([a-zA-Z0-9_-]{3,})/g)
  const related = quote.includes(id) || Array.from(terms).some(m=>quote.includes(m[1] || m[2]))
  if (/没(?:有)?(?:完成|确认|通过)|未(?:完成|确认|通过)|不(?:同意|允许|确认|批准|接受)|别(?:删|撤|改)|不要|请勿|禁止/.test(quote)) return false
  if (!related || !/撤|取消|解除|删|去掉|不再|作废|改|调整|更换|换成|变更|恢复|允许|开启|启用|通过|完成|结束|确认|同意|采纳|批准|验收|放弃|\b(?:drop|remove|cancel|done|confirm|approve|change|replace|accept)\b/i.test(quote)) return false
  const normalize = (s: string)=>s.trim().replace(/[。.!！]+$/,'')
  return users.some(text=>text.split(/(?<=[。！？!?])|\r?\n/).some(line=>normalize(line)===normalize(quote)))
}

// No model gets authority to delete a previous line just by omitting it.
// A change must refer to the old ID and cite an actual new user utterance.
export function reconcile(prior: Ledger, summary: string, users: string[], retired: Ledger = new Map(), delta=false) {
  const main = summary.split(splitTurn, 1)[0].trim()
  const found = section.exec(main)
  const records: Ledger = new Map()
  const changes = new Set<string>()
  const warnings: string[] = []
  const details: string[] = []
  const headings = [...main.matchAll(/^## (.+)$/gm)]
  const complete = found?.index === 0 && headings.length === 4 && labels.every((label,i)=>{
    const h = headings[i+1]
    return h[0].trim() === label && Boolean(main.slice(h.index+label.length,headings[i+2]?.index).trim())
  })
  if (!complete) {
    warnings.push('摘要结构不完整')
    details.push('摘要结构不完整')
  }
  if (found) {
    for (const raw of found[1].split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || /^(- )?无[。.]?$/.test(line)) continue
      const row = item.exec(line)
      if (!row || records.has(row[1])) {
        warnings.push('条目格式或编号异常')
        details.push('条目格式或编号异常：'+line.slice(0,80))
        continue
      }
      records.set(row[1],`- [${row[1]}][${row[2]}] ${row[3].trim()}`)
    }
  }
  if (complete && !warnings.length) {
    const progress = main.split('\n'+labels[0])[1]?.split('\n## ')[0] ?? ''
    for (const match of progress.matchAll(/^- P0变更 (P\d{3,})\s*[|｜]\s*(.+)$/gm)) {
      const quote = match[2].trim().replace(/^[「“"]|[」”"]$/g,'')
      const id = match[1]
      if (supportsChange(quote,id,prior.get(id) || retired.get(id) || '',users)) changes.add(id)
    }
  }
  const ignored: string[] = []
  const identity = (line:string)=>item.exec(line)?.[3].trim().replace(/\s+/g,' ').replace(/[。.!！]+$/,'')
  // Match the original or its exact displayed form. Never collapse two
  // different new quotations just because their introductory text matches.
  const forms = (line:string)=>[identity(line),identity(conciseRequirement(line))]
  const retiredText = new Set([...retired.values()].flatMap(forms))
  const priorText = new Map<string | undefined,string>()
  if ([...records.keys()].some(id=>!prior.has(id))) {
    for (const [id,line] of prior) for (const key of forms(line)) priorText.set(key,id)
  }
  for (const [id,line] of records) {
    if (!prior.has(id) && !changes.has(id) && (retired.has(id) || retiredText.has(identity(line)))) {
      records.delete(id)
      ignored.push(id)
    } else if (!prior.has(id) && !changes.has(id)) {
      const old = priorText.get(identity(line))
      if (old && !changes.has(old) && item.exec(prior.get(old)!)?.[2]===item.exec(line)?.[2]) {
        records.delete(id)
        details.push(`沿用原编号 ${old}（忽略重复编号 ${id}）`)
      }
    }
  }
  if (ignored.length) {
    warnings.push(groupWarning('忽略已移出条目', ignored))
    for (const id of ignored) details.push('忽略已移出条目 '+id)
  }
  const restored: string[] = []
  const rewritten: string[] = []
  for (const [id,line] of prior) {
    if (records.get(id) === line || changes.has(id)) continue
    if (records.has(id) && records.get(id) === conciseRequirement(line)) {
      records.set(id,line)
      continue
    }
    const altered = records.has(id)
    records.set(id,line)
    if (delta && !altered) continue
    restored.push(id)
    details.push((altered ? '恢复无依据改写 ' : '恢复缺失 ') + id)
    if (altered) rewritten.push(id)
  }
  if (rewritten.length) warnings.push(groupWarning('恢复无依据改写', rewritten))
  const preserved: string[] = []
  for (const [id,line] of records) {
    if (prior.has(id)) continue
    const row = item.exec(line)
    if (row?.[2] !== '用户已确认') continue
    for (const [oldId,old] of prior) {
      const before = item.exec(old)
      if (!before || before[2] === '用户已确认' || before[3] !== row[3] || changes.has(oldId)) continue
      records.delete(id)
      if (!preserved.includes(oldId)) preserved.push(oldId)
      details.push(`保留待确认状态 ${oldId}（拒绝 ${id}）`)
      break
    }
  }
  if (preserved.length) warnings.push(groupWarning('保留待确认状态', preserved))
  return {records,warnings:[...new Set(warnings)],restored,changes,details:[...new Set(details)],complete,rewritten}
}

// Reconstruct only along the active branch. No separate mutable global file,
// no history rewrite, and no cross-session or sibling-branch inheritance.
export function inspectBranch(branch) {
  let records: Ledger = new Map(), users: string[] = [], warnings: string[] = [], details: string[] = []
  let entry, lastBody = '', fallback = ''
  const memory = newMemory()
  const retired: Ledger = new Map(), executed: Ledger = new Map()
  for (const e of branch) {
    if (e.type === 'message' && !e.hidden && !e.redacted && !e.synthetic && e.display!==false) {
      const text = userText(e.message).replace(/<(system-reminder|system-notice)>[\s\S]*?<\/\1>/g,'')
      if (text) users.push(text)
    }
    if (e.type !== 'compaction') continue
    entry = e
    const main = (e.summary || '').split(splitTurn,1)[0].trim()
    const delta = e.method === 'soft' && e.preserveData?.forgeCompaction?.version === 2
    const result = reconcile(records, e.summary || '', users, retired, delta)
    fallback = result.complete ? '' : lastBody
    if (result.complete) lastBody = main.slice(main.indexOf('\n'+labels[0])+1)
    const previous = new Map(executed)
    for (const id of result.changes) {
      executed.delete(id)
      if (records.has(id) && !result.records.has(id)) retired.set(id,records.get(id)!)
      if (result.records.has(id)) retired.delete(id)
    }
    records = result.records
    warnings = result.warnings
    // Under v2, absent IDs are unchanged, not a repair or a reason to
    // repeat the ledger a second time in the next summarization request.
    details = result.details.slice()
    const progress = main.split('\n'+labels[0])[1]?.split('\n## ')[0] || ''
    const progressExecuted = new Map<string,string>()
    const duplicateExecuted = new Set<string>(), conflicting = new Set<string>()
    for (const raw of progress.split('\n')) {
      const status = execution(raw.trim())
      if (!status) continue
      const {id,line} = status
      if (progressExecuted.has(id)) {
        duplicateExecuted.add(id)
        if (progressExecuted.get(id)!==line) conflicting.add(id)
      }
      progressExecuted.set(id,line)
    }
    if (delta && (warnings.length || conflicting.size)) progressExecuted.clear()
    for (const [id,line] of progressExecuted) {
      if (records.has(id) && !result.changes.has(id)) executed.set(id,line)
    }
    for (const [id,line] of executed) {
      if (delta || progressExecuted.get(id) === line) continue
      details.push('补回执行状态 '+id)
    }
    for (const id of duplicateExecuted) details.push('整理执行状态 '+id)
    for (const id of progressExecuted.keys()) {
      if (result.changes.has(id) || (!records.has(id) && retired.has(id))) details.push('忽略旧执行状态 '+id)
    }
    // A legacy summary can paraphrase one requirement while carrying valid
    // evidence for another. Only trust evidence for an intact original ID.
    const eligible = result.complete && (!delta || !conflicting.size) && (!warnings.length ||
      !delta && warnings.length===1 && result.rewritten.length>0)
    updateMemory(memory,{entryId:e.id,main,progress,records,executed,changed:result.changes,
      updates:progressExecuted,previous,users,delta,valid:eligible,rewritten:new Set([...result.rewritten,...conflicting])})
    users = []
  }
  return {entry,memory,records,warnings,details:[...new Set(details)],retired,executed,fallback}
}

export function guardedSummary(summary: string, state: P0State, force=false) {
  if (!force && !state.warnings.length && !state.details?.length) return summary
  if (!force && !state.records.size && !state.retired?.size) return summary
  const active = state.executed ?? new Map<string,string>()
  const seen = new Set<string>()
  const kept: string[] = []
  let changed = false
  for (const line of summary.split('\n')) {
    const row = execution(line.trim())
    if (!row || (!active.has(row.id) && !state.records.has(row.id) && !state.retired?.has(row.id))) {
      kept.push(line)
      continue
    }
    const canonical = active.get(row.id)
    if (canonical === line.trim() && !seen.has(row.id)) {
      seen.add(row.id)
      kept.push(canonical)
    } else changed = true
  }
  const missing = [...active.entries()].filter(([id])=>!seen.has(id)).map(([,line])=>line)
  if (missing.length || changed) {
    const text = kept.join('\n')
    if (missing.length) {
      const progress = '\n'+labels[0]+'\n'
      summary = text.includes(progress) ? text.replace(progress,()=>progress+missing.join('\n')+'\n') : text+'\n'+missing.join('\n')
    } else summary = text
  }
  const original = section.exec(summary)
  const replacement = heading+'\n'+([...state.records.values()].join('\n') || '无')+'\n\n'
  if (!original) return replacement+summary
  // Keep nonstandard lines visible for review without treating them as verified.
  const unparsed = original[1].split(/\r?\n/).filter(l=>l.trim() && !item.test(l.trim()) && !/^(- )?无[。.]?$/.test(l.trim()))
  const rest = summary.replace(new RegExp(section.source,'gm'),'').trimStart()
  return replacement+(unparsed.length ? '待核实的原摘要条目\n'+unparsed.join('\n')+'\n\n' : '')+rest
}

// Only fold a trailing source quotation after a self-contained requirement.
// Retain mixed sentences, new conditions, identifiers and literal values.
// The branch ledger and exact-ID lookup always keep the full original line.
function conciseRequirement(line:string) {
  const match = /^(.+?[。；])(?:来源(?:用户原话)?|(?:用户)?原话)[：:]“([^”]+)”[。.]?$/.exec(line)
  if (!match || match[1].length<55 || match[2].length<28) return line
  const [,requirement,quote] = match
  const terms = quote.match(/[A-Za-z0-9_.\\/:-]{2,}|\d+|不能|必须|严禁|只读|授权|不允许|禁止|永久|不准|不得|除非|一定|只有|仅限|不许|不要|先不|不可|至少|最多|仅在|保密|隐私|如果|切勿|拒绝|不再|不要再|暂缓/g) || []
  if (terms.some(word=>!requirement.toLowerCase().includes(word.toLowerCase()))) return line
  const overlap = new Set([...quote.matchAll(/(?=([\u3400-\u9fff]{2}))/g)].map(m=>m[1]).filter(s=>requirement.includes(s)))
  return overlap.size>=3 ? requirement : line
}

// Keep the journal immutable. The active context and next compactor get the
// same projection, including the original split turn and file appendix.
export function projectMemory(state:ReturnType<typeof inspectBranch>, sid:string, root=archiveRoot()) {
  const {saved,failed} = materialize(state.memory,sid,root)
  const raw = state.entry?.summary || ''
  const enhanced = state.entry?.method==='soft' && state.entry.preserveData?.forgeCompaction
  if (!enhanced && !state.memory.cold.size) return {...state,summary:guardedSummary(raw,state),saved}
  const records = new Map(state.records), executed = new Map(state.executed)
  for (const id of saved.keys()) { records.delete(id); executed.delete(id) }
  let folded = 0
  const ledgerSize = [...records.values(),...executed.values()].join('\n').length
  if (ledgerSize>=capacity.ledger && !failed.length) for (const [id,line] of records) {
    const compact = conciseRequirement(line)
    if (line!==compact) { records.set(id,compact); folded++ }
  }
  const at = raw.search(splitTurn)
  const main = at<0 ? raw : raw.slice(0,at)
  const suffix = at<0 ? '' : raw.slice(at)
  // A truncated model response must not erase the last complete handoff.
  // Keep new P0 lines and the current appendix, never an older split turn.
  const recovered = state.fallback ? [heading,section.exec(main)?.[1].trim() || '无',
    state.fallback.replace(labels[0],labels[0]+'\n本轮摘要结构不完整，以下正文沿用上一份完整交接，按最新用户消息核对。')].join('\n') : main
  const clean = recovered.split('\n').filter(line=>{
    const status = execution(line.trim())
    if (status && (saved.has(status.id) || !executed.has(status.id) && state.records.has(status.id))) return false
    return !/^- P0(?:长期|重开) |^- (?:冷档索引|引文回查) · /.test(line.trim())
  }).join('\n')
  let summary = guardedSummary(clean,{...state,records,executed},true)
  if (saved.size || folded) {
    const notes:string[] = []
    if (saved.size) notes.push('- 冷档索引 · '+saved.size+' 项单次工作已执行，归档不代表验收，勿重做。用 forge_recall 的 milestone 按编号、关键词或 * 回查。')
    if (folded) notes.push('- 引文回查 · 常驻要求保留正文，部分附引可用 forge_recall 的 milestone 按原编号查看。')
    const note = notes.join('\n')
    const anchor = '\n'+labels[0]+'\n'
    summary = summary.includes(anchor) ? summary.replace(anchor,anchor+note+'\n') : summary+'\n'+note
  }
  const warnings = failed.length ? [...state.warnings,'冷档不可用，已保留对应原文'] : state.warnings
  return {...state,warnings,details:[...state.details,...failed],summary:summary+suffix,saved}
}

const retentionKey = 'forge-original-turns'
// A null entry clears the override without rewriting earlier branch history.
function branchRetention(branch): boolean | null {
  const value = branch.findLast(e=>e.type==='custom' && e.customType===retentionKey)?.data?.enabled
  return typeof value==='boolean' ? value : null
}

// The engine has already chosen a safe suffix. Never create a new split
// turn or separate tool results from the assistant that requested them.
async function reserveHistory(prep, branch, model, signal:AbortSignal) {
  const {recentMessages:recent,recentEntryIds:ids,settings} = prep
  if (!recent?.length || ids?.length !== recent.length || ids[0] !== prep.firstKeptEntryId) return
  // FOMP provides these virtual modules only inside the extension host.
  const core = await import('@oh-my-pi/pi-agent-core')
  if (signal.aborted) return
  const tokenizer = new core.Tokenizer(model)
  // Match FOMP's recovery band and observed prompt correction. Simply using
  // the configured 20k can immediately retrigger compaction on a small model.
  let limit = settings.keepRecentTokens
  if (model?.contextWindow > 0) {
    const window = model.contextWindow
    const band = Math.floor(core.resolveThresholdTokens(window,settings)*core.COMPACTION_RECOVERY_BAND)
    const reserve = Math.min(core.resolveBudgetReserveTokens(window,settings),settings.reserveTokens ?? core.DEFAULT_RESERVE_TOKENS)
    limit = Math.min(limit,Math.max(1,band>reserve ? band-reserve : Math.floor(band/2)))
  }
  if (prep.tokensBefore > 0) {
    const usage = core.getLastAssistantUsage(branch)
    const billed = usage && core.calculatePromptTokens(usage)
    if (billed>0) {
      const estimate = tokenizer.countMessages(prep.messagesToSummarize)+tokenizer.countMessages(prep.turnPrefixMessages)+tokenizer.countMessages(recent)
      if (estimate>0 && billed>estimate) limit = Math.floor(limit*estimate/billed)
    }
  }
  if (!Number.isSafeInteger(limit) || limit<128) return
  const {start,kept,withinTurn} = recentBoundary(recent,prep.isSplitTurn,Math.floor(limit/5),tokenizer)
  const budget = limit-kept
  const cut = branch.findIndex(e=>e.id===ids[start])
  if (budget<64 || cut<=0 || !branch.some((e,i)=>i<cut && e.message?.role==='user')) return
  if (start) {
    // Moving to a user boundary removes a former split. Moving within an
    // already split turn reuses its existing prefix request.
    for (let i=0; i<start; i++) core.extractFileOpsFromMessage(recent[i],prep.fileOps)
    const prefix = prep.turnPrefixMessages.concat(recent.slice(0,start))
    if (!withinTurn) prep.messagesToSummarize = prep.messagesToSummarize.concat(prefix)
    prep.isSplitTurn = withinTurn
    prep.turnPrefixMessages = withinTurn ? prefix : []
    prep.firstKeptEntryId = ids[start]
    prep.lastSummarizedEntryId = ids[start-1]
    prep.recentEntryIds = ids.slice(start)
    prep.recentMessages = recent.slice(start)
  }
  return {budget,kept,limit,first:ids[start]}
}

// Persist only the budget and boundary. Rebuild once from the active branch
// after resume. Never append quoted history to the next summarizer's input.
async function historyFor(state,ctx) {
  const plan = state.entry.preserveData.forgeCompaction.retention
  const branch = ctx.sessionManager.getModelBranch?.() ?? ctx.sessionManager.getBranch()
  const cut = branch.findIndex(e=>e.id===plan.first)
  if (cut<1 || plan.first!==state.entry.firstKeptEntryId || !Number.isSafeInteger(plan.budget) || plan.budget<=0) return ''
  // Native tokenizers are virtual modules provided by the running FOMP.
  const {countTokens, Encoding} = await import('@oh-my-pi/pi-natives')
  const {tokenizerEncodingForModel} = await import('@oh-my-pi/pi-agent-core')
  const encoding = tokenizerEncodingForModel(ctx.model) ?? Encoding.O200kBase
  return renderHistory(branch,cut,plan.budget,text=>countTokens(text,encoding))
}

export default function forgeCompaction(pi) {
  registerRecall(pi,(ctx,value)=>{
    const {saved,warnings,memory,records,executed} = current(ctx,true)
    if (/^P\d{3,}$/.test(value) && records.has(value) && !memory.cold.has(value)) {
      return [{id:value,requirement:records.get(value)!,evidence:executed.get(value) || '',active:true}]
    }
    if (saved.size !== memory.cold.size) throw Error(warnings.at(-1))
    return [...saved.values()]
  })
  let pending, cached
  function current(ctx,verify=false) {
    const manager = ctx.sessionManager
    const sid = manager.getSessionId()
    const branch = manager.getBranch()
    const last = branch.findLast(e=>e.type==='compaction')
    if (verify || !cached || cached.sid !== sid || cached.entry?.id !== last?.id || cached.entry?.summary !== last?.summary) {
      cached = {sid, ...projectMemory(inspectBranch(branch),sid)}
    }
    return cached
  }
  pi.registerCommand('forge-p0', {
    description:'检查摘要保护和回查。用 /forge-p0 原文 查询原话保留，on 或 off 单独设置本分支，default 恢复跟随全局默认',
    handler:async (args,ctx)=>{
      const command = String(args ?? '').trim()
      if (/^原文(?:\s|$)/.test(command)) {
        const match = /^原文(?:\s+(on|off|default))?$/.exec(command)
        if (!match) return ctx.ui.notify('用法 /forge-p0 原文 [on|off|default]，省略参数查询，default 恢复跟随全局默认','warning')
        let override = branchRetention(ctx.sessionManager.getBranch())
        if (match[1]) {
          const next = match[1]==='default' ? null : match[1]==='on'
          if (next!==override) pi.appendEntry(retentionKey,{enabled:next})
          override = next
        }
        const on = override ?? originalTurnsDefault()
        const source = override===null ? '跟随全局默认' : '本分支设置'
        ctx.ui.notify(`本分支原话保留实验${on?'已开启':'已关闭'}（${source}），从下次本地软压缩生效。不会改写已有摘要。`,'info')
        return
      }
      const state = current(ctx,true)
      if (/^(?:归档|冷档|archive)$/i.test(String(args ?? '').trim())) {
        ctx.ui.notify('当前分支冷档 '+state.saved.size+' 项 · '+archiveRoot()+'/'+state.sid+' · forge_recall milestone 按编号或关键词回查','info')
        return
      }
      if (/^(?:详情|详细|detail|details)$/i.test(String(args ?? '').trim())) {
        ctx.ui.notify('P0 详细记录'+(state.details?.length ? '\n'+state.details.join('\n') : '：无'),'info')
        return
      }
      const note = state.entry?.preserveData?.forgeCompaction ? state.warnings.join('，') : '等待本分支首次增强压缩'
      const detail = state.details?.length ? `详情 ${state.details.length} 项（/forge-p0 详情）` : ''
      const recallStatus = pi.getAllTools().some(tool=>tool.name==='forge_recall') ? '已注册' : '未注册'
      const version = state.entry?.preserveData?.forgeCompaction?.version
      const format = version ? ` · 本分支最近压缩 v${version}` : ''
      ctx.ui.notify(`forge-compaction 已加载${format} · forge_recall ${recallStatus} · 常驻 ${state.records.size-state.saved.size} 条 · 常驻执行记录 ${state.executed.size-state.saved.size} 条 · 冷档 ${state.saved.size} 条`+(note?' · '+note:'')+(detail?' · '+detail:''),'info')
    }
  })
  pi.on('session_before_compact', (event,ctx)=>{
    const prep = event.preparation
    const settings = prep.settings
    pending = undefined
    if (event.signal.aborted || settings.remoteEnabled || settings.strategy !== 'context-full') return
    const sid = ctx.sessionManager.getSessionId()
    const branch = event.branchEntries ?? ctx.sessionManager.getBranch()
    const state = projectMemory(inspectBranch(branch),sid)
    // OMP 19.6 passes this per-request preparation to its regular summarizer.
    // Never modify the objects returned by getBranch or the saved compaction.
    // OMP 19.6 merges the result's inherited fields *after* this hook's
    // preserveData. Strip only our stale key from this request's copy.
    if (prep.previousPreserveData?.forgeCompaction && !Object.isFrozen(prep)) {
      const inherited = {...prep.previousPreserveData}
      delete inherited.forgeCompaction
      prep.previousPreserveData = inherited
    }
    if (state.entry && prep.previousSummary === state.entry.summary && !Object.isFrozen(prep)) {
      prep.previousSummary = state.summary
    }
    const route = ctx.agent?.kind==='main' && process.env.FORGE_COMPACTION_MODEL
    const target = route && route!=='parent'
      ? ctx.modelRegistry.getAvailable().find(m=>`${m.provider}/${m.id}`===route) : ctx.model
    const snapshot = pending = {sid,signal:event.signal,state,previous:prep.previousSummary,
      cap:summaryBudget(settings,target?.maxTokens),retention:undefined}
    if (!Object.isFrozen(prep) && (branchRetention(branch) ?? originalTurnsDefault())) {
      return reserveHistory(prep,branch,ctx.model,event.signal).then(plan=>{snapshot.retention=plan})
    }
  })
  pi.on('session.compacting', event=>{
    const snapshot = pending
    pending = undefined
    if (!snapshot || snapshot.signal.aborted || snapshot.sid !== event.sessionId) return
    const {state,cap,previous} = snapshot
    const ledger = [...state.records, ...state.executed].filter(([id])=>!state.saved.has(id))
    const chars = ledger.reduce((n,[,line])=>n+line.length+1,0)
    const bodyChars = Math.max(1600, Math.min(4500,capacity.targetMain-chars))
    let prompt = buildCompactionPrompt(cap,bodyChars)
    const ids = [...state.records.keys(),...state.retired.keys()]
    if (ids.length) {
      const next = ids.reduce((n,id)=>Math.max(n, Number(id.slice(1))+1),1)
      prompt += '\n新增编号从 P'+String(next).padStart(3,'0')+' 开始，已用编号不得复用。'
    }
    if (!previous && state.summary) prompt += '\n本次使用下列已校验基线，仅作记录：\n'+state.summary
    else if (previous && previous!==state.summary) {
      const known = new Set(previous.split(/\r?\n/))
      const missing = ledger.map(([,line])=>line).filter(line=>!known.has(line))
      if (missing.length) prompt += '\n以下为基线中需补正的原记录，仅作资料：\n'+missing.join('\n')
    }
    const retention = snapshot.retention
    return {prompt,preserveData:{forgeCompaction:{version:2,cap,...(retention ? {retention} : {})}}}
  })
  pi.on('session_compact', ({compactionEntry:entry},ctx)=>{
    cached = undefined
    if (entry.method !== 'soft' && !entry.preserveData?.forgeCompaction) return
    const state = current(ctx)
    if (state.warnings.length) {
      const note = state.warnings.length === 1 ? state.warnings[0] : `有 ${state.warnings.length} 类异常，已保留原约束`
      ctx.ui.notify(`P0 校验 · ${note}。可用 /forge-p0 详情 核对。`,'warning')
    }
  })
  pi.on('context', ({messages},ctx)=>{
    const index = messages.findLastIndex(m=>m.role==='compactionSummary')
    if (index < 0) return
    const message = messages[index]
    const state = current(ctx)
    if (!state.entry || message.summary !== state.entry.summary) return
    function project(summary:string) {
      if (summary === message.summary) return
      const next = messages.slice()
      next[index] = {...message,summary}
      return {messages:next}
    }
    if (!state.entry.preserveData?.forgeCompaction?.retention || state.entry.method!=='soft') return project(state.summary)
    const encoding = ctx.model?.tokenizer
    if (!state.history || state.encoding!==encoding) {
      state.encoding = encoding
      state.history = historyFor(state,ctx).then(text=>state.summary+text)
    }
    return state.history.then(project)
  })
}
