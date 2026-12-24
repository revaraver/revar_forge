'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {inspectBranch,projectMemory}=require('./forge-compaction.ts')
const {capacity}=require('./summary-memory.ts')
const sid='test-branch'
const rule='- [P001][用户已确认] 只读数据库，长期保留'
const proposal='- [P002][AI 建议待确认] 新增界面功能'
const held='- [P003][用户已确认] 暂缓修复控件'
const task=n=>`P${String(n).padStart(3,'0')}`
const requirement=n=>`- [${task(n)}][用户已确认] 修复窗口 ${n} ${'样本'.repeat(80)}`
const done=n=>`- ${task(n)} [单次已验证] 控件 ${n} 验证通过`
function entry(id,items=[],progress=[],next='继续'){
  return {type:'compaction',id,method:'soft',preserveData:{forgeCompaction:{version:2}},
    summary:['## P0 长期硬约束与未完成目标',...items.length?items:['无'],'## 当前进展与决策',...progress.length?progress:['无'],'## 续接所需信息','无','## 下一步',next].join('\n')}
}
const range=Array.from({length:54},(_,i)=>i+4)
const bulk=entry('initial',[rule,proposal,held,...range.map(requirement)],['- P0长期 P004',done(1),done(2),done(3),...range.map(done)])
const delta=entry('second',[],['- P005 [已执行，待用户确认] 已提交 123a456 仍需修复','- P0重开 P006'],'处理 P007')
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forge-hot-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  return {root,read:(branch,id=sid)=>projectMemory(inspectBranch(structuredClone(branch)),id,root)}
}

test('小摘要不落盘，新交付整批保留，文件附录、拆轮前缀不计入容量且不参与指令',t=>{
  const {root,read}=fixture(t)
  const ids=range.slice(0,12)
  const first=entry('small',ids.map(requirement),ids.map(done))
  const second=entry('next')
  const suffix='\n---\n**Turn Context (split turn):**\n- P0重开 P004\n<files>\n'+'a'.repeat(16000)
  second.summary+=suffix
  const state=read([first,second])
  assert.equal(state.saved.size,0)
  assert(state.summary.endsWith(suffix));assert(state.summary.includes(done(4)))
  assert.equal(read([bulk]).saved.size,0)
  assert.deepEqual(fs.readdirSync(root),[])
  const wide=entry('wide',[],['正常进展'.repeat(3100)])
  assert(read([first,wide]).saved.size>0)
})

test('冷档只收较早的已验证单次工作，原记录可回查，不改变验收或权限，不重写日志',t=>{
  const {root,read}=fixture(t)
  const branch=[bulk,delta],original=structuredClone(branch)
  const state=read(branch)
  assert(state.saved.size>10)
  for(const n of [1,2,3,4,5,6,7,...range.slice(-capacity.recent)])assert(!state.saved.has(task(n)),task(n))
  for(const line of [rule,proposal,held,requirement(4),requirement(5),requirement(6),requirement(7),done(57)])assert(state.summary.includes(line))
  assert(!state.summary.includes(done(6)))
  assert(!state.summary.includes(requirement(8)))
  assert(!state.summary.includes(done(8)))
  assert.deepEqual(state.saved.get('P008'),{id:'P008',requirement:requirement(8),evidence:done(8)})
  assert.equal(state.retired.size,0)
  assert.deepEqual(state.details,[])
  assert.deepEqual(branch,original)
  assert(state.summary.length<bulk.summary.length*0.6)
  assert.equal(state.summary.split('冷档索引').length,2)
  const many=read([...branch,...Array.from({length:40},(_,i)=>entry('later'+i))])
  assert(!many.summary.includes(done(8)))
  assert.equal(many.saved.size,state.saved.size)
  assert.equal(fs.readdirSync(path.join(root,sid)).length,1)
  assert.equal(read([bulk,entry('sibling',[],['- P0重开 P008'])]).saved.has('P008'),false)
  assert.equal(read(branch,'fork').saved.size,state.saved.size)
  assert.deepEqual(fs.readdirSync(root).sort(),['fork',sid])
})

