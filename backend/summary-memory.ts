import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { milestoneKey, readMilestones, saveMilestones, type Milestone } from './milestone-store.ts'

// Count plain characters, excluding the independent split-turn and files
// appendices. Hysteresis avoids moving one item on every small change.
export const capacity = { main:12000, ledger:7200, targetMain:9000, targetLedger:5200, recent:5 }
type Batch = { entryId:string, rows:Milestone[] }
export function newMemory() {
  return {
    pinned:new Set<string>(), completed:new Set<string>(), recent:new Set<string>(),
    cold:new Map<string,Batch>(), blocked:new Map<string,string>(), legacyInventory:new Set<string>()
  }
}
type Memory = ReturnType<typeof newMemory>
type Ledger = Map<string,string>
// New records must be explicitly marked as verified one-off deliveries.
// V1 used one label for all executed work, including ongoing restrictions.
// Migrate only concrete deliveries with a positive result; uncertainty stays hot.
const permanent = /长期|跨任务|持续生效|用户偏好|能并行的并行|默认要求|所有会话|未经|全程|绝不|每次测试|不改写|不自行|不再自动|不要操作|不强制|仅允许|始终|永久|以后每|今后|所有项目|所有测试|所有自动|沟通语言|只读|权限|授权|严禁|禁止|不得|不允许|不[可得]?擅自|隐私|强杀|保密|凭据|暂缓|先不做|验收后才|等待批准|勿重复|保留.{0,10}兼容|\b(?:always|never|must not|read.only)\b/i
const unresolved = /有待|待补|未解决|未完成|仍有问题|没(?:有)?通过|没有验证|无验证|未测试|未实测|待测|需复核|需核实|未核实|须按|未修复|未验证|待验证|未通过|(?:测试|验证|回归)失败|部分完成|尚需|仍须|仍需|待修|待处理|待实现|暂缓|阻塞|需用户决定|未落盘|未交付|未实施|待执行|需返工|需进一步|有遗留|要求补|待完善|须继续|\b(?:pending|blocked|failed|unverified)\b/i
const verified = /(?<![\w-])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![\w-])|通过.{0,12}(?:验证|测试|回归)|(?:回归|测试|单测|实测|验证|smoke|检查).{0,15}(?:已过|已通|通过|成功|完成|已验)|已验证|已实测|已验(?:[。；， ]|$)|\btests? passed\b/i
const legacyTask = /修复|解决|增加|实现|支持|优化|加入|交互|窗口|入口|侧栏|回车|排序|按钮|界面|对话|功能|展示|显示|滚动|音效|安装|插件|交付|清理|打包/
const legacyProof = /已实现和测过|(?:验证|测试|回归|多窗并发|单测).{0,8}有记录|隔离.{0,18}(?:已通|已过|通过)|\bsmoke\b.{0,24}验证[，。；]|已安装并能经.{0,12}调用/i
const pendingWork = /未完工|待跟进|还需|仍有遗留|继续处理|尚未|计划(?:验证|测试|回归)|未跑|未做|无法验证|未能|失败待查|仅部分|没有完成|仍待|暂未|后续还要/

