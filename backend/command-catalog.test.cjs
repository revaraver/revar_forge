'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { catalogFor, commandWait, invocation, parseCommand } = require('../src/commandCatalog.js')

const local = catalogFor(['model','effort','context'].map(name => ({name,source:'rpc'})))
const worker = catalogFor([
  {name:'compact',source:'builtin'},
  {name:'forge-p0',source:'extension',aliases:['p0']},
  {name:'share',source:'builtin'}
])

test('cold compact and live panels need a worker but can run before its catalog arrives', () => {
  for (const [text,action] of [
    ['/compact', {type:'compact',params:{}}],
    ['/tree', {tab:{kind:'tree',title:'会话树'}}],
    ['/context', {tab:{kind:'context',title:'上下文'}}]
  ]) {
    const call = parseCommand(text,local)
    assert.equal(commandWait(call,true,false),'worker')
    assert.equal(commandWait(call,false,false),null)
    assert.deepEqual(invocation(call,{}),action)
  }
  assert.throws(()=>invocation(parseCommand('/tree extra',local),{}),/不接受参数/)
  for (const text of ['/model','/effort','/settings-zh 关键词','/rewind','/tmp/file']) {
    assert.equal(commandWait(parseCommand(text,local),true,false),null)
  }
})

test('native compact strategies, extension aliases and arguments resolve against the live catalog', () => {
  for (const [text,message] of [
    ['/compact soft 保留  参数','/compact soft 保留  参数'],
    ['/compact:soft 保留参数','/compact soft 保留参数'],
    ['/forge-p0 冷档','/forge-p0 冷档'],
    ['/p0 原文 on','/forge-p0 原文 on'],
    ['/share','/share']
  ]) {
    for (const offline of [true,false]) assert.equal(commandWait(parseCommand(text,local),offline,false),'catalog')
    const call = parseCommand(text,worker)
    assert.equal(commandWait(call,false,true),null)
    const action = invocation(call,{})
    assert.equal(action.params.message,message)
    assert.equal(action.acceptsFiles,call.command.source==='extension')
  }
  assert.deepEqual(invocation(parseCommand('/compact 保留重点',local),{}),{type:'compact',params:{customInstructions:'保留重点'}})
})

test('unregistered commands never become prompts and live mode state determines toggles', () => {
  for (const value of ['/compac','/unknown 原文']) {
    assert.equal(commandWait(parseCommand(value,local),true,false),'catalog')
    assert.throws(()=>invocation(parseCommand(value,worker),{}),/原文未发送/)
  }
  assert.throws(()=>invocation(parseCommand('/quit',worker),{}),/交互终端/)
  assert.equal(commandWait(parseCommand('/fast',local),true,false),'catalog')
  assert.deepEqual(invocation(parseCommand('/fast',worker),{fastModeEnabled:true}),{type:'set_fast_mode',params:{enabled:false}})
})
