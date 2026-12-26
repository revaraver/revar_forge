'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const {recall, milestoneRecall, resolveMilestones, registerRecall} = require('./forge-recall.ts')
// Use a deterministic conservative counter here. The offline OMP smoke test
// independently tokenizes the actual tool output received by the model.
const bytes = text=>Buffer.byteLength(text)
const user = (content,fields={})=>({type:'message',message:{role:'user',content,...fields}})
const assistant = content=>({type:'message',message:{role:'assistant',content}})
const compact = {type:'compaction',summary:'历史词 SUMMARY'}
const current = user('历史词 NOW')
const branch = [user('历史词 先检查文件'),assistant('历史词 AI 提案'),compact,user('历史词 不要写入只读目录'),compact,current]

test('原文可跨摘要检索，用户优先，去重并在同类中按新到旧排序',()=>{
  const entries=[...branch.slice(0,-1),user('历史词  先检查文件'),assistant('历史词 最新提案'),current]
  const {text,budget}=recall(entries,{query:'历史词'},bytes)
  assert.equal(budget,800)
  assert.deepEqual([...text.matchAll(/\[#(\d+) (用户|助手)/g)].map(m=>m[1]),['3','2','3','1'])
  assert.doesNotMatch(text,/SUMMARY|NOW/)
  assert.equal(text.split('先检查文件').length,2)
  assert.match(recall(entries,{query:'历史词',role:'assistant',limit:1},bytes).text,/最新提案/)
  assert.doesNotMatch(recall(entries,{query:'历史词',role:'user'},bytes).text,/提案/)
})

test('仅查传入分支，无跨会话缓存，按字面匹配中英文、路径及多个关键词',()=>{
  const a=[user('example/Git/TEST.ts [x]+ 继续'),compact,current]
  const b=[user('另一条会话'),compact,current]
  const args={query:'git/test.TS 继续'}
  assert.match(recall(a,args,bytes).text,/\[x\]\+/)
  assert.match(recall(b,args,bytes).text,/没有匹配/)
  assert.match(recall(a,{query:'[x]+'},bytes).text,/TEST/)
  assert.match(recall(a,{query:'[x]+ 不存在'},bytes).text,/没有匹配/)
  assert.match(recall(b,{turn:1},bytes).text,/另一条会话/)
  assert.match(recall(a,{turn:2},bytes).text,/没有符合/)
  assert.match(recall([],args,bytes).text,/没有匹配/)
})

test('隐藏、工具、思考、代理代发、提醒和当前轮不参与回查',()=>{
  const entries=[user('历史词 HIDDEN',{hidden:true}),user('历史词 AGENT',{attribution:'agent'}),
    user('<system-reminder>历史词 SYSTEM</system-reminder>\n历史词 VISIBLE'),
    assistant([{type:'thinking',thinking:'历史词 THINK'},{type:'toolCall',text:'历史词 CALL'},
      {type:'text',text:'历史词 REDACTED',redacted:true},{type:'text',text:'历史词 DISPLAY',display:false},
      {type:'text',text:'历史词 PUBLIC'}]),{type:'message',message:{role:'toolResult',content:'历史词 RESULT'}},
    compact,current,assistant('历史词 RUNNING')]
  for (const args of [{turn:1},{query:'历史词'}]) {
    const text=recall(entries,args,bytes).text
    assert.match(text,/VISIBLE/);assert.match(text,/PUBLIC/)
    assert.doesNotMatch(text,/SYSTEM|HIDDEN|AGENT|THINK|CALL|REDACTED|DISPLAY|RESULT|RUNNING|NOW|SUMMARY/)
  }
})

test('命中在长文末尾仍能返回，预算含标题和续读游标，跨页不丢字符',()=>{
  const original='内容𠮷与 ASCII '.repeat(80)+'历史词'
  const entries=[user(original),current]
  for (const budget of [128,256,500,800,1000,4000]) {
    const hit=recall(entries,{query:'历史词',budget},bytes)
    assert.match(hit.text,/历史词/);assert.equal(hit.budget,Math.min(budget,1000))
    assert(bytes(hit.text)<=hit.budget)
  }
  let offset=0,body=''
  for (let n=0;n<60;n++) {
    const part=recall(entries,{turn:1,offset,budget:160},bytes)
    assert(bytes(part.text)<=160);assert(part.text.isWellFormed())
    const cursor=/\n… 续读 turn=1 offset=(\d+)$/.exec(part.text)
    body+=part.text.slice(part.text.indexOf('\n')+1,cursor?.index)
    if (!cursor) break
    assert(+cursor[1]>offset);offset=+cursor[1]
  }
  assert.equal(body,'[#1 用户]\n'+original)
})

test('长单行在 OMP 截断之前分页，续读原文连续，命令附加换行也在预算内',()=>{
  const message='中文𠮷ABC'.repeat(300)+'原文结束'
  const entries=[user(message),current]
  const count=s=>Math.ceil(bytes(s)/3)
  let offset=0,body=''
  for(let n=0;n<10;n++) {
    const {text,budget}=recall(entries,{turn:1,offset,budget:5000},count)
    assert.equal(budget,4000)
    assert(text.split('\n').every(line=>bytes(line)<=768))
    const cursor=/\n… 续读 turn=1 offset=(\d+)$/.exec(text)
    body+=text.slice(text.indexOf('\n')+1,cursor?.index)
    if(!cursor) break
    assert(+cursor[1]>offset);offset=+cursor[1]
  }
  assert.equal(body,'[#1 用户]\n'+message)
  const hit=recall(entries,{query:'中文𠮷ABC',budget:256},count)
  assert(count(hit.text+'\n')<=256)
  assert(hit.text.split('\n').every(line=>bytes(line)<=768))
})

test('无效参数、异常计数和已取消的请求不会返回原文',()=>{
  for (const args of [{},{query:' '},{query:'a',turn:1},{turn:0},{query:'a',role:'tool'},{query:'a',limit:11},{query:'a',budget:16},{query:'a',offset:1},{turn:1,offset:-1}]) {
    assert.throws(()=>recall(branch,args,bytes))
  }
  assert.throws(()=>recall(branch,{turn:1},()=>NaN))
  assert.throws(()=>recall(branch,{turn:1},bytes,AbortSignal.abort()),{name:'AbortError'})
})

const milestones=[
  {id:'P001',requirement:'原始数据库只读',evidence:'已核对数据库权限'},
  {id:'P002',requirement:'保留界面要求',evidence:'数据库迁移脚本已备份'},
  {id:'P003',requirement:'暂缓界面调整',evidence:'等待用户确认'}
]

test('注册兼容 mock zod；仅指定 milestone 时才调用同步回调读取当前分支冷记录',()=>{
  const field={int(){return this},min(){return this},max(){return this},optional(){return this},describe(){return this}}
  const zod={string:()=>field,enum:()=>field,number:()=>field,object:fields=>fields}
  let tool, reads=[]
  registerRecall({zod,registerTool(t){tool=t}},ctx=>{reads.push(ctx);return ctx.rows})
  assert.equal(tool.name,'forge_recall')
  assert('milestone' in tool.parameters)
  assert.match(tool.description,/仅供回溯/)
  assert.doesNotThrow(()=>registerRecall({zod,registerTool(){}},undefined))
  const ctxA={rows:milestones.slice(0,1)}, ctxB={rows:milestones.slice(1)}
  assert.equal(resolveMilestones({query:'历史词'},ctxA,()=>{throw Error('不应读取')}),undefined)
  assert.equal(resolveMilestones({turn:1},ctxA,()=>{throw Error('不应读取')}),undefined)
  for (const args of [{milestone:'P001',query:'a'},{milestone:'P001',turn:1},{milestone:'P001',role:'all'},{milestone:' '},{milestone:42},{milestone:'P001',limit:11},{milestone:'P001',offset:-1},{milestone:'P001',budget:16}]) {
    assert.throws(()=>resolveMilestones(args,ctxA,()=>{throw Error('不应读取')}))
  }
  const loader=ctx=>{reads.push(ctx);return ctx.rows}
  assert.deepEqual(resolveMilestones({milestone:'P001'},ctxA,loader),ctxA.rows)
  assert.deepEqual(resolveMilestones({milestone:'*'},ctxB,loader),ctxB.rows)
  assert.deepEqual(reads,[ctxA,ctxB])
  assert.deepEqual(resolveMilestones({milestone:'P001'},ctxA,undefined),[])
  const history=recall(branch,{milestone:'P001'},bytes,undefined,ctxA.rows)
  assert.match(history.text,/原始数据库只读/)
  assert.doesNotMatch(history.text,/历史词|NOW|SUMMARY/)
})

test('编号显示完整要求与验证依据，关键词 AND/星号列表显示线索并按近到远排序',()=>{
  const detail=recall(branch,{milestone:'P001'},bytes,undefined,milestones).text
  assert.match(detail,/仅供回溯/)
  assert.match(detail,/非用户原话或验收依据/)
  assert.match(detail,/要求：原始数据库只读/)
  assert.match(detail,/验证依据：已核对数据库权限/)
  assert.doesNotMatch(detail,/\[#\d+ 用户\]/)
  assert.match(recall([],{milestone:'P999'},bytes,undefined,milestones).text,/没有找到冷记录/)
  assert.match(recall([],{milestone:'*'},bytes,undefined,[]).text,/没有有效冷记录/)
  assert.match(recall([],{milestone:'不存在空格'},bytes,undefined,milestones).text,/没有匹配的冷记录/)

  const all=recall([],{milestone:'*'},bytes,undefined,milestones).text
  assert.deepEqual([...all.matchAll(/^- (P\d+)/gm)].map(m=>m[1]),['P003','P002','P001'])
  const limited=recall([],{milestone:'*',limit:2},bytes,undefined,milestones).text
  assert.deepEqual([...limited.matchAll(/^- (P\d+)/gm)].map(m=>m[1]),['P003','P002'])

  const keyword=recall([],{milestone:'数据库 只读'},bytes,undefined,milestones).text
  assert.match(keyword,/^- P001/m)
  assert.match(keyword,/原始数据库只读/)
  assert.doesNotMatch(keyword,/P002|P003/)
  const upper=recall([],{milestone:'数据库 脚本'},bytes,undefined,milestones).text
  assert.match(upper,/^- P002/m)
  assert.doesNotMatch(upper,/P001|P003/)
  assert.match(recall([],{milestone:'a b c d e f g h i j k l m'},bytes,undefined,milestones).text,/不超过 12 个关键词/)
})

test('冷记录参数互斥校验、取消与无结果不伪装成历史原话',()=>{
  for (const args of [
    {milestone:'P001',query:'历史词'},{milestone:'P001',query:''},{milestone:'P001',turn:1},
    {milestone:'P001',role:'all'},{milestone:''},{milestone:'   '},{milestone:'x'.repeat(257)},
    {milestone:'P001',budget:16},{milestone:'P001',offset:-1},{milestone:'P001',limit:0},{milestone:'P001',limit:11}
  ]) assert.throws(()=>recall(branch,args,bytes,undefined,milestones))
  assert.throws(()=>recall([],{milestone:'P001'},()=>NaN,undefined,milestones))
  assert.throws(()=>recall([],{milestone:'P001'},bytes,AbortSignal.abort(),milestones),{name:'AbortError'})
  const missing=milestoneRecall([], 'P999', bytes)
  assert.match(missing,/没有/)
  assert.doesNotMatch(missing,/历史原文|用户/)
})

test('长冷记录按编号分页连续、预算内且不切断代理对与长行',()=>{
  const requirement='要求𠮷ABC'.repeat(180)
  const evidence='验证𠮷证据'.repeat(140)
  const rows=[{id:'P001',requirement,evidence}]
  let offset=0, body=''
  for (let n=0;n<100;n++) {
    const part=recall([],{milestone:'P001',offset,budget:220},bytes,undefined,rows)
    assert(bytes(part.text)<=220)
    assert(part.text.isWellFormed())
    assert(part.text.split('\n').every(line=>bytes(line)<=768))
    const cursor=/\n… 续读(?: .*)? offset=(\d+)$/.exec(part.text)
    body+=part.text.slice(part.text.indexOf('\n')+1,cursor?.index)
    if (!cursor) break
    assert(+cursor[1]>offset)
    offset=+cursor[1]
  }
  assert.equal(body,`要求：${requirement}\n验证依据：${evidence}`)
  const low='要求：'.length+requirement.indexOf('𠮷')+1
  assert.match(recall([],{milestone:'P001',offset:low},bytes,undefined,rows).text,/无效的续读位置/)
  assert.match(recall([],{milestone:'P001',offset:999999},bytes,undefined,rows).text,/无效的续读位置/)
})

test('长关键词/星号列表分页稳定、线索简短且近的在前，预算与行宽受控',()=>{
  const rows=[]
  for (let i=1;i<=8;i++) rows.push({
    id:`P00${i}`, requirement:`数据库 只读 第${i}项 `+'很长的要求𠮷'.repeat(60),
    evidence:`验证依据 第${i}项 `+'证据𠮷'.repeat(40)
  })
  let offset=0, body=''
  for (let n=0;n<60;n++) {
    const part=recall([],{milestone:'*',offset,budget:240},bytes,undefined,rows)
    assert(bytes(part.text)<=240)
    assert(part.text.isWellFormed())
    assert(part.text.split('\n').every(line=>bytes(line)<=768))
    const cursor=/\n… 续读(?: .*)? offset=(\d+)$/.exec(part.text)
    body+=part.text.slice(part.text.indexOf('\n')+1,cursor?.index)
    if (!cursor) break
    assert(+cursor[1]>offset)
    offset=+cursor[1]
  }
  const ids=[...body.matchAll(/^- (P\d+)/gm)].map(m=>m[1])
  assert.deepEqual(ids,['P008','P007','P006','P005','P004','P003','P002','P001'])
  assert(!body.includes('很长的要求𠮷'.repeat(60)))
  const keyword=recall([],{milestone:'数据库 只读 第3项',limit:3},bytes,undefined,rows).text
  assert.match(keyword,/^- P003/m)
  assert.doesNotMatch(keyword,/P001|P008/)
})

test('13 条记录 limit=3 可通过 offset 完整翻到最末记录（星号与关键词）',()=>{
  const rows=[]
  for (let i=1;i<=13;i++) rows.push({id:`P${String(i).padStart(3,'0')}`,requirement:`数据库 条目${i}`,evidence:`验证 ${i}`})
  for (const milestone of ['*','数据库 条目']) {
    let offset=0, ids=[]
    for (let n=0;n<20;n++) {
      const part=recall([],{milestone,offset,limit:3},bytes,undefined,rows)
      assert(bytes(part.text)<=1000)
      assert(part.text.isWellFormed())
      const pageIds=[...part.text.matchAll(/^- (P\d+)/gm)].map(m=>m[1])
      assert(pageIds.length<=3)
      ids.push(...pageIds)
      const cursor=/\n… 续读(?: .*)? offset=(\d+)$/.exec(part.text)
      if (!cursor) break
      assert(+cursor[1]>offset)
      offset=+cursor[1]
    }
    assert.deepEqual(ids,[...rows].reverse().map(row=>row.id))
  }
})