test('删除的冷文件从当前分支重建，坏文件不覆盖，写入失败保留原文和证据',t=>{
  const {root,read}=fixture(t),branch=[bulk,delta]
  const {saved}=read(branch),dir=path.join(root,sid)
  const file=path.join(dir,fs.readdirSync(dir)[0])
  fs.unlinkSync(file)
  assert.deepEqual(read(branch).saved,saved)
  fs.writeFileSync(file,'corrupt')
  fs.writeFileSync(path.join(root,'blocked'),'file')
  for(const id of [sid,'blocked']){
    const state=read(branch,id)
    assert.equal(state.saved.size,0)
    assert(state.summary.includes(requirement(8)) && state.summary.includes(done(8)))
    assert.match(state.warnings.join(''),/冷档不可用/)
    assert(!state.summary.includes('冷档索引'))
  }
  assert.equal(fs.readFileSync(file,'utf8'),'corrupt')
})

test('新反馈让单项重新常驻，旧归档不复活，明确用户变更按原编号继承',t=>{
  const {read}=fixture(t),branch=[bulk,delta]
  const user=content=>({type:'message',message:{role:'user',content}})
  for (const extra of [[user('P008 还没修好'),entry('fix')],[entry('fix',[],['- P0重开 P008'])]]) {
    const after=read([...branch,...extra,entry('retry')])
    assert(after.summary.includes(requirement(8)))
    assert(!after.saved.has('P008') && !after.executed.has('P008'))
    assert(after.saved.has('P009'))
  }
  const changed='- [P008][用户已确认] 修改控件宽度'
  const after=read([...branch,user('修改 P008 控件宽度'),entry('edit',[changed],['- P0变更 P008 | 修改 P008 控件宽度'])])
  assert(after.summary.includes(changed) && !after.summary.includes(requirement(8)))
  assert(!after.saved.has('P008'))
  const fake=read([...branch,entry('fake',[changed],['- P0变更 P008 | 修改 P008 控件宽度'])])
  assert.equal(fake.saved.get('P008').requirement,requirement(8))
  assert(!fake.summary.includes(changed))
})

test('仅标签、矛盾证据、长期混合要求和下一步提及的条目不归档',t=>{
  const {read}=fixture(t)
  const uncertain=entry('uncertain',range.map(requirement),[
    '- P004 [单次已验证] 修改了一点',
    '- P005 [单次已验证] 测试通过，还需核对残留问题',
    '- P006 [单次已验证] 已交付 5aa12bc，所有项目必须使用此布局',
    '- P007 [已执行，待用户确认] 部分完成，原话包含 [单次已验证] 测试通过',
    ...range.slice(4).map(done)])
  const state=read([uncertain,entry('todo',[],[],'复查 P008'),entry('later')])
  assert(state.saved.has('P009'))
  for(const n of [4,5,6,7,8])assert(state.summary.includes(requirement(n)))
  assert(state.summary.includes(done(8)))
})

test('旧摘要有无依据改写时逐项迁移，依据不足的旧任务可在后续补标，近期交付重新排序',t=>{
  const {read}=fixture(t)
  const first=entry('old',range.map(requirement))
  delete first.preserveData
  const legacy=entry('legacy',[requirement(4)+' 改写'],range.map(n=>done(n).replace('单次已验证','已执行，待用户确认')))
  delete legacy.preserveData
  const state=read([first,legacy,entry('upgrade')])
  assert(!state.saved.has('P004') && state.saved.has('P005'))
  assert(state.summary.includes(requirement(4)))
  const revised=entry('recheck',[],[done(4),done(5)])
  const again=read([first,legacy,revised,entry('later')])
  assert(!again.saved.has('P004') && !again.saved.has('P005'))
  assert(again.saved.has('P006'))
  assert(again.summary.includes(done(4)) && again.summary.includes(done(5)))
})
test('截断、非增强路径和异常结构均不创建归档，正常代际省略旧编号不再报缺失',t=>{
  const {read}=fixture(t)
  for (const extra of [{summary:'中断'},{method:'handoff'},{preserveData:{}},{summary:entry('bad',[rule,rule]).summary}]) {
    const state=read([bulk,{...delta,...extra}])
    assert.equal(state.saved.size,0)
    assert(state.summary.includes(rule))
  }
  const state=read([entry('old',[rule]),entry('inc',[proposal]),entry('new')])
  assert.deepEqual(state.details,[])
  for (const line of [rule,proposal]) assert.equal(state.summary.split(line).length,2)
})

