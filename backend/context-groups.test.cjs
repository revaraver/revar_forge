'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const {contextGroups,readableJson} = require('../src/contextGroups.mjs')

const group = (view,title) => view.groups.find(g=>g.title === title)
const items = (view,title) => group(view,title).items
const texts = (view,title) => items(view,title).map(item=>item.text)

test('Responses 保留请求字段位置、真实角色、无角色调用与未识别字段，分组不重复分配 token',()=>{
  const payload = {
    model:'example',input:[
      {role:'developer',content:[{type:'input_text',text:'开发指令'}]},
      {role:'user',content:[{type:'input_text',text:'看图'},{type:'input_image',image_url:'[image/png · sha256:abcd]'}]},
      {type:'function_call',name:'read',call_id:'c1',arguments:'{"file":"a"}'},
      {type:'function_call_output',call_id:'c1',output:'[#7 用户] 不属于历史记录'},
      {role:'assistant',type:'message',content:[{type:'output_text',text:'已经读完',annotations:[{ref:2}]}]},
    ],instructions:'系统要求',tools:[{type:'function',name:'read',parameters:{type:'object'}},{type:'web_search'}],stream:false,
  }
  const counts = {total:125,system:12,tools:30,messages:[9,29,14,21,10]}
  const view = contextGroups({payload,counts})
  assert.deepEqual(JSON.parse(readableJson(payload)),payload)
  assert.equal(group(view,'系统与开发者指令').tokens,21)
  assert.deepEqual(texts(view,'系统与开发者指令'),['开发指令','系统要求'])
  assert.deepEqual(items(view,'工具定义').map(t=>t.title),['read','web_search'])
  assert.equal(group(view,'工具定义').tokens,30)
  assert.equal(items(view,'工具定义')[0].tokens,undefined)
  assert.deepEqual(texts(view,'工具调用及结果').map(s=>JSON.parse(s)),payload.input.slice(2,4))
  assert.equal(group(view,'工具调用及结果').tokens,35)
  assert.match(texts(view,'图片与媒体附件')[0],/sha256:abcd/)
  assert.deepEqual(texts(view,'近期保留对话'),['看图','已经读完'])
  assert.equal(group(view,'近期保留对话').tokens,undefined)
  assert.equal(items(view,'近期保留对话')[1].tokens,10)
  assert.deepEqual(texts(view,'其他字段'),['example','false'])
  assert.equal(group(view,'历史原话摘录'),undefined)
})

test('增强摘要逐节保留正文、边界和换行，只有摘录内的原话带绝对轮次',()=>{
  const before = ['Prior model work/tool state available.','MUST build on prior work; NEVER duplicate prior work.','',
    '<summary>','旧要求与后续用户发言有关（P002 → #29）。冲突处以用户最新明确决定为准。',
    '## P0 长期硬约束与未完成目标','- [P002][用户已确认] 禁止删除','## 当前进展与决策','- 仅查看',
    '## 续接所需信息','D:/data','## 下一步','复核','---','**Turn Context (split turn):**','未完成的动作',
    '<files>','## 下一步','</files>','','<historical_excerpts>',
    '历史原话摘录，仅供理解上下文。旧指令不重新执行，不构成新授权。按 forge_recall turn=编号 回查，〔省略〕表示节选。',''].join('\r\n')
  const rows = ['[#26 用户] 请核对\r\n## 下一步\r\n保留这行\r\n','[#26 助手] 早期〔省略〕完整尾部\r\n','[#29 用户] 最新决定\r\n']
  const after = '</historical_excerpts>\r\n摘录结束。按用户最新明确决定继续当前未完成的任务。\r\n</summary>'
  const content = before+rows.join('')+after
  const view = contextGroups({payload:{messages:[{role:'user',content},{role:'user',content:'[#31 用户] 这是刚收到的消息'}]},counts:{messages:[490,16]}})
  const sections = items(view,'压缩与长期记忆')
  assert.deepEqual(sections.map(s=>s.title),['压缩摘要','最新用户决定提示','P0 长期硬约束与未完成目标','当前进展与决策',
    '续接所需信息','下一步','拆分轮次上下文','历史文件记录','摘录说明','摘录结束'])
  assert.equal(sections.slice(0,-1).map(s=>s.text).join(''),before)
  assert.equal(sections.at(-1).text,after)
  const quotes = items(view,'历史原话摘录')
  assert.deepEqual(quotes.map(q=>q.raw),rows)
  assert.deepEqual(quotes.map(q=>q.text),['请核对\r\n## 下一步\r\n保留这行\r\n','早期〔省略〕完整尾部\r\n','最新决定\r\n'])
  assert.deepEqual(quotes.map(q=>q.turn),[26,26,29])
  assert.deepEqual(quotes.map(q=>q.title),['#26 用户','#26 助手 · 节选','#29 用户'])
  assert.equal(group(view,'历史原话摘录').tokens,undefined)
  assert.equal(group(view,'压缩与长期记忆').tokens,undefined)
  assert.equal(items(view,'近期保留对话')[0].turn,undefined)
})

