'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'forge-compaction-test-'))
const previousData = process.env.FORGE_DATA
process.env.FORGE_DATA = dataDir
test.after(()=>{
  if (previousData===undefined) delete process.env.FORGE_DATA
  else process.env.FORGE_DATA=previousData
  fs.rmSync(dataDir,{recursive:true,force:true})
})
const {default:extension,inspectBranch,guardedSummary,summaryBudget} = require('./forge-compaction.ts')
const {buildCompactionPrompt} = require('./compaction-prompt.ts')
const rule = '- [P001][用户已确认] 原始数据库只读'
const task = '- [P002][用户已确认] 暂缓界面调整'
const proposal = '- [P003][AI 建议待确认] 调整颜色'
const changed = '- [P002][用户已确认] 恢复界面调整'
const render = (items,proof='无') => `## P0 长期硬约束与未完成目标\n${items.join('\n') || '无'}\n\n## 当前进展与决策\n${proof}\n## 续接所需信息\n无\n## 下一步\n继续`
const commit = (summary,id) => ({type:'compaction',id,method:'soft',summary})
const message = (content,role='user') => ({type:'message',message:{role,content}})
const start = commit(render([rule,task,proposal]),'first')
function loadExtension(appendEntry) {
  const field={int(){return this},min(){return this},max(){return this},optional(){return this},describe(){return this}}
  const zod={string:()=>field,enum:()=>field,number:()=>field,object:fields=>fields}
  const hooks={},commands={}
  extension({zod,appendEntry,registerTool(tool){assert.equal(tool.name,'forge_recall')},registerCommand(name,def){commands[name]=def},on:(type,fn)=>{hooks[type]=fn}})
  return {hooks,commands}
}

test('原话保留只在分支设置变化时记账，同值覆盖可跨全局切换，default 恢复跟随',async()=>{
  const scopes=require('./scopes.cjs')({dataDir,broadcast(){}})
  const branch=[], notices=[]
  const {commands}=loadExtension((customType,data)=>branch.push({type:'custom',customType,data}))
  const ctx={sessionManager:{getBranch:()=>branch},ui:{notify:(message,level)=>notices.push({message,level})}}
  async function check(command,pattern,count,level='info'){
    await commands['forge-p0'].handler(command,ctx)
    const notice=notices.shift()
    assert.equal(notice.level,level)
    assert.match(notice.message,pattern)
    assert.equal(branch.length,count,command)
  }
  await check('原文',/已关闭.*全局默认/,0)
  await check('原文 default',/已关闭.*全局默认/,0)
  await check('原文 off',/已关闭.*本分支设置/,1)
  scopes.scopeUpdate({scope:'global',patch:{originalTurns:true}})
  await check('原文',/已关闭.*本分支设置/,1)
  await check('原文 off',/已关闭.*本分支设置/,1)
  await check('原文 default',/已开启.*全局默认/,2)
  await check('原文 on',/已开启.*本分支设置/,3)
  scopes.scopeUpdate({scope:'global',patch:{originalTurns:false}})
  await check('原文',/已开启.*本分支设置/,3)
  await check('原文 invalid',/default.*全局默认/,3,'warning')
  await check('原文 default',/已关闭.*全局默认/,4)
  await check('原文',/已关闭.*全局默认/,4)
})

test('原话查询沿用旧分支记录且不写入',async()=>{
  const {commands}=loadExtension()
  for (const enabled of [true,false]) {
    const branch=[{type:'custom',customType:'forge-original-turns',data:{enabled}}]
    let notice
    const ctx={sessionManager:{getBranch:()=>branch},ui:{notify:message=>{notice=message}}}
    await commands['forge-p0'].handler('原文',ctx)
    assert.match(notice,enabled?/已开启.*本分支设置/:/已关闭.*本分支设置/)
  }
})

