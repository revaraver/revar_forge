'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { randomUUID } = require('node:crypto')
const { createHistoryPages } = require('./history-pages.cjs')
const { topicEvidence } = require('./topic-evidence.cjs')

const timestamp = Date.UTC(2026,4,1)
const call = (name,id,args) => ({type:'toolCall',name,id,arguments:args})
const assistant = (...content) => ({role:'assistant',timestamp,content})
const result = (toolName,toolCallId,extra) => ({role:'toolResult',toolName,toolCallId,timestamp,...extra})
const contact = content => ({type:'custom_message',customType:'forge-contact',attribution:'agent',display:true,content})
const text = page => page.messages.map(m=>m.text).join('\n')

// Exercise the actual journal projection, including custom_message visibility,
// branch selection and lazy pages, without connecting a conversation worker.
async function journal(t, rows) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'forge-topic-evidence-'))
  t.after(()=>fs.rm(root,{recursive:true,force:true}))
  const file = path.join(root,'project','session.jsonl')
  await fs.mkdir(path.dirname(file))
  const sessionId = randomUUID(), owner = randomUUID()
  const pages = createHistoryPages(root)
  let count = 0
  async function append(rows) {
    const entries = rows.map(row=>({id:`e${count++}`,timestamp:new Date(timestamp).toISOString(),
      ...(row.role ? {type:'message',message:row} : row)}))
    await fs.appendFile(file,entries.map(entry=>'\n'+JSON.stringify(entry)).join(''))
  }
  await fs.writeFile(file,JSON.stringify({type:'session',version:3,id:sessionId,cwd:root}))
  await append(rows)
  const read = cursor=>topicEvidence(pages,{file,sessionId,cursor,owner})
  return {read,pages,append,file,sessionId,owner}
}

test('仅显示公开工具摘要、状态和交付路径，正文、补丁、命令、引用件及原始结果均不回放',async t=>{
  const {read,sessionId} = await journal(t,[
    {role:'user',content:'不公开用户问题'},
    assistant({type:'thinking',thinking:'不公开思考'}, {type:'text',text:'不公开过程 C:/不公开.txt'},
      call('bash','a',{i:'运行编译检查',command:'echo 不公开命令'}),
      call('write','b',{path:'out/交付.zip',content:'不公开文件'}),
      call('edit','c',{input:'@@:open src/app.js\n@@:find\n不公开补丁\n@@:rep\nnew'})),
    result('write','b',{content:[{type:'image',data:'不公开图片'}]}),
    result('bash','a',{isError:true,content:'不公开日志 D:/不公开.txt',details:{status:'不公开状态',error:'不公开错误'}}),
    result('edit','c',{details:{diff:'不公开差异'}}),
    assistant({type:'text',text:'不公开答复正文 [成品](D:/作品/完成 版.mp4) 另有 /tmp/report.pdf'},
      {type:'text',hidden:true,text:'D:/不公开.doc'}, {type:'thinking',thinking:'C:/不公开.txt'}),
    assistant(call('read','d',{path:'D:/不公开凭证.txt'})),
  ])
  const page = await read()
  assert.equal(page.sessionId,sessionId)
  assert.equal(page.link,`session://${sessionId}`)
  assert.equal(page.cursor,null)
  assert.equal(page.hasMore,false)
  assert.deepEqual(page.messages.map(m=>m.role),['tool','tool','tool','assistant','tool'])
  const evidence = text(page)
  assert.match(evidence,/2026-05-01T00:00:00.000Z bash 失败.*运行编译检查/)
  assert.match(evidence,/write 完成.*out\/交付.zip/)
  assert.match(evidence,/edit 完成.*src\/app.js/)
  assert.match(evidence,/D:\/作品\/完成 版.mp4.*\/tmp\/report.pdf/)
  assert.match(evidence,/read 未确认结果/)
  assert.doesNotMatch(JSON.stringify(page),/不公开|toolCall|echo/)
})

test('收发工单保留原文和来源，屏蔽预读草案、转发引用、附件、回送和非派发工具参数',async t=>{
  const sid = randomUUID(), ticket = randomUUID()
  const args = {action:'dispatch',message:'请核实甲\n再交付乙。',sessionId:sid,citations:[{text:'不公开引文'}]}
  const incoming = `来自普通对话 session://${sid} 的引导（由模型发出，禁止转派给其他普通对话。）\n收到原文\n第二行。`
  const {read,pages,file,sessionId,owner} = await journal(t,[
    assistant(call('forge_chat','send',args)),
    result('forge_chat','send',{details:{sessionId:sid,ticket,status:'running'},content:'不公开票据'}),
    {...contact([{type:'text',text:incoming},{type:'text',text:'不公开附件字节'}, {type:'image',data:'不公开图片'}]),details:{sourceId:sid,ticket}},
    {...contact('不公开回送'),customType:'forge-contact-reply'},
    assistant(call('forge_chat','pre',{...args,message:'不公开草案'})),
    result('forge_chat','pre',{details:{status:'review_required'},content:'不公开历史'}),
    assistant(call('functions.orbit_chat','new',{action:'create',message:'新建任务'})),
    result('functions.orbit_chat','new',{details:{sessionId:sid,status:'queued'}}),
    assistant(call('forge_chat','history',{action:'history',message:'不公开参数'}),call('other','x',args)),
    contact([{type:'text',hidden:true,text:'不公开隐藏块'},{type:'text',text:'不公开引用'}]),
  ])
  const evidence = text(await read())
  assert.match(evidence,new RegExp(`forge_chat running.*dispatch session://${sid}.*\n请核实甲\n再交付乙。`))
  assert.match(evidence,new RegExp(`收到工单 session://${sid}\n收到原文\n第二行。`))
  assert.match(evidence,new RegExp(`create session://${sid}.*\n新建任务`))
  assert.match(evidence,/review_required/)
  assert.equal(evidence.split('请核实甲').length,2)
  assert.ok(!evidence.includes(ticket))
  assert.doesNotMatch(evidence,/不公开|禁止转派/)
  const regular = await pages.offline(owner,{file,sid:sessionId},true)
  assert.equal(regular.messages.find(m=>m.customType==='forge-contact').hidden,true)
})