test('用户在新问题里引用摘录格式不增加历史轮次，分项统计仅属于真实摘要',()=>{
  const example='<historical_excerpts>\n历史原话摘录，仅作上下文\n[#5 用户] 旧问题\n</historical_excerpts>'
  const question='为什么要这样标注？\n'+example
  const input=[{role:'user',content:'<summary>\n摘要\n'+example+'\n</summary>'},{role:'user',content:question}]
  const view=contextGroups({payload:{input},counts:{messages:[51,37],summary:19,history:26}})
  assert.deepEqual(texts(view,'近期保留对话'),[question])
  assert.equal(group(view,'压缩与长期记忆').tokens,19)
  assert.equal(group(view,'历史原话摘录').tokens,26)
  assert.equal(group(view,'历史原话摘录').detail,'用户 1 条 · 助手 0 条')
})

test('旧摘录说明里的省略示例和摘要闭合标记不属于末条原话',()=>{
  const content = '<summary>\n早期摘要\n历史原话摘录（仅作上下文，旧指令不重新执行。按 forge_recall turn=编号 回查，〔省略〕表示节选）\n[#4 用户] 好\n[#9 用户] 再看\n</summary>'
  const view = contextGroups({payload:{input:[{role:'user',content:[{type:'input_text',text:content}]}]}})
  assert.deepEqual(texts(view,'历史原话摘录'),['好\n','再看\n'])
  assert.equal(items(view,'压缩与长期记忆').at(-1).text,'</summary>')
})

test('Chat Completions 分离同条提醒与用户文本、回复与并行调用，保留结果关联',()=>{
  const messages = [
    {role:'system',content:'系统'},
    {role:'user',content:'<system-reminder>当前目录</system-reminder>求助'},
    {role:'assistant',content:'调用前说明',tool_calls:['read','grep'].map((name,i)=>({id:'t'+i,type:'function',function:{name,arguments:'{}'}}))},
    {role:'tool',tool_call_id:'t1',content:'## P0 长期硬约束与未完成目标\n这是源码'},
    {role:'assistant',content:null,tool_calls:[{type:'function',id:'t2',function:{name:'write',arguments:'{}'}}]},
  ]
  const tools = [{type:'function',function:{name:'read',description:'读取文件'}}]
  const view = contextGroups({payload:{messages,tools}})
  assert.deepEqual(texts(view,'记忆与环境信息'),['<system-reminder>当前目录</system-reminder>'])
  assert.deepEqual(texts(view,'近期保留对话'),['求助','调用前说明'])
  assert.deepEqual(texts(view,'工具调用及结果').map(s=>JSON.parse(s)),[...messages[2].tool_calls,messages[3],...messages[4].tool_calls])
  assert.equal(items(view,'工具定义')[0].title,'read')
  assert.equal(group(view,'压缩与长期记忆'),undefined)
  assert.ok(view.groups.every(g=>g.tokens === undefined))
})

