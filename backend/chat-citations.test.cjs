'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const {collectCitations,describeCitations} = require('./chat-citations.ts')

const message = (role,fields) => ({type:'message',message:{role,...fields}})
const user = (content,fields) => message('user',{content,...fields})
const mention = (...files) => message('fileMention',{files})
const queued = (...files) => ({type:'custom_message',customType:'forge-file-mention',attribution:'user',display:true,details:{files}})
const note = {path:'C:\\私有目录\\笔记.txt',content:'第 1 行\n第 2 行\n',lineCount:2}
const image = {type:'image',mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAMAAAAFAAQAAAADCYE7GAAAAHElEQVR42u3BAQEAAACAkP6v7ggKAAAAAAAAABgfQAABJj3HiQAAAABJRU5ErkJggg=='}
const picture = {path:'/home/user/images/图.png',image,content:'尺寸说明'}

test('轮号与回查一致，图片独占一轮，重置前的号码不再可用',()=>{
  const branch = [user('旧问题'),mention(note),{type:'reset_boundary'},user([image]),
    {type:'compaction',summary:'压缩摘要'},user(' 新问题 '),message('assistant',{content:'回复'}),
    user('隐藏',{hidden:true}),user('代发',{attribution:'agent'}),user('<system-notice>内部通知</system-notice>')]
  assert.deepEqual(collectCitations(branch,[{turn:0},{turn:2,files:[1]}]),[
    {turn:3,text:'新问题'},{turn:2,files:[{name:'image-1.png',image}]}])
  assert.deepEqual(describeCitations(branch,0),{turn:3,files:[]})
  assert.throws(()=>collectCitations(branch,[{turn:2}]),/原话/)
  for (const turn of [1,4]) {
    assert.throws(()=>collectCitations(branch,[{turn}]),/用户消息/)
    assert.throws(()=>describeCitations(branch,turn),/用户消息/)
  }
  assert.throws(()=>collectCitations([...branch,{type:'reset_boundary'}],[{turn:0}]),/用户消息/)
})

test('按消息顺序列出内联、原生和排队附件，按请求顺序发送已存快照，清单无正文',()=>{
  const branch = [user([{type:'text',text:'看这些'}, {...image,url:'https://private.invalid/path',providerFile:{id:'secret'}}]),
    mention(note,picture),queued({path:'/project/a.txt',content:'追加文字'}),
    message('custom',{customType:'forge-file-mention',display:true,attribution:'user',details:{files:[{path:'b.txt',content:''}]}}),
    message('assistant',{content:'看到了'}),mention({path:'other.txt',content:'另一个文件'})]
  assert.deepEqual(describeCitations(branch,0),{turn:1,files:[
    {index:1,name:'image-1.png',kind:'image'},{index:2,name:'笔记.txt',kind:'text'},
    {index:3,name:'图.png',kind:'image'},{index:4,name:'a.txt',kind:'text'},{index:5,name:'b.txt',kind:'text'}]})
  const refs = collectCitations(branch,[{turn:1,quote:true,files:[4,2,1,3,5]}])
  assert.deepEqual(refs,[{turn:1,text:'看这些',files:[{name:'a.txt',content:'追加文字'},
    {name:'笔记.txt',content:note.content},{name:'image-1.png',image},{name:'图.png',image},{name:'b.txt',content:''}]}])
  assert.notEqual(refs[0].files[3].image,image)
  assert.throws(()=>collectCitations(branch,[{turn:1,files:[6]}]),/附件/)
})

test('私密、系统、代理及不可见来源不能借其他轮或附件传递',()=>{
  const flags = [{private:true},{isPrivate:true},{visibility:'private'},{attribution:'agent'},{attribution:'system'},
    {role:'system'},{role:'developer'},{role:'assistant'},
    {hidden:true},{redacted:true},{display:false},{synthetic:true},{excludeFromContext:true}]
  for (const flag of flags) {
    const branch = [user([{type:'text',text:'可见'}, {type:'text',text:'不可见',...flag},{...image,...flag}]),
      {...mention(note),...flag},message('fileMention',{files:[note],...flag}),
      queued({...note,...flag},{...picture,image:{...image,...flag}}),
      {...queued(note),details:{files:[note],...flag}},user('机密',flag),mention(note),{...user('机密'),...flag},queued(note)]
    assert.deepEqual(collectCitations(branch,[{turn:0}]),[{turn:1,text:'可见'}])
    assert.deepEqual(describeCitations(branch,1),{turn:1,files:[]})
    assert.throws(()=>collectCitations(branch,[{turn:2}]))
    assert.throws(()=>collectCitations(branch,[{turn:1,files:[1]}]))
  }
  const protectedRows = [message('system',{content:'内部'}),message('toolResult',{content:[image]}),
    {type:'custom_message',customType:'forge-contact',content:'来信'},user('来信',{customType:'forge-contact'})]
  for (const row of protectedRows) {
    assert.throws(()=>describeCitations([row,mention(note)],0))
    assert.throws(()=>collectCitations([user('前一轮'),row,mention(note)],[{turn:1,files:[1]}]))
  }
})

test('用户消息夹有系统标记时同时过滤标记内的文字和图片',()=>{
  const branch = [user([{type:'text',text:'甲<system-reminder id="1">私密'},image,
    {type:'text',text:'</system-reminder>乙<system>秘密</system>丙'},image,
    {type:'text',text:'<system-notice>运行中'},image])]
  assert.deepEqual(collectCitations(branch,[{turn:0,quote:true,files:[1]}]),
    [{turn:1,text:'甲\n乙丙',files:[{name:'image-1.png',image}]}])
  assert.throws(()=>collectCitations(branch,[{turn:1,files:[2]}]))
})

test('路径、缺失的 blob、音视频预览、跳过的文件和伪造的消息均不可用',()=>{
  const unresolved = {...image,data:'blob:sha256:'+'f'.repeat(64)}
  const branch = [user([{type:'text',text:`@"${__filename}"`},unresolved]),
    mention({path:__filename},{...picture,image:unresolved},{...picture,image:{...image,data:'file:///secret.png'}},
      {...note,skippedReason:'tooLarge'},{...picture,video:{preview:image}},{...note,audio:{data:'YQ=='}}),
    {...queued(note),customType:'other'},message('toolResult',{details:{files:[note]}})]
  assert.deepEqual(describeCitations(branch,0),{turn:1,files:[]})
  assert.throws(()=>collectCitations(branch,[{turn:0,files:[1]}]),/附件/)
})

test('无效编号、重复和没有选择内容的请求整批拒绝',()=>{
  const branch = [user('有效'),mention(note),user('第二轮'),queued(note)]
  for (const turn of [null,undefined,'1',-1,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1]) {
    assert.throws(()=>describeCitations(branch,turn))
    assert.throws(()=>collectCitations(branch,[{turn}]))
  }
  for (const index of [0,-1,1.2,'1',2,undefined,Infinity])
    assert.throws(()=>collectCitations(branch,[{turn:1},{turn:0,files:[index]}]),/附件/)
  for (const input of [null,{},[null],[{turn:1,quote:'yes'}],[{turn:1,quote:false}],[{turn:1,files:'1'}],
    [{turn:1,files:[1,1]}],[{turn:0},{turn:2}],Array(9).fill({turn:1}),[{turn:1,files:Array(9).fill(1)}]])
    assert.throws(()=>collectCitations(branch,input))
})

test('文本按 UTF-8 字节计，原话与附件跨轮合计，Base64 按字符计且不截断',()=>{
  const content = '字'.repeat(21845)
  const textBranch = [user('a'),user('b'),mention({path:'doc.txt',content})]
  assert.equal(collectCitations(textBranch,[{turn:1},{turn:2,files:[1]}])[1].files[0].content,content)
  assert.throws(()=>collectCitations(textBranch,[{turn:1},{turn:2,quote:true,files:[1]}]),/64 KiB/)
  const large = {...image,data:'A'.repeat(8 * 1024 * 1024)}
  const branch = [user([large]),user([large,image])]
  assert.equal(collectCitations(branch,[{turn:1,files:[1]},{turn:0,files:[1]}])[1].files[0].image.data,large.data)
  assert.throws(()=>collectCitations(branch,[{turn:1,files:[1]},{turn:0,files:[1,2]}]),/16 MiB/)
})
