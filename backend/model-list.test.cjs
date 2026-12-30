'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {applyCatalogRefresh,combine,getCachedCatalog,loadCatalog,subscribeCatalog,warmCatalog}=require('../src/modelCatalog.mjs')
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

test('跨窗口刷新后，旧快照、打开检查和离线预热均不能恢复已移除的模型',async()=>{
  const late=async method=>method==='restoreCatalog'?[model]:{models:[model]}
  const active=()=>true
  const shown=[]
  const show=rows=>shown.push(rows.map(m=>m.id))
  const pending=[
    loadCatalog(late,'live',{action:'open'},show,active),
    loadCatalog(late,'live',{action:'snapshot'},show,active),
    loadCatalog(late,null,{action:'snapshot',cwd:'project'},show,active),
    warmCatalog(late,null,'project',active),
  ]
  applyCatalogRefresh({models:[],failed:0})
  await Promise.all(pending)
  assert.deepEqual(shown,[])
  assert.deepEqual(getCachedCatalog(),[])

  const added={...model,id:'new'}
  await loadCatalog(async(method,{action})=>{
    if(action==='open')applyCatalogRefresh({models:[added],failed:0})
    return {models:[model]}
  },'live',{action:'open'},show,active)
  assert.deepEqual(shown,[[model.id]])
  assert.deepEqual(getCachedCatalog().map(m=>m.id),['new'])
})

test('旧后台回退请求迟到的错误不会遮住跨窗口刷新结果',async()=>{
  const added={...model,id:'added'}
  const call=async method=>{
    if(method==='modelCatalog')throw Error('未知操作 modelCatalog')
    applyCatalogRefresh({models:[added],failed:0})
    throw Error('旧会话已关闭')
  }
  await loadCatalog(call,'old',{action:'open'},()=>assert.fail(),()=>true)
  assert.deepEqual(getCachedCatalog(),combine([added]))
})
test('迟到的会话排序只作用于新目录，当前模型、最近使用和角色不进入共享缓存',async()=>{
  const updated={...model,contextWindow:256000},added={...model,id:'new'}
  const removed={...model,id:'removed'}
  const call=async method=>{
    if(method==='modelCatalog')return {models:[model,removed]}
    applyCatalogRefresh({models:[added,updated],failed:2})
    return {rows:[{...model,current:true,roles:[{role:'task'}]},removed],recent:1}
  }
  let visible,notice,route
  await loadCatalog(call,'live',{action:'provider',provider:'magpie'},(rows,text,current)=>{
    visible=rows;notice=text;route=current
  },()=>true)
  assert.deepEqual(visible.map(m=>m.id),[model.id,'new'])
  assert.equal(visible[0].contextWindow,256000)
  assert.equal(visible[0].recent,true)
  assert.equal(visible[0].roles,'task')
  assert.equal(route.id,model.id)
  assert.match(notice,/2 个会话进程未同步/)
  assert.deepEqual(getCachedCatalog(),combine([added,updated]))
})

test('离线全量刷新先收到部分同步广播，数组回执不覆盖失败提示和较新的目录',async t=>{
  const updates=[]
  t.after(subscribeCatalog(update=>updates.push(update)))
  const added={...model,id:'added'}
  const call=async(method,params)=>{
    assert.equal(method,'restoreCatalog')
    assert.deepEqual(params,{cwd:'project',refresh:true})
    applyCatalogRefresh({models:[added],failed:3})
    return [model]
  }
  await loadCatalog(call,null,{action:'refresh',cwd:'project',provider:'magpie'},()=>assert.fail(),()=>true)
  assert.equal(updates.length,1)
  assert.match(updates[0].notice,/3 个会话进程未同步/)
  assert.deepEqual(getCachedCatalog(),combine([added]))
})

test('没有广播的刷新回执也会更新其他选择器并提示未同步的进程数',async t=>{
  const updates=[]
  t.after(subscribeCatalog(update=>updates.push(update)))
  const call=async method=>method==='modelCatalog'?{models:[model],failed:1}:{rows:[]}
  let notice
  await loadCatalog(call,'live',{action:'refresh'},(_,text)=>{notice=text},()=>true)
  assert.match(notice,/1 个会话进程未同步/)
  assert.deepEqual(updates,[{rows:combine([model]),notice}])
})
