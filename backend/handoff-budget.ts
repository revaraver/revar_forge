import {modelCounter} from './retention.ts'

export const handoffLimit = 6144
const fileLimit = 512, indexLimit = 384
const notice = '〔交接已节选，省略内容不代表授权或验收。按编号用 forge_recall milestone 或按原话用 query 回查。〕'
const headings = ['## P0 长期硬约束与未完成目标','## 当前进展与决策','## 续接所需信息','## 下一步']
const indexLine = /^(?:旧要求与后续用户发言有关|[-*] (?:关联索引|冷档索引|引文回查|历史索引))/
const split = '**Turn Context (split turn):**'
type Row = {line:string, id:number, cost?:number, kept?:boolean}

// File operations are appended in order. Retain whole recent entries and keep
// the wrapper balanced even if an older journal lacks the closing delimiter.
function recentFiles(files:string,count:(s:string)=>number) {
  if (!files || count(files)<=fileLimit) return files
  const lines = files.trimEnd().split(/\r?\n/)
  const kept:string[] = []
  let left = fileLimit-count('<files>\n</files>')
  for (let i=lines.length-1;i>0 && left>0;i--) {
    const line = lines[i]
    if (!line.trim() || line.trim()==='</files>') continue
    const cost = count('\n'+line)
    if (cost>left) {
      if (kept.length) break
      continue
    }
    kept.push(line)
    left-=cost
  }
  kept.reverse()
  for (let i=0;i<kept.length;i++) {
    const result = '<files>\n'+kept.slice(i).join('\n')+'\n</files>'
    if (count(result)<=fileLimit) return result
  }
  return ''
}

export function fitHandoff(text:string,count:(s:string)=>number):string {
  const filesAt = text.search(/^<files>[ \t]*\r?$/m)
  const main = filesAt<0 ? text : text.slice(0,filesAt)
  const files = filesAt<0 ? '' : text.slice(filesAt)
  const appendix = recentFiles(files,count)
  const lines = main.split(/\r?\n/)
  if (count(lines.filter(line=>indexLine.test(line)).join('\n'))<=indexLimit) {
    if (appendix===files && count(text)<=handoffLimit) return text
    if (appendix!==files) {
      const compact = main+notice+(appendix ? '\n'+appendix : '')
      if (count(compact)<=handoffLimit) return compact
    }
  }

  // Keep each requirement and execution record intact. A shortened quotation
  // could drop the condition on an approval. Preserve the input display order.
  const rows:Row[] = [], requirements:Row[] = [], statuses:Row[] = [], indexes:Row[] = []
  const progress:Row[] = [], resume:Row[] = [], next:Row[] = [], turn:Row[] = []
  const sections = [requirements,progress,resume,next]
  let section = progress
  let anchor = -1
  for (let i=0;i<lines.length;i++) {
    const line = lines[i].trimEnd()
    if (!line || line===notice) continue
    const row:Row = {line,id:0}
    rows.push(row)
    if (section===turn) { turn.push(row); continue }
    if ((line==='---' && lines[i+1]?.trim()===split) || line.trim()===split) {
      if (anchor<0) anchor=rows.length-1
      if (line==='---') row.line+='\n'+lines[++i]
      row.kept=true
      section=turn
      continue
    }
    const heading = headings.indexOf(line)
    if (heading>=0) {
      row.kept=true
      section=sections[heading]
      if (section===progress) anchor=rows.length
      continue
    }
    if (indexLine.test(line)) { indexes.push(row); continue }
    const id = /^[-*] (?:\[|\*\*)?P(\d{3,})\b/.exec(line)
    if (id) row.id=Number(id[1])
    if (section===progress && /^- (?:P\d{3,} \[(?:已执行，待用户确认|单次已验证)\]|\*\*P\d{3,} [^*]*已执行)/.test(line)) statuses.push(row)
    else section.push(row)
  }
  rows.splice(anchor<0 ? rows.length : anchor,0,{line:notice,id:0,kept:true})
  const render = ()=>rows.filter(row=>row.kept).map(row=>row.line).join('\n')
  let left = handoffLimit-count(render())
  const chosen:Row[] = []
  function take(group:Row[],quota=left) {
    for (const row of group) {
      if (left<=0 || quota<=0) break
      if (row.kept) continue
      const cost = row.cost ??= count('\n'+row.line)
      if (cost>left || cost>quota) continue
      row.kept=true
      chosen.push(row)
      left-=cost
      quota-=cost
    }
  }
  // Legacy journals can put the newest IDs first or last. Reserve space for
  // both sides of the ledger before redistributing unused narrative space.
  progress.reverse()
  requirements.sort((a,b)=>b.id-a.id)
  statuses.sort((a,b)=>b.id-a.id)
  take(next,768)
  take(resume,768)
  take(progress,1024)
  take(turn,1024)
  take(requirements,1280)
  take(statuses,768)
  if (appendix) {
    const fileRow:Row = {line:appendix,id:0}
    rows.push(fileRow)
    take([fileRow])
  }
  for (const group of [next,resume,progress,turn,requirements,statuses]) take(group)
  take(indexes,indexLimit)
  // Count the joined text too. Token boundaries can change at line breaks.
  let result = render()
  for (let excess=count(result)-handoffLimit; excess>0; excess=count(result)-handoffLimit) {
    while (excess>0) {
      const last = chosen.pop()
      if (!last) return count(notice)<=handoffLimit ? notice : ''
      last.kept=false
      excess-=last.cost!
    }
    result=render()
  }
  return result
}

export async function fitForModel(text:string,model):Promise<string> {
  return fitHandoff(text,await modelCounter(model))
}
