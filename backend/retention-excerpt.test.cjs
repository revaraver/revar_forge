'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const {excerpt}=require('./retention-excerpt.ts')
const length=text=>text.length

test('预算恰好够时保留空白、换行和整段粘贴的原文',()=>{
  const text='  原样保留\r\n```txt\r\n'+'x'.repeat(300)+'\r\n```\r\n  '
  assert.equal(excerpt(text,text.length,length),text)
})

test('先折叠长代码、连续引用和时间戳日志，保留夹在中间的要求及末尾提问',()=>{
  const blocks=[
    ['  ````md','```js','x'.repeat(100),'```','仍在示例内','  `````'],
    ['~~~sh','y'.repeat(100),'~~~'],
    ['> '+'引用'.repeat(50),'>> 引用结尾'],
    ['2026-12-22T13:03:14.100Z INFO start','[13:03:15] WARN '+'z'.repeat(80),'[2026-12-22 13:03:16,000] ERROR end'],
  ]
  const message=parts=>['  不要重启',parts[0],'仅查看',parts[1],'先说明原因',parts[2],'只改源码',parts[3],'怎么修？  '].join('\r\n')
  const text=message(blocks.map(lines=>lines.join('\r\n')))
  const expected=message(blocks.map(()=>'〔省略〕'))
  assert.equal(excerpt(text,expected.length,length),expected)
})

test('短示例、孤立引用和时间点不随长代码折叠',()=>{
  const context=['```ts','let x = 1','```','```inline```','> '+'单独一句'.repeat(25),'12:00:00 '+'执行'.repeat(50),'13:00:00 结束'].join('\n')
  const text=context+'\n```js\n'+'a'.repeat(500)+'\n```\n请检查'
  assert.equal(excerpt(text,context.length+20,length),context+'\n〔省略〕\n请检查')
})

test('纯文按传入计数器限制总量，保留开头和较长的结尾，不截断代理对',()=>{
  const text='开头'+'𠮷'.repeat(300)+'怎么修复？'
  const result=excerpt(text,115,Buffer.byteLength)
  const [head,tail]=result.split('〔省略〕')
  assert(head.startsWith('开头') && text.startsWith(head))
  assert(tail.endsWith('怎么修复？') && text.endsWith(tail))
  assert(tail.length>head.length)
  assert(Buffer.byteLength(result)<=115)
  assert.equal(Buffer.from(result).toString(),result)
})

test('未闭合的围栏不吞掉问题，仅有粘贴内容也会留下原话',()=>{
  const paste='```js\n'+'source'.repeat(100)
  assert(excerpt(paste+'\n怎么修？',32,length).endsWith('怎么修？'))
  assert.match(excerpt(paste+'\n```',45,length),/source.*省略.*source/)
})

test('预算放不下标记和原文时不输出残缺字符或单独标记',()=>{
  const text='𠮷'.repeat(20)
  for(let budget=0;budget<'〔省略〕𠮷'.length;budget++)assert.equal(excerpt(text,budget,length),'')
  assert.equal(excerpt(text,'〔省略〕𠮷'.length,length),'〔省略〕𠮷')
})

test('折叠后仍超限时只留下完整的省略标记',()=>{
  const text='先看\n```js\n'+'a'.repeat(300)+'\n```\n'+'背景'.repeat(50)+'如何处理？'
  for(let budget=16;budget<=36;budget++){
    const result=excerpt(text,budget,length)
    assert(result.startsWith('先看') && result.endsWith('如何处理？'))
    assert(result.length<=budget)
    assert(!result.includes('〔省略〕〔省略〕'))
    assert.doesNotMatch(result.replaceAll('〔省略〕',''),/[〔省略〕]/)
  }
})
