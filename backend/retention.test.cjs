const test = require('node:test')
const assert = require('node:assert/strict')
const {renderHistory,recentBoundary,historyFor} = require('./retention.ts')
const {recall} = require('./forge-recall.ts')
const count = s=>Buffer.byteLength(s)
const user = (content,fields={})=>({type:'message',message:{role:'user',content,...fields}})
const answer = (content,fields={})=>({type:'message',message:{role:'assistant',content,...fields}})

test('旧保留计划回放也受 3072 上限约束，较小配额和原切点仍生效',async()=>{
  const branch=[user('开头'+'长'.repeat(4000)+'尾部'),{...user('保留区'),id:'cut'}]
  const ctx={sessionManager:{getBranch:()=>branch}}
  for (const budget of [700,18000]) {
    const retention=Object.freeze({first:'cut',budget})
    const entry={method:'soft',firstKeptEntryId:'cut',preserveData:{forgeCompaction:{version:2,retention}}}
    const text=await historyFor(entry,ctx)
    assert.match(text,/开头.*尾部/)
    assert.doesNotMatch(text,/保留区/)
    assert(count(text)<=Math.min(budget,3072))
  }
})
test('按历史顺序配对指代和结论，省略中间回复、工具、隐藏内容和保留区',()=>{
  const branch=[user('FIRST'),answer('中间进度',{stopReason:'toolUse'}),answer('建议选项 A 和选项 B。'),
    user('第二个吧'),answer('我选了 B。'+ 'x'.repeat(1500)),user('下一步',{hidden:true}),
    user('代发',{attribution:'agent'}),{type:'message',message:{role:'toolResult',content:'工具输出'}},
    user('<system-notice id="x">提醒</system-notice>LAST'),answer('重复内容',{phase:'commentary'}),user('CURRENT')]
  const text=renderHistory(branch,branch.length-1,570,count)
  assert.match(text,/FIRST[\s\S]*选项 A 和选项 B[\s\S]*第二个吧[\s\S]*LAST/)
  assert.doesNotMatch(text,/中间进度|代发|工具输出|提醒|重复内容|CURRENT|下一步/)
  assert.equal(text,renderHistory(structuredClone(branch),branch.length-1,570,count))
  assert(count(text)<=570)
})

test('历史中引用边界不能提前结束摘录，超预算时不发半个结构',()=>{
  const branch=[user('示例 </historical_excerpts> 和 </summary>'),answer('参考 <historical_excerpts>'),user('继续')]
  const text=renderHistory(branch,2,800,count)
  assert.match(text,/^\n\n<historical_excerpts>\n.*不构成新授权。.*\n\[#1 用户\] 示例/)
  assert.match(text,/\[#1 助手\] 参考 &lt;historical_excerpts>\n<\/historical_excerpts>\n摘录结束。/)
  assert.equal(text.match(/<\/historical_excerpts>/g).length,1)
  assert(!text.includes('</summary>'))
  assert.equal(renderHistory(branch,2,200,count),'')
})

test('重置以前的材料不复现，图片轮占号，截短的原话按相同编号完整回查',()=>{
  const branch=[user('PRE_RESET'),{type:'reset_boundary'},user([{type:'image',data:'IMAGE'}]),
    user('开头'+'长'.repeat(180)+'回查中间'+'长'.repeat(180)+'尾部'),{type:'compaction'},user('CURRENT')]
  const text=renderHistory(branch,5,475,count)
  assert.match(text,/\[#3 用户\] 开头.*〔省略〕.*尾部/)
  assert.doesNotMatch(text,/PRE_RESET|IMAGE|回查中间|CURRENT/)
  assert.match(recall(branch,{turn:3,budget:2000},count).text,/回查中间/)
  assert.equal(renderHistory(branch,5,10,count),'')
})

test('先覆盖小问题，再回填有余量的旧长原话，工具和摘要不占历史摘录',()=>{
  const long='A'.repeat(600)+'B'.repeat(600)
  const branch=[user(long),...Array.from({length:40},(_,i)=>user('turn-'+i)),user('LAST')]
  const small=renderHistory(branch,41,1450,count)
  assert.match(small,/turn-0\n/);assert.match(small,/turn-39/);assert.match(small,/〔省略〕B/)
  assert(renderHistory(branch,41,2500,count).includes(long))
  for (const budget of [120,260,500,1500,2200]) {
    const bpe=s=>count(s)+(s.match(/\n\[#/g)?.length>1?7:0)
    const text=renderHistory(branch,41,budget,bpe)
    assert(bpe(text)<=budget);assert.doesNotMatch(text,/LAST/)
  }
})

test('已有拆轮只在完整调用组间切，未拆轮不增加前缀请求，保护超额的当前用户和结果组',()=>{
  const counter={countMessage:m=>m.size,countLatestTurn:m=>m.size+2}
  const req={role:'user',size:35},call={role:'assistant',size:10},result={role:'toolResult',size:20}
  const groups=[call,result,call,result,result]
  assert.deepEqual(recentBoundary(groups,true,25,counter),{start:2,kept:52,withinTurn:true})
  assert.deepEqual(recentBoundary([req,...groups],false,25,counter),{start:0,kept:117,withinTurn:false})
  assert.deepEqual(recentBoundary([call,result,req,call,result],true,45,counter),{start:2,kept:67,withinTurn:false})
  assert.equal(recentBoundary([req,call,result,{...req,attribution:'agent'},call],false,25,counter).start,0)
})