test('19.6 主摘要预算、模型限制和分段目标',()=>{
  assert.equal(summaryBudget({}),13107)
  assert.equal(summaryBudget({reserveTokens:32768}),16384)
  assert.equal(summaryBudget({summaryMaxTokens:24576},12000),12000)
  for(const [cap,n] of [[24576,8000],[13107,7864],[12000,7200]]){
    const prompt = buildCompactionPrompt(cap)
    assert.match(prompt,new RegExp(`不超过 ${n} tokens`))
    assert.equal(prompt.match(/^## .+$/m)[0],'## P0 长期硬约束与未完成目标')
  }
})

test('连续 30 代漏项、无依据改写、改编号升级、合法变更、部分确认及重连',()=>{
  const branch=[start]
  for(let n=1;n<=30;n++){
    let text = render([changed,proposal.replace('AI 建议待确认','用户已确认')])
    if(n===10){branch.push(message('现在恢复界面调整'));text=render([changed],'- P0变更 P002 | 现在恢复界面调整')}
    if(n===16){branch.push(message('确认界面调整已完成'));text=render([],'- P0变更 P002 | 确认界面调整已完成')}
    if(n>16)text = render([proposal.replace('P003','P004').replace('AI 建议待确认','用户已确认')])
    if(n===6)text = '不完整的交接文档'
    if(n===19)text = render([changed])
    branch.push(commit(text,String(n)))
    const state=inspectBranch(structuredClone(branch))
    assert.equal(state.records.get('P001'),rule)
    assert.equal(state.records.get('P002'),n<10?task:n<16?changed:undefined)
    assert.equal(state.records.get('P003'),proposal)
    assert.equal(state.records.size,n<16?3:2)
    const repaired=guardedSummary(text,state)
    assert(repaired.startsWith('## P0 '))
    assert.equal(repaired.split(rule).length,2)
  }
})

test('伪造撤销、工具输出、提问、重复编号、截断、伪前缀不能授权删除',()=>{
  const quote='解除数据库只读限制'
  const output=render([],'- P0变更 P001 | '+quote)
  for(const [m,s] of [
    [message(quote,'toolResult'),output], [message(quote,'assistant'),output],
    [message('其他要求'),output], [message(quote+'？'),output], [message('不要'+quote),output],
    [message(quote),output.split('## 下一步')[0]],
    [message(quote),render([task,task],'- P0变更 P001 | '+quote)],
    [message(quote),render([])+'\n---\n**Turn Context (split turn):**\n'+output],
    ...['继续其他工作','确认其他任务已完成','数据库只读限制不要解除','原始数据库已完成？'].map(text=>[message(text),render([],'- P0变更 P001 | '+text)])
  ]){
    assert.equal(inspectBranch([start,m,commit(s)]).records.get('P001'),rule)
  }
})

test('保留执行证据直到用户确认，最后一条移出后防止被重新写入',()=>{
  const line='- P002 [已执行，待用户确认] 手工复核通过'
  const branch=[commit(render([task],line)),commit(render([]))]
  const state=inspectBranch(branch)
  const restored=guardedSummary(render([]),state)
  assert(restored.includes(line))
  assert.equal(guardedSummary(restored,state),restored)
  branch.push(message('确认界面调整已完成。'),commit(render([],'- P0变更 P002 | 确认界面调整已完成')),commit(render([changed])))
  const done=inspectBranch(branch)
  assert.equal(done.records.size,0);assert.equal(done.executed.size,0)
  assert.equal(guardedSummary(render([changed]),done),render([]))
})

test('已撤销或仍有效的同文要求不能靠换号复活或重复，用户可按原编号恢复',()=>{
  const history=[start,message('取消 P002 界面调整'),commit(render([],'- P0变更 P002 | 取消 P002 界面调整'))]
  const clone=commit(render([task.replace('P002','P008')+'。',rule.replace('P001','P009')]))
  const state=inspectBranch([...history,clone])
  assert.deepEqual([...state.records.keys()],['P001','P003'])
  assert(!guardedSummary(clone.summary,state).includes('P008'))
  const again=inspectBranch([...history,clone,message('恢复 P002 界面调整'),commit(render([task],'- P0变更 P002 | 恢复 P002 界面调整'))])
  assert.equal(again.records.get('P002'),task)
})

test('冻结或不匹配的基线只补缺失行，不重复注入附录和完整摘要',()=>{
  const {hooks}=loadExtension(),branch=[start,commit(render([task])+'\n<files>\n上一代文件','latest')]
  const ctx={sessionManager:{getBranch:()=>branch,getSessionId:()=>'guard'},model:{maxTokens:32768}}
  const preparation=Object.freeze({settings:{strategy:'context-full'},previousSummary:branch.at(-1).summary})
  hooks.session_before_compact({branchEntries:branch,preparation,signal:{aborted:false}},ctx)
  const {prompt}=hooks['session.compacting']({sessionId:'guard'})
  assert(prompt.includes(rule) && prompt.includes(proposal))
  assert(!prompt.includes('上一代文件') && !prompt.includes(task))
})

test('大量自动补回不弹长警告，保留 P0 与执行状态并记录明细',async()=>{
  const count=40
  const rules=Array.from({length:count},(_,i)=>`- [P${String(i+1).padStart(3,'0')}][用户已确认] 约束${i+1}`)
  const execs=rules.slice(0,12).map((_,i)=>`- P${String(i+1).padStart(3,'0')} [已执行，待用户确认] 依据${i+1}`)
  const branch=[
    commit(render(rules,execs.join('\n')),'bulk-1'),
    commit(render([]),'bulk-2')
  ]
  const state=inspectBranch(structuredClone(branch))
  assert.equal(state.records.size,count)
  for(const line of rules) assert([...state.records.values()].includes(line))
  assert.equal(state.executed.size,12)
  assert.deepEqual(state.warnings,[])
  assert.equal(state.details.length,count+12)
  assert(state.details.includes('恢复缺失 P001'))
  assert(state.details.includes('补回执行状态 P001'))
  const guarded=guardedSummary(render([]),state)
  for(const line of [...rules,...execs]) assert(guarded.includes(line))
  assert.equal(guardedSummary(guarded,state),guarded)
  assert.deepEqual(inspectBranch(structuredClone(branch)).details,state.details)

  const {hooks,commands}=loadExtension()
  const notified=[]
  const ctx={sessionManager:{getBranch:()=>branch,getSessionId:()=>'bulk'},model:{maxTokens:32768},
    ui:{notify:(message,level)=>notified.push({message,level})}}
  hooks.session_before_compact({branchEntries:branch,preparation:{settings:{strategy:'context-full',summaryMaxTokens:24576}},signal:{aborted:false}},ctx)
  const out=hooks['session.compacting']({sessionId:'bulk'},ctx)
  assert(out.prompt.includes(rules[0]))
  hooks.session_compact({compactionEntry:branch[1]},ctx)
  assert.equal(notified.length,0)

  const detailMessages=[]
  await commands['forge-p0'].handler('详情',{...ctx,ui:{notify:(message,level)=>detailMessages.push({message,level})}})
  assert.equal(detailMessages.length,1)
  assert(detailMessages[0].message.includes('恢复缺失 P001'))
  assert(detailMessages[0].message.includes('补回执行状态 P001'))
})

test('必要警告保持精简并保留完整明细，不把普通补回重复报为异常',async()=>{
  const prior=commit(render([
    rule,
    '- [P002][用户已确认] 暂缓界面调整',
    '- [P003][AI 建议待确认] 调整颜色'
  ],'- P002 [已执行，待用户确认] 手工验证'),'warn-1')
  const bad=commit(render([
    rule,
    '- [P004][用户已确认] 调整颜色'
  ]),'warn-2')
  const state=inspectBranch([prior,bad])
  assert.equal(state.records.get('P003'),'- [P003][AI 建议待确认] 调整颜色')
  assert.equal(state.records.has('P004'),false)
  assert.deepEqual(state.warnings,['保留待确认状态 P003'])
  assert(state.details.includes('恢复缺失 P002'))
  assert(state.details.includes('补回执行状态 P002'))
  assert(state.details.some(line=>line.startsWith('保留待确认状态 P003')))
  assert(!state.warnings.some(line=>line.includes('已恢复缺失')))

  const items=Array.from({length:6},(_,i)=>`- [P${String(i+1).padStart(3,'0')}][AI 建议待确认] 提案${i+1}`)
  const proof=items.map((_,i)=>{
    const id=`P${String(i+1).padStart(3,'0')}`
    return `- P0变更 ${id} | 取消 ${id} 提案${i+1}`
  }).join('\n')
  const retiredBranch=[
    commit(render(items),'retire-0'),
    ...items.map((_,i)=>message(`取消 P${String(i+1).padStart(3,'0')} 提案${i+1}`)),
    commit(render([],proof),'retire-1'),
    commit(render(items),'retire-2')
  ]
  const retired=inspectBranch(structuredClone(retiredBranch))
  assert.equal(retired.records.size,0)
  assert.equal(retired.warnings.length,1)
  assert.match(retired.warnings[0],/^忽略已移出条目 6 条/)
  assert.equal(retired.details.filter(line=>line.startsWith('忽略已移出条目 ')).length,6)
  assert(!guardedSummary(render(items),retired).includes('提案1'))

  const {hooks}=loadExtension()
  const notified=[]
  const ctx={sessionManager:{getBranch:()=>retiredBranch,getSessionId:()=>'retire'},model:{maxTokens:32768},
    ui:{notify:(message,level)=>notified.push({message,level})}}
  hooks.session_compact({compactionEntry:retiredBranch.at(-1)},ctx)
  assert.equal(notified.length,1)
  assert(notified[0].message.length<120)
  assert.match(notified[0].message,/忽略已移出条目 6 条/)
})

test('按 ID 更新执行证据、替换旧行并去重，确认后清除旧状态',()=>{
  const oldLine='- P002 [已执行，待用户确认] 旧依据'
  const newLine='- P002 [已执行，待用户确认] 新依据'
  const first=commit(render([rule,task],oldLine),'exec-1')
  const second=commit(render([],newLine),'exec-2')
  const state=inspectBranch([first,second])
  assert.equal(state.records.get('P002'),task)
  assert.equal(state.executed.get('P002'),newLine)
  assert.deepEqual(state.warnings,[])
  const repaired=guardedSummary(render([],newLine),state)
  assert(repaired.includes(newLine))
  assert(!repaired.includes(oldLine))
  assert.equal(repaired.split(newLine).length,2)
  const mixed=guardedSummary(render([],oldLine),state)
  assert(mixed.includes(newLine))
  assert(!mixed.includes(oldLine))
  assert.equal(mixed.split('- P002 [已执行，待用户确认]').length,2)

  const dupBranch=[first,commit(render([],newLine+'\n'+newLine),'exec-dup')]
  const dup=inspectBranch(structuredClone(dupBranch))
  assert.deepEqual(dup.warnings,[])
  assert(dup.details.includes('整理执行状态 P002'))
  const fixed=guardedSummary(dupBranch[1].summary,dup)
  assert.equal(fixed.split(newLine).length,2)
  assert.equal(fixed.split('- P002 [已执行，待用户确认]').length,2)

  const confirmed=commit(render([],'- P0变更 P002 | 确认界面调整已完成\n'+oldLine),'exec-3')
  const done=inspectBranch([first,message('确认界面调整已完成'),confirmed])
  assert.equal(done.records.has('P002'),false)
  assert.equal(done.executed.size,0)
  assert.deepEqual(done.warnings,[])
  assert(done.details.includes('忽略旧执行状态 P002'))
  const clean=guardedSummary(confirmed.summary,done)
  assert(!clean.includes(oldLine))
  assert(clean.includes('确认界面调整已完成'))
})

test('旧加粗标题的执行证据跨压缩保留，文件附录不干扰结构校验，也不赋予用户确认',()=>{
  const old = '- [P034][用户已确认] 暂缓制作，保留开发方式'
  const previous = render([old],'- **P034 专属 EXE 已执行（待用户确认/运行）：** 生成 win-runtime/revar_forge.exe')
  const current = render([old])+'\n<files>\n## 额外标题\n</files>'
  const state = inspectBranch([commit(previous),commit(current)])
  assert.equal(state.records.get('P034'),old)
  assert.equal(state.warnings.length,0)
  assert.match(guardedSummary(current,state),/P034 \[已执行，待用户确认\].*win-runtime/)
  assert.equal(inspectBranch([commit(render([old],'- **P034 是否已执行？** 不确定'))]).executed.size,0)
})

test('失败重试、跨分支、handoff 隔离；不修改原消息，下一代带回遗漏的 P0',()=>{
  const {hooks}=loadExtension()
  const summary=render([])
  const branch=[start,commit(summary,'second')]
  const ctx={sessionManager:{getBranch:()=>branch,getSessionId:()=>'a'},model:{maxTokens:32768}}
  const messages=[{role:'compactionSummary',summary}]
  const result=hooks.context({messages},ctx)
  assert(result.messages[0].summary.includes(rule));assert.equal(messages[0].summary,summary)
  assert.equal(hooks.context({messages},{sessionManager:{getBranch:()=>[branch[1]],getSessionId:()=>'b'}}),undefined)
  assert.equal(hooks.context({messages},{sessionManager:{getBranch:()=>[commit(summary,'sibling')],getSessionId:()=>'a'}}),undefined)
  const prepare=(strategy,aborted=false)=>hooks.session_before_compact({branchEntries:branch,preparation:{settings:{strategy,summaryMaxTokens:24576}},signal:{aborted}},ctx)
  const run=()=>hooks['session.compacting']({sessionId:'a'},ctx)
  prepare('handoff');assert.equal(run(),undefined)
  prepare('context-full',true);assert.equal(run(),undefined)
  prepare('context-full');assert(run().prompt.includes(rule))
  assert.equal(run(),undefined)
})
