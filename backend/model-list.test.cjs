'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {combine,loadCatalog}=require('../src/modelCatalog.mjs')
const model={provider:'magpie',id:'devin/flash',name:'Flash',contextWindow:400000}

test('模型参数只取当前 OMP 目录，按完整路由应用最近使用和角色排序',()=>{
  const other={...model,provider:'other',contextWindow:32000}
  const rows=combine([model,other],{rows:[{...other,roles:[{role:'task'}]},
    {...model,contextWindow:256000},{...model,id:'removed'}],recent:1})
  assert.deepEqual(rows.map(r=>r.key),['other/devin/flash','magpie/devin/flash'])
  assert.equal(rows[0].recent,true);assert.match(rows[0].search,/task/)
  assert.equal(rows[1].contextWindow,400000)
})

test('打开时先显示 OMP 当前数据，后台检查后用同一进程的新结果替换',async()=>{
  const calls=[],values=[]
  const call=async(method,{id,action,cmd})=>{
    assert.equal(id,'session')
    calls.push([method,action||cmd.type])
    if(action==='snapshot')return {models:[model]}
    if(action==='open'){
      assert.deepEqual(values,[400000])
      return {models:[{...model,contextWindow:256000}]}
    }
    return {rows:[model],recent:1}
  }
  await loadCatalog(call,'session',{action:'open'},rows=>values.push(rows[0].contextWindow),()=>true)
  assert.deepEqual(calls,[['modelCatalog','snapshot'],['modelCatalog','open'],['rpc','get_model_picker']])
  assert.equal(values.at(-1),256000)
})

test('手动刷新指定提供商，旧后台只读 OMP RPC 并提示，不尝试改文件',async()=>{
  const request={action:'refresh',provider:'magpie'}
  const actions=[]
  const call=async(method,p)=>{
    actions.push(method==='rpc'?p.cmd.type:method)
    if(method==='modelCatalog'){
      assert.deepEqual(p,{id:'session',...request})
      throw Error('未知操作 modelCatalog')
    }
    return p.cmd.type==='get_available_models'?{models:[model]}:{rows:[model],recent:0}
  }
  let notice
  await loadCatalog(call,'session',request,(rows,text)=>{notice=text;assert.equal(rows[0].contextWindow,400000)},()=>true)
  assert.match(notice,/完整重启/)
  assert.deepEqual(actions,['modelCatalog','get_available_models','get_model_picker'])
})

test('关闭选择框或切换会话后，迟到的刷新结果不改变当前显示',async()=>{
  let active=true
  await loadCatalog(async()=>{active=false;return {models:[model]}},'id',{action:'refresh'},()=>assert.fail(),()=>active)
})
