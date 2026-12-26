const test = require('node:test')
const assert = require('node:assert/strict')
const {fitHandoff,fitForModel} = require('./handoff-budget.ts')
const count = text=>Buffer.byteLength(text,'utf8')
const headings = ['## P0 长期硬约束与未完成目标','## 当前进展与决策','## 续接所需信息','## 下一步']
const split = '---\n**Turn Context (split turn):**\n拆轮上下文'
const summary = (rules,status,appendix='')=>[headings[0],rules,'',headings[1],status,'最新进展',headings[2],'工作路径',headings[3],'继续核对',split,appendix].join('\n')

test('短交接原样保留换行、附录和拆轮',()=>{
  const text=summary('- [P001][用户已确认] 仅限只读','无','<files>\na.ts\n</files>').replaceAll('\n','\r\n')
  assert.equal(fitHandoff(text,count),text)
})

test('新编号在顶部或底部时都保留近期要求和执行依据，正文和拆轮优先于长清单',()=>{
  const ids=Array.from({length:150},(_,i)=>`P${String(i+1).padStart(3,'0')}`)
  for (const order of [ids,[...ids].reverse()]) {
    const rules=order.map(id=>`- [${id}][用户已确认] 仅限隔离目录，不得动正式数据`).join('\n')
    const status=order.map(id=>`- ${id} [单次已验证] 隔离测试通过`).join('\n')
    const text=summary(rules,status,'<files>\n'+headings[0]+'\n'+'旧路径\n'.repeat(500)+'latest.ts\n</files>')
    const result=fitHandoff(text,count)
    assert(count(result)<=6144)
    assert.deepEqual(result.match(/^## .*$/gm),headings)
    assert.match(result,/\[P150\]\[用户已确认\] 仅限隔离目录，不得动正式数据/)
    assert.match(result,/P150 \[单次已验证\] 隔离测试通过/)
    assert.doesNotMatch(result,/P001/)
    assert.match(result,/latest\.ts\n<\/files>$/)
    assert.match(result,/最新进展[\s\S]*工作路径[\s\S]*继续核对/)
    assert(result.includes(split))
    assert.match(result,/forge_recall.*回查/)
  }
})

test('旧版粗体执行记录不挤掉正文，超长授权整条省略，模型分词缺席时用 UTF8 上限',async()=>{
  const status=Array.from({length:150},(_,i)=>`- **P${800-i} 已执行，待确认** 旧版结果`).join('\n')
  const text=summary('- [P802][用户已确认] 可以改动'+'甲'.repeat(2400)+'，仅限沙箱。\n- [P801][用户已确认] 先核对',status)
  const result=await fitForModel(text,{})
  assert(count(result)<=6144)
  assert.match(result,/P801[\s\S]*P800 已执行[\s\S]*最新进展/)
  assert.doesNotMatch(result,/可以改动|甲|P802|P651/)
})

test('关联提示和文件各自受限，即使全文不超总量也不能截断索引中的权限说明',()=>{
  const text='旧要求与后续用户发言有关（'+'P001 → #2；'.repeat(60)+'）。本索引不代表授权。\n'+summary('无','无','<files>\n'+'path\n'.repeat(130)+'</files>')
  assert(count(text)<6144)
  const result=fitHandoff(text,count)
  assert.doesNotMatch(result,/旧要求|P001/)
  assert(count(result.slice(result.indexOf('<files>')))<=512)
  assert.match(result,/回查/)
  assert(result.includes(split))
})

test('仅文件超长时短正文逐字不变，保留最近完整路径并闭合附录',()=>{
  const main=summary('无','无').replaceAll('\n','\r\n')
  const result=fitHandoff(main+'<files>\nearly.ts\n'+'old.ts\n'.repeat(2000)+'new.ts\nlast.ts\n</files>',count)
  assert(result.startsWith(main))
  assert.match(result,/new\.ts\nlast\.ts\n<\/files>$/)
  assert.doesNotMatch(result,/early\.ts/)
  assert(count(result.slice(result.indexOf('<files>')))<=512)
})
test('拼接后额外分词也计入预算，完整保留四节',()=>{
  const bpe=text=>count(text)+(text.includes('最新进展') && text.includes('工作路径') ? 80 : 0)
  const result=fitHandoff(summary('无','多条记录\n'.repeat(800)),bpe)
  assert(bpe(result)<=6144)
  assert.match(result,/最新进展/)
  assert.deepEqual(result.match(/^## .*$/gm),headings)
  assert(result.includes(split))
})