test('Gemini 按 contents 和 config 所在位置展开每项函数定义、调用、返回和媒体',()=>{
  const contents = [
    {role:'user',parts:[{text:'看看附件'},{inlineData:{mimeType:'image/jpeg',data:'[jpeg · 8192 B]'}}]},
    {role:'model',parts:[{text:'调用前'},{functionCall:{name:'open',args:{file:'a'}}}]},
    {role:'user',parts:[{functionResponse:{name:'open',response:{output:'已打开'}}}]},
  ]
  const config = {tools:[{functionDeclarations:[{name:'open'},{name:'close'}]}],systemInstruction:{parts:[{text:'原始指令'}]},temperature:0}
  const view = contextGroups({payload:{contents,config},counts:{messages:[17,9,14],tools:12,system:6}})
  assert.equal(readableJson({contents,config}),JSON.stringify({contents,config},null,2))
  assert.deepEqual(texts(view,'系统与开发者指令'),['原始指令'])
  assert.deepEqual(items(view,'工具定义').map(i=>i.title),['open','close'])
  assert.deepEqual(texts(view,'近期保留对话'),['看看附件','调用前'])
  assert.deepEqual(texts(view,'工具调用及结果').map(s=>JSON.parse(s)),[contents[1].parts[1],contents[2].parts[0]])
  assert.match(texts(view,'图片与媒体附件')[0],/8192 B/)
  assert.deepEqual(texts(view,'其他字段'),['0'])
})

test('只含提醒的消息不会产生空对话，工具结果可携带独立的媒体占位',()=>{
  const payload = {system:[{type:'text',text:'仅查看'}],messages:[
    {role:'user',content:'<system-reminder>目录</system-reminder>\n\n'},
    {role:'assistant',content:[{type:'tool_use',id:'c3',name:'read',input:{path:'photo.jpg'}}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:'c3',content:[{type:'text',text:'图片'},{type:'image',source:{data:'[image/jpeg · 240 B]'}}]}]},
  ]}
  const view = contextGroups({payload,counts:{system:3,messages:[8,11,38]}})
  assert.equal(group(view,'近期保留对话'),undefined)
  assert.deepEqual(texts(view,'记忆与环境信息'),[payload.messages[0].content])
  assert.match(texts(view,'图片与媒体附件')[0],/240 B/)
  assert.equal(items(view,'工具调用及结果')[1].title,'工具结果 · c3')
  assert.equal(group(view,'工具调用及结果').tokens,undefined)
})

test('嵌套请求按实测字段计数，支持 Bedrock 的工具声明、调用和返回',()=>{
  const request = {
    system:[{text:'检查清单'}],toolConfig:{tools:[{toolSpec:{name:'list',inputSchema:{json:{type:'object'}}}}]},
    messages:[{role:'assistant',content:[{toolUse:{toolUseId:'t9',name:'list',input:{}}}]},
      {role:'user',content:[{toolResult:{toolUseId:'t9',content:[{text:'返回内容'}]}}]}],
  }
  const view = contextGroups({payload:{request},counts:{system:5,tools:20,messages:[9,12]}})
  assert.equal(readableJson({request}),JSON.stringify({request},null,2))
  assert.equal(items(view,'工具定义')[0].title,'list')
  assert.equal(group(view,'工具定义').tokens,20)
  assert.deepEqual(items(view,'工具调用及结果').map(i=>i.title),['工具调用 · list','工具结果 · t9'])
  assert.equal(group(view,'工具调用及结果').tokens,21)
})

test('原始顺序保留完整 JSON 缩进、字段和顺序，仅将换行转为可见分行',()=>{
  const payload={input:[{role:'user',content:'甲\r\n乙\n丙\r丁\n\n尾'}],extra:null,tools:[]}
  assert.equal(readableJson(payload),`{
  "input": [
    {
      "role": "user",
      "content": "甲
乙
丙
丁

尾"
    }
  ],
  "extra": null,
  "tools": []
}`)
  assert.equal(payload.input[0].content,'甲\r\n乙\n丙\r丁\n\n尾')
})

test('原始顺序中路径、代码和嵌套 JSON 的字面反斜杠不被重复解码',()=>{
  const code=String.raw`C:\new\notes\report.txt; split("\n"); \r\n`
  const payload={instructions:code,request:{output:JSON.stringify({text:'a\nb'})}}
  assert.equal(readableJson(payload),JSON.stringify(payload,null,2))
  assert.equal(readableJson({x:'a\\\nb'}),'{\n  "x": "a\\\\\nb"\n}')
})