test('旧会话整表长期标记不覆盖逐项判断，近期、显式钉住及未完项保留，重复验证不续期',t=>{
  const {read}=fixture(t)
  const items=range.map(requirement)
  items[1]+='，仍需补齐恢复'
  items[2]+='，所有项目只读'
  const list='- P0长期 '+range.map(task).join(' ')
  const old=entry('v1',items,[list,'- P0长期 P004',...range.map(done)])
  old.preserveData.forgeCompaction.version=1
  const repeat=entry('v2',[],[...range.map(done),done(7)])
  assert.equal(read([old]).saved.size,0)
  const state=read([old,repeat])
  for(const n of [4,5,6,...range.slice(-capacity.recent)]) assert(!state.saved.has(task(n)))
  assert(state.saved.has('P007'))
  assert(!state.summary.includes(list))
  assert.deepEqual(read([old,repeat,entry('again',[],range.map(done))]).saved,state.saved)
  assert.deepEqual(read([old,entry('upgrade',[],[list,...range.map(done)])]).saved,state.saved)
  assert.equal(read([entry('explicit',items,[list,...range.map(done)]),repeat]).saved.size,0)
})

test('引用冷档不触发返工，分句反馈只重开对应编号，抄回旧验证不能覆盖新反馈',t=>{
  const {read}=fixture(t)
  const message={type:'message',message:{role:'user',content:'P008 已修复。请修复 P009，P010 不用重做。'}}
  const branch=[bulk,delta,message,entry('feedback',[],[],'参考 P008 的验证结果。查看 P010 的记录。'),entry('stale',[],[done(9)])]
  const state=read(branch)
  assert(state.saved.has('P008') && state.saved.has('P010'))
  assert(!state.saved.has('P009') && !state.executed.has('P009'))
  assert(state.summary.includes(requirement(9)))
  const fixed=read([...branch,entry('new-proof',[],[done(9)+' 新版'])])
  assert(fixed.summary.includes(done(9)+' 新版'))
})

test('结构损坏沿用最近完整交接，保留新增要求和最新附录，不使上代附录和冷档复活',t=>{
  const {read}=fixture(t)
  const good=entry('good',[],['当前结论'],'待办动作')
  good.summary=good.summary.replace('## 续接所需信息\n无','## 续接所需信息\n关键路径')+'\n<files>\n旧附录'
  const added='- [P099][用户已确认] 新增未完成要求'
  const bad={...entry('bad'),summary:'## P0 长期硬约束与未完成目标\n'+added+'\n## 当前进展与决策\n中断\n<files>\n新附录'}
  const state=read([bulk,delta,good,bad])
  for(const word of ['当前结论','关键路径','待办动作',added,'新附录'])assert(state.summary.includes(word))
  assert(!state.summary.includes('旧附录') && !state.summary.includes(done(8)))
  assert.match(state.warnings.join(''),/结构不完整/)
})

test('长引文只折叠独立附引，完整账本保留条件、字面量和用户来源，坏档不折叠',t=>{
  const {read,root}=fixture(t)
  const body='长期保留所有项目的设置继承与工作目录选择行为，移到另一个项目下依照新位置继承。'
  const quote='我希望所有项目的设置继承与工作目录选择行为在移动到新位置以后还是保持一致'
  const rows=['','，必须只读','，先改 E:/work','，最多 17 次'].map((extra,i)=>`- [P10${i}][用户已确认] ${body}来源：“${quote}${extra}”。`)
  const snapshot=entry('long',[...rows,...range.map(requirement)])
  const state=read([snapshot])
  assert(state.summary.includes('引文回查') && !state.summary.includes(rows[0]))
  assert.equal(state.records.get('P100'),rows[0])
  for (const line of rows.slice(1)) assert(state.summary.includes(line))
  assert(read([entry('short',rows)]).summary.includes(rows[0]))
  const copied=read([snapshot,entry('echo',[rows[0].split('来源：')[0]])])
  assert(!copied.warnings.length && copied.records.get('P100')===rows[0])
  fs.writeFileSync(path.join(root,'blocked'),'file')
  const failed=read([snapshot,bulk,delta],'blocked')
  assert(failed.summary.includes(rows[0]))
  assert.match(failed.warnings.join(''),/冷档不可用/)
})