type ChangeSet = {
  entryId:string, main:string, progress:string, records:Ledger, executed:Ledger, changed:Set<string>,
  updates:Ledger, previous:Ledger, users:string[], delta:boolean, valid:boolean, rewritten:Set<string>
}
export function updateMemory(memory:Memory, change:ChangeSet) {
  const {entryId,main,progress,records,executed,changed,updates,users,delta,valid} = change
  const { pinned, completed, cold, recent, legacyInventory } = memory
  // Positive evidence of remaining work always wins over an old completion.
  const reopened = new Set<string>()
  for (const line of progress.split(/\r?\n/)) {
    const match = /^- P0(长期|重开) ((?:P\d{3,}[ 、，,]*)+)$/.exec(line.trim())
    if (!match) continue
    const ids = new Set((match[2].match(/P\d{3,}/g) || []).filter(id=>records.has(id)))
    // Old prompts encouraged reprinting the whole inventory as permanent.
    // Such a list is not per-item evidence. Never undo a specific pin.
    if (match[1] === '长期' && ids.size >= 16 && ids.size >= records.size * 0.9) {
      if (!delta) for (const id of ids) legacyInventory.add(id)
      if ([...ids].every(id=>legacyInventory.has(id))) continue
    }
    for (const id of ids) {
      if (match[1] === '长期') pinned.add(id)
      else reopened.add(id)
    }
  }
  // A reference to an old result is not a request to redo it. Keep each
  // action local to the clause that names its target, including Chinese text.
  const pending = new Set<string>()
  const clauses = (text:string)=>text.split(/[。！？!?；;，,\r\n]/)
  const idsIn = (line:string)=>line.match(/\bP\d{3,}\b/g) || []
  for (const line of clauses(main.split('\n## 下一步')[1] || '')) {
    if (/无需|不必|不要|勿重|已完成/.test(line)) continue
    if (/参考|参照|借鉴|回查|沿用|查看/.test(line) && !/仍需|待处理|待修|返工|重开|重新验证|重新核对/.test(line)) continue
    if (/处理|复查|核对|验证|修复|继续|待办|跟进|重做|重开|补齐|未完|待查|排查|解决|完成|实施|实现|返工|^[-*\d.\s]*P\d{3,}\s*$/.test(line)) {
      for (const id of idsIn(line)) pending.add(id)
    }
  }
  for (const text of users) for (const line of clauses(text)) {
    if (/不要|不用|不必|无需|已修复|修复了|已经解决|已完成|没有问题|没问题|是否修复|修复记录|修复结果/.test(line)) continue
    if (/重开|重做|有问题|不对|没修|返工|继续修|还没|没完成|没解决|再改|修复|仍然.{0,6}(?:错误|失败|不行)/.test(line)) {
      for (const id of idsIn(line)) if (records.has(id)) reopened.add(id)
    }
  }
  for (const id of [...changed,...reopened,...pinned,...pending]) {
    completed.delete(id)
    cold.delete(id)
    if (changed.has(id) || reopened.has(id) || pending.has(id)) {
      recent.delete(id)
      const prior = change.previous.get(id) || executed.get(id)
      if (prior) memory.blocked.set(id,prior)
    }
    if (reopened.has(id)) executed.delete(id)
  }
  const fresh = new Set<string>()
  for (const [id,line] of updates) {
    if (executed.get(id)!==line || reopened.has(id) || pending.has(id)) continue
    if (memory.blocked.get(id)===line) {
      const prior = change.previous.get(id)
      if (prior) executed.set(id,prior)
      else executed.delete(id)
      continue
    }
    const repeated = change.previous.get(id)===line
    // A valid legacy snapshot can confirm a line previously seen only beside
    // a rejected rewrite. Its age is still that of the original delivery.
    if (repeated && (delta || completed.has(id))) continue
    if (!repeated) fresh.add(id)
    cold.delete(id)
    const requirement = records.get(id) || ''
    const legacy = !delta && legacyTask.test(requirement)
    const oneOff = legacy || line.startsWith(`- ${id} [单次已验证] `)
    // The status label itself is never proof. Only the description can
    // supply a test outcome or commit, and negative evidence takes priority.
    const proof = line.slice(line.indexOf(']')+1).trim()
    const evidence = verified.test(proof) || (legacy && legacyProof.test(proof))
    const delivered = valid && !change.rewritten.has(id) && oneOff && evidence && requirement.startsWith(`- [${id}][用户已确认] `)
      && !unresolved.test(proof) && !pendingWork.test(proof)
    // Count recent reports separately from archive eligibility. V1 full
    // snapshots repeatedly paraphrase old work, so keep first-report order.
    if (!delta || delivered) {
      if (delta) recent.delete(id)
      recent.add(id)
    }
    completed.delete(id)
    if (delivered && !pinned.has(id) && !permanent.test(requirement) && !permanent.test(proof)
        && !unresolved.test(requirement) && !pendingWork.test(requirement)) completed.add(id)
  }
  if (!delta || !valid || !entryId) return
  const weight = (id:string) => (records.get(id)?.length || 0) + (executed.get(id)?.length || 0) + 2
  let ledger = 0
  for (const id of records.keys()) if (!cold.has(id)) ledger += weight(id)
  const body = main.split('\n## 当前进展与决策')[1] || ''
  const rest = body.replace(/^- P\d{3,} \[(?:单次已验证|已执行，待用户确认)\] .*$/gm,'').length
  if (ledger < capacity.ledger && ledger + rest < capacity.main) return
  const candidates = [...completed].filter(id=>!cold.has(id) && executed.has(id) && records.has(id))
  const batch:Batch = {entryId,rows:[]}
  const keep = new Set([...recent].slice(-capacity.recent))
  for (const id of candidates) {
    if (ledger <= capacity.targetLedger && ledger+rest <= capacity.targetMain) break
    if (fresh.has(id) || keep.has(id)) continue
    batch.rows.push({id,requirement:records.get(id)!,evidence:executed.get(id)!})
    cold.set(id,batch)
    ledger -= weight(id)
  }
}

export function archiveRoot() {
  return join(process.env.PI_CODING_AGENT_DIR || resolve(homedir(), process.env.PI_CONFIG_DIR || '.omp','agent'),'forge-milestones')
}
// Replaying the branch determines the only eligible batches. No directory
// enumeration, mutable head, or model-provided filenames. A fork gets its own
// copies. Only a committed enhanced compaction can create a batch.
export function materialize(memory:Memory,sid:string,root=archiveRoot()) {
  const saved = new Map<string,Milestone>()
  const failed:string[] = []
  for (const batch of new Set(memory.cold.values())) {
    const {entryId,rows} = batch
    try {
      const key = milestoneKey(sid,entryId,rows)
      let data:Milestone[]
      try { data = readMilestones(root,sid,key) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        saveMilestones(root,sid,entryId,rows)
        data = readMilestones(root,sid,key)
      }
      for (const row of data) if (memory.cold.get(row.id)===batch) saved.set(row.id,row)
    } catch (error) { failed.push(entryId+' '+(error as Error).message) }
  }
  return {saved,failed}
}