test('信封、消息、块、旧分支和私有工具标题均不越界，敏感信息在切页前过滤',async t=>{
  const flags = [{hidden:true},{display:false},{synthetic:true},{private:true},{redacted:true},{isPrivate:true},{visibility:'private'},{excludeFromContext:true},{phase:'analysis'}]
  const op = call('forge_chat','bad',{action:'send',message:'不公开'})
  const {read} = await journal(t,[
    {type:'custom',customType:'tool_execution_start',hidden:true,data:{toolCallId:'a',intent:'不公开标题'}},
    assistant(call('bash','a',{command:'不公开'})),
    {...contact('不公开旧分支'),id:'discard'},
    {...contact('确认编译\nAPI_KEY="不公开密钥"\nAuthorization: Bearer 不公开\nCookie: 不公开\n密码为不公开\nhttps://user:pass@example.org\nsk-abcd1234\n结束'),parentId:'e1'},
    ...flags.flatMap(flag=>[
      {...contact('不公开来信'),...flag}, {type:'message',message:assistant(op),...flag},
      {...assistant(op),...flag}, assistant({...op,...flag}),
    ]),
    assistant(call('forge_chat','order',{action:'send',message:'复查结果\n-----BEGIN PRIVATE KEY-----\n不公开\n-----END PRIVATE KEY-----'})),
    result('forge_chat','order',{details:{status:'sent'}}),
    contact('已完成\n<system-reminder>不公开</system-reminder>'),
    contact('请核实\npassword: |\n  不公开凭据'),
    contact('发出报告\n<ATT id="1">\n不公开附件\n</ATT>'),
    assistant(call('write','w',{}),call('bash','j',{})),
    result('write','w',{details:{path:'build/result.txt'}}),
    result('bash','j',{details:{async:{jobId:'不公开任务编号'}}}),
  ])
  const evidence = text(await read())
  assert.match(evidence,/确认编译[\s\S]*结束[\s\S]*复查结果[\s\S]*已完成/)
  assert.match(evidence,/build\/result.txt[\s\S]*已启动后台任务/)
  assert.doesNotMatch(evidence,/不公开|user:pass|sk-abcd|PRIVATE KEY/)
})

test('跨离线页配对并释放索引，重复调用按位置向前翻页，追加新记录不漂移',async t=>{
  const rows = [contact('最早的工单'), assistant(call('bash','a',{i:'执行检查'})), result('bash','a',{isError:true})]
  for (let i=0;i<191;i++) rows.push(assistant(call('read',`r${i}`,{i:`文件${i}`})))
  const {read,append,pages,owner} = await journal(t,rows)
  const release = pages.release, page = pages.page, tokens = []
  pages.release = (who,token)=>{ tokens.push(token); release(who,token) }
  const first = await read()
  assert.equal(first.hasMore,true)
  await append([contact('新追加工单')])
  let cursor = first.cursor, reads = 1
  const all = [...first.messages]
  while (cursor) {
    const older = await read(cursor)
    reads++
    assert.ok(older.messages.length && older.messages.length<=48)
    assert.equal(older.hasMore,!!older.cursor)
    assert.notEqual(cursor,older.cursor)
    all.unshift(...older.messages)
    cursor = older.cursor
  }
  assert.match(all[0].text,/最早的工单/)
  assert.match(all[1].text,/bash 失败.*执行检查/)
  assert.deepEqual(all.slice(2).map(m=>m.text.match(/文件\d+/)?.[0]),Array.from({length:191},(_,i)=>`文件${i}`))
  assert.equal(tokens.length,reads)
  for (const token of tokens) await assert.rejects(page(owner,{token,before:1}),/失效/)
})

test('超长工单不拆代理对、不丢正文，游标绑定会话、块与内容',async t=>{
  const body = '起始𠮷'+'文'.repeat(5999)+'\n'+'尾'.repeat(6000)
  const order = id=>call('forge_chat',id,{action:'steer',message:body})
  const rows = [assistant(order('a'),order('b'))]
  const {read,append} = await journal(t,rows)
  const first = await read()
  assert.equal(first.hasMore,true)
  const other = await journal(t,rows)
  await assert.rejects(other.read(first.cursor),/游标/)
  await assert.rejects(read('invalid'),/游标/)
  let current = first, restored = ''
  for (let n=0;n<8;n++) {
    assert.ok(current.messages.reduce((sum,m)=>sum+m.text.length,0)<=6000)
    assert.ok(current.messages.every(m=>m.text.isWellFormed()))
    restored = current.messages.map(m=>m.text).join('')+restored
    if (!current.hasMore) break
    current = await read(current.cursor)
  }
  assert.equal(current.cursor,null)
  assert.equal(restored.split(body).length,3)
  await append([{...contact('已切换分支'),parentId:null}])
  await assert.rejects(read(first.cursor),/游标/)
})
