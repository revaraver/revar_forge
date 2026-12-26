'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { generateKeyPairSync, sign } = require('node:crypto')
const { historyName, historyBytes, verifyHistory, updateNotes, manifestNotes } = require('./update-history.cjs')
const { nightlyBase } = require('./update-fetch.cjs')
const official = generateKeyPairSync('ed25519'), preview = generateKeyPairSync('ed25519')
const row = (version, body) => ({version, body})
const stable = [row('0.5.2','稳定性修复'), row('0.5.1','• 新增搜索。\n• 改进滚动')]
const night = [row('0.5.3-nightly.3','修复翻页'),row('0.5.3-nightly.2','改进窗口布局'),row('0.5.3-nightly.1','改进滚动')]
function fixture(current, groups, installed = []) {
  const requests = [], files = new Map()
  const manifests = groups.map(entries => {
    const {version,body} = entries[0]
    const isNight = nightlyBase(version)
    const sha256 = (isNight?'b':'a').repeat(64)
    const fields = {version,sha256,entries}
    const signature = sign(null, historyBytes(fields), (isNight?preview:official).privateKey).toString('base64')
    const url = `https://github.com/revaraver/revar_forge/releases/download/${isNight?'nightly':'v'+version}/${historyName(version)}`
    files.set(url,{...fields,signature})
    return {version,sha256,notes:body}
  })
  const target = manifests[0]
  const options = {current, target, installed, stable:manifests.find(m=>!nightlyBase(m.version)),catalog:stable,
    publicKey:official.publicKey,nightlyKey:preview.publicKey,signal:new AbortController().signal,
    fetch:async url=>{
      requests.push(url)
      return files.has(url)?Response.json(files.get(url)):new Response(null,{status:404})
    }}
  return {options, files, requests, run:()=>updateNotes(options)}
}

test('跨正式版与夜版基线时分别验签，去除已安装的内容及重复行',async()=>{
  const f=fixture('0.5.1-nightly.7',[night,stable],[row('0.5.1-nightly.7','feat(search): 新增搜索')])
  const result=await f.run()
  assert.deepEqual(result.entries,[...night,stable[0]])
  assert.equal(result.incomplete,undefined)
  assert.deepEqual(f.requests,[...f.files.keys()])
})

test('跨 Nightly 仅列其后发布的版本，紧邻、旧基线和降级均直接显示目标说明',async()=>{
  const f=fixture(night[2].version,[night])
  assert.deepEqual((await f.run()).entries,night.slice(0,2))
  for(const [current,group] of [[night[1].version,night],['0.5.0',[row('0.5.1-nightly.5','首版')]],['0.5.3',stable],['0.5.1',stable]]) {
    const g=fixture(current,[group])
    assert.deepEqual(await g.run(),{...group[0],signed:true})
    assert.deepEqual(g.requests,[])
  }
})

test('Nightly 切换正式版，已安装改动全部去重或部分保留',async()=>{
  const f=fixture('0.5.1-nightly.6',[stable.slice(1)],[row('0.5.1-nightly.6','- 新增搜索')])
  assert.deepEqual((await f.run()).entries,[row('0.5.1','• 改进滚动')])
  f.options.installed.push(row('0.5.1-nightly.5','改进滚动'))
  assert.deepEqual((await f.run()).entries,[])
  assert.deepEqual(f.requests,[])
})

test('历史丢失、篡改、绑定错误、超时均不遮蔽已验签的目标说明',async()=>{
  for(const fault of ['missing','tamper','hash','timeout','gap']) {
    const f=fixture('0.5.0',[fault==='gap'?stable.slice(0,1):stable])
    const [index]=f.files.values()
    if(fault==='missing')f.files.clear()
    if(fault==='tamper')index.entries=[stable[0],row('0.5.1','伪造正文')]
    if(fault==='hash')index.sha256='c'.repeat(64)
    if(fault==='timeout')f.options.signal=AbortSignal.abort(new DOMException('timeout','TimeoutError'))
    assert.deepEqual(await f.run(),{...stable[0],signed:true,incomplete:true},fault)
  }
})

test('跨通道或逆序伪造历史不予展示，长说明可从已签名的独立历史完整读取',async()=>{
  const f=fixture('0.5.2',[[row('0.5.3-nightly.1','完整说明'.repeat(4000))]])
  f.options.target.notes=manifestNotes(f.options.target.notes)
  assert.match(f.options.target.notes,/完整说明见累计更新/)
  const [index]=f.files.values()
  assert.equal((await f.run()).body,index.entries[0].body)
  for(const entries of [[...index.entries,stable[0]],[...index.entries,...index.entries],[...index.entries,night[0]]]){
    assert.throws(()=>verifyHistory({...index,entries},preview.publicKey,f.options.target),/目标版本/)
  }
})
