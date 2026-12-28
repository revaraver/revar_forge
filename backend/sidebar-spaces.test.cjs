'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { makeSpace, includesItem, setMember, spaceLayout, writeSpaceLayout, remapSpaces,
  normalizePins, pinScopeFor, setPinScope, copySpacePins, removeSpacePins } = require('../src/sidebarSpaces.mjs')
const { bindProjectKeys, projectKey } = require('../src/projectCatalog.mjs')
const { defaultFilters, moveWithinGroup, sidebarCompare } = require('../src/sidebarSort.mjs')

const cwd = 'D:/work', dir = projectKey(cwd), root = 'project:root', project = 'project:app'
const chat = 'session:chat', other = 'session:other'
function legacyFixture() {
  return {
    source:'omp', spaceId:'dev', projects:[{cwd}], hiddenProjects:{[dir]:true},
    spaces:[{id:'dev', members:{[dir]:true, [chat]:false}}],
    groupBy:'project', sortBy:'custom', pinSortBy:'custom', manualSources:['omp'],
    filters:{...defaultFilters, days:7}, closed:{[dir]:true}, expanded:{[dir]:true},
    projectPins:{omp:[root,dir], agy:[dir]}, projectOrder:{omp:[dir,root], agy:[dir]},
    meta:{[chat]:{cwd, pinned:true, pinOrder:0, order:1}, [other]:{pinned:true, order:0}},
    spaceViews:{dev:{closed:{[dir]:false}, projectOrder:{omp:[root,dir]}, projectPins:{omp:[dir]},
      meta:{[chat]:{pinned:true, pinOrder:1, order:0}}}, loose:{meta:{[chat]:{pinned:true, pinOrder:0}}}},
  }
}

const fixture = () => normalizePins(legacyFixture())
const unpinned = {global:false, ids:[]}
const everywhere = {global:true, ids:[]}

test('目录成员继承至新对话，最近的排除和重新加入规则优先，切换目录清除已知后代例外', () => {
  const folder = {key:root, kind:'project', chain:[root]}
  const sub = {key:project, kind:'project', chain:[project,root]}
  const row = {key:chat, kind:'session', chain:[chat,project,root]}
  const future = {key:'session:new', kind:'session', chain:['session:new',project,root]}
  const items = [folder,sub,row]
  const space = makeSpace({name:' 开发 ', color:'#123abc', icon:'code'})
  assert.match(space.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.deepEqual(space, {id:space.id, name:'开发', color:'#123abc', icon:'code', members:{}})
  const joined = setMember(space, folder, true, items)
  assert.equal(includesItem(joined, future), true)
  const excluded = setMember(joined, sub, false, items)
  const exception = setMember(excluded, row, true, items)
  assert.equal(includesItem(exception, row), true)
  assert.equal(includesItem(exception, future), false)
  const removed = setMember(exception, folder, false, items)
  assert.equal(includesItem(removed, row), false)
  assert.deepEqual(setMember(exception, folder, true, items).members, {[root]:true})
  assert.equal(includesItem(excluded, row), false)
  assert.deepEqual(space.members, {})
})

test('旧布局未指定工作区时保持原有排序，首次展开未分类目录只写入该区', () => {
  const old = {meta:{[chat]:{order:0}}, projectOrder:{omp:[root,dir]}, closed:{[root]:true}}
  assert.equal(spaceLayout(old, old.spaceId), old)
  const changed = writeSpaceLayout(old, old.spaceId, {sortBy:'created'})
  assert.equal(changed.sortBy, 'created')
  const loose = spaceLayout(changed,'loose')
  const next = writeSpaceLayout(changed,'loose', {...loose, expanded:{[dir]:true}})
  assert.equal(spaceLayout(next,'loose').expanded[dir], true)
  assert.equal(next.projectOrder, old.projectOrder)
  assert.equal(next.meta, old.meta)
  assert.equal(next.expanded, undefined)
  assert.equal(next.spaceMemory, undefined)
  assert.equal(next.spaceLinks, undefined)
})

test('新工作区继承全部区的置顶和顺序，普通排序、项目和筛选仍独立', () => {
  const saved = fixture(), initial = structuredClone(saved)
  assert.equal(spaceLayout(saved,'all'), saved)
  const layout = spaceLayout(saved,'new')
  assert.deepEqual(layout.meta, {[chat]:{cwd, pinned:true, pinOrder:0}, [other]:{pinned:true}})
  assert.deepEqual(layout.projectOrder, {omp:[]})
  assert.deepEqual(layout.projectPins, {omp:[]})
  assert.deepEqual(layout.closed, {})
  assert.deepEqual(layout.expanded, {})
  assert.deepEqual(layout.manualSources, [])
  assert.deepEqual(layout.filters, defaultFilters)
  assert.deepEqual([layout.groupBy, layout.sortBy, layout.pinSortBy], ['default','default','custom'])
  const changed = writeSpaceLayout(saved,'new', {...layout, sortBy:'custom', meta:{
    ...layout.meta, [chat]:{...layout.meta[chat], order:0},
  }})
  assert.equal(changed.meta, saved.meta)
  assert.equal(changed.spaceViews.dev, saved.spaceViews.dev)
  assert.deepEqual(changed.spaceViews.new.meta, {[chat]:{order:0}})
  assert.deepEqual(spaceLayout(changed,'new').meta[chat], {cwd, order:0, pinned:true, pinOrder:0})
  const resorted = writeSpaceLayout(changed,'all', {pinSortBy:'created'})
  assert.equal(spaceLayout(resorted,'new').pinSortBy, 'created')
  assert.deepEqual(spaceLayout(changed,'loose').meta[chat], {cwd, pinned:true, pinOrder:0})
  assert.deepEqual(saved, initial)
})

test('局部写回透传全局字段和其他区，重复写入不触发布局更新', () => {
  const saved = fixture(), layout = spaceLayout(saved,'dev')
  const spaces = [...saved.spaces, makeSpace({name:'研究'})]
  const spaceViews = {...saved.spaceViews, dev:{...saved.spaceViews.dev, sortBy:'created'}, research:{groupBy:'none'}}
  const changes = {source:'agy', hiddenProjects:{}, projects:[], spaces, spaceViews,
    spaceMemory:{dev:{lastKey:chat}}, spaceLinks:{dev:{[chat]:[root]}}}
  const changed = writeSpaceLayout(saved,'dev', {...layout, ...changes})
  for (const [field, value] of Object.entries(changes)) assert.equal(changed[field], value)
  assert.equal(spaceLayout(changed,'dev').meta, layout.meta)
  assert.equal(writeSpaceLayout(saved,'dev', layout), saved)
  assert.equal(spaceLayout(saved,'dev'), layout)
  assert.equal(writeSpaceLayout(saved,'dev', {...layout, projectOrder:{omp:[root,dir]}}), saved)
  assert.equal(writeSpaceLayout(saved,'dev', {closed:{...layout.closed}}), saved)
  const folded = writeSpaceLayout(saved,'dev', {closed:{[root]:true}})
  assert.deepEqual(folded.spaceViews.dev.closed, {[root]:true})
  assert.equal(folded.spaceViews.dev.meta, saved.spaceViews.dev.meta)
  assert.equal(folded.projectOrder, saved.projectOrder)
  assert.equal(spaceLayout(folded,'dev').meta, layout.meta)
  assert.equal(writeSpaceLayout(folded,'all', {source:'agy'}).spaceViews, folded.spaceViews)
})

test('修改目录和清空本区序号保留全部区的手动序，归档从任一区取消所有置顶', () => {
  for (const id of ['dev','loose','all']) {
    const saved = fixture(), layout = spaceLayout(saved,id)
    const changed = writeSpaceLayout(saved,id, {...layout, meta:{...layout.meta,
      [chat]:{...layout.meta[chat], cwd:'D:/new', order:undefined, archived:true, pinned:false}}})
    for (const target of ['all','dev','loose']) {
      const data = spaceLayout(changed,target).meta[chat]
      assert.equal(data.cwd, 'D:/new')
      assert.equal(data.archived, true)
      assert.equal(data.pinned, false)
      assert.equal(data.pinOrder, undefined)
      assert.equal(data.order, target === id || target === 'loose' ? undefined : target === 'all' ? 1 : 0)
    }
    assert.equal(changed.meta[other], saved.meta[other])
    assert.equal(saved.meta[chat].pinned, true)
    assert.equal(saved.spaceViews.dev.meta[chat].pinOrder, 1)
    const restored = writeSpaceLayout(changed,'all', {meta:{...changed.meta, [chat]:{...changed.meta[chat], archived:false}}})
    assert.equal(spaceLayout(restored,'loose').meta[chat].pinned, false)
  }
})

test('在自定义区将目录纳入项目，分别保留全部区和当前区的折叠、置顶、排序及引用', () => {
  const saved = fixture()
  saved.spaceLinks = {dev:{[chat]:[dir,root,project]}}
  const initial = structuredClone(saved)
  const adopted = bindProjectKeys(spaceLayout(saved,'dev'), new Map([[dir,project]]), {'sid:chat':'app'})
  delete adopted.closed[project]
  const result = writeSpaceLayout(saved,'dev', adopted)
  assert.deepEqual(result.spaces[0].members, {[project]:true, [chat]:false})
  assert.deepEqual(result.spaceLinks.dev[chat], [project,root])
  assert.deepEqual(result.projects, [])
  assert.deepEqual(result.hiddenProjects, {})
  assert.deepEqual(result.closed, {[project]:true})
  assert.deepEqual(result.expanded, {[project]:true})
  assert.deepEqual(result.projectPins, {omp:[root,project], agy:[dir]})
  assert.deepEqual(result.projectOrder, {omp:[project,root], agy:[dir]})
  assert.deepEqual(result.meta[chat], {pinned:true, pinOrder:0, order:1})
  const view = result.spaceViews.dev
  assert.deepEqual(view.closed, {})
  assert.deepEqual(view.projectPins.omp, [project])
  assert.deepEqual(view.projectOrder.omp, [root,project])
  assert.equal(view.meta, saved.spaceViews.dev.meta)
  assert.equal(result.spaceViews.loose, saved.spaceViews.loose)
  assert.deepEqual(saved, initial)
})

test('临时会话转持久身份合并已有记录，迁移各区例外、引用、上次选择及手动序', () => {
  const saved = fixture(), sid = 'session:durable'
  saved.meta[sid] = {order:4}
  saved.spaceLinks = {dev:{[chat]:[root,dir], [sid]:[dir]}, loose:{[other]:[root]}}
  saved.spaceMemory = {dev:{lastKey:chat, scroll:21}, loose:{lastKey:other}}
  const result = remapSpaces(saved, new Map([[chat,sid]]))
  assert.equal(result.spaces[0].members[sid], false)
  assert.equal(Object.hasOwn(result.spaces[0].members, chat), false)
  assert.deepEqual(result.meta[sid], {cwd, pinned:true, pinOrder:0, order:4})
  assert.equal(result.meta[chat], undefined)
  assert.deepEqual(result.spaceViews.dev.meta, {[sid]:saved.spaceViews.dev.meta[chat]})
  assert.deepEqual(result.spaceViews.loose.meta, {[sid]:saved.spaceViews.loose.meta[chat]})
  assert.deepEqual(result.spaceLinks.dev, {[sid]:[dir,root]})
  assert.deepEqual(result.spaceMemory.dev, {lastKey:sid, scroll:21})
  assert.equal(result.spaceLinks.loose, saved.spaceLinks.loose)
  assert.equal(result.spaceMemory.loose, saved.spaceMemory.loose)
  assert.equal(remapSpaces(result, new Map([[chat,sid]])), result)
  const legacy = remapSpaces({meta:saved.meta}, new Map([[chat,sid]]))
  assert.deepEqual(Object.keys(legacy), ['meta'])
})

test('旧全部置顶默认全局，局部取消变为排除，局部独有置顶进入汇总并保留原排序', () => {
  const old = legacyFixture(), third = 'session:third', last = 'session:last'
  old.meta[other].pinned = false
  old.spaceViews.dev.meta[other] = {pinned:true, pinOrder:0}
  old.spaceViews.loose.meta[other] = {pinned:true, pinOrder:1}
  old.spaceViews.dev.meta[chat] = {pinned:false, pinOrder:1, order:0}
  old.spaceViews.loose.meta[third] = {pinned:true}
  old.spaceViews.loose.meta[last] = {pinned:false, pinOrder:4}
  const initial = structuredClone(old), saved = normalizePins(old)
  assert.deepEqual(old, initial)
  assert.deepEqual(pinScopeFor(saved,chat), {global:true, ids:['dev']})
  assert.deepEqual(pinScopeFor(saved,other), {global:false, ids:['dev','loose']})
  assert.deepEqual(pinScopeFor(saved,third), {global:false, ids:['loose']})
  assert.deepEqual(pinScopeFor(saved,last), unpinned)
  assert.equal(saved.meta[other].pinned, true)
  assert.equal(saved.meta[third].pinned, true)
  assert.deepEqual(spaceLayout(saved,'dev').meta[chat], {cwd, order:0, pinned:false})
  assert.equal(spaceLayout(saved,'loose').meta[other].pinOrder, 1)
  assert.equal(spaceLayout(saved,'new').meta[chat].pinned, true)
  assert.equal(spaceLayout(saved,'new').meta[other].pinned, false)
  assert.equal(spaceLayout(saved,'new').meta[third].pinned, false)
  const restored = normalizePins(JSON.parse(JSON.stringify(saved)))
  assert.deepEqual(restored, saved)
  assert.equal(normalizePins(saved), saved)
})

test('旧本区只有置顶标记时继承全部排序，主动选择本区默认排序后可跨重载保留', () => {
  const old = legacyFixture()
  old.spaceViews.dev = {pinSortBy:'default', meta:{[chat]:{pinned:true}}}
  const saved = normalizePins(old)
  assert.equal(spaceLayout(saved,'dev').pinSortBy, 'custom')
  assert.equal(spaceLayout(saved,'dev').meta[chat].pinOrder, 0)
  const changed = writeSpaceLayout(saved,'dev',{pinSortBy:'default'})
  assert.equal(spaceLayout(normalizePins(structuredClone(changed)),'dev').pinSortBy, 'default')
})

test('本区通过布局切换置顶时默认全局，局部取消只影响当前区，全部取消清空范围', () => {
  function toggle(saved,id,pinned) {
    const layout = spaceLayout(saved,id)
    return writeSpaceLayout(saved,id,{...layout,meta:{[chat]:{...layout.meta[chat],pinned}}})
  }
  const global = toggle({meta:{}},'dev',true)
  assert.deepEqual(pinScopeFor(global,chat), everywhere)
  const except = toggle(global,'dev',false)
  assert.deepEqual(pinScopeFor(except,chat), {global:true,ids:['dev']})
  assert.equal(spaceLayout(except,'loose').meta[chat].pinned, true)
  const clear = toggle(except,'all',false)
  assert.deepEqual(pinScopeFor(clear,chat), unpinned)
  assert.deepEqual(pinScopeFor(normalizePins(clear),chat), unpinned)
})

test('仅修改指定对话的范围，清理失效的置顶顺序且不影响成员、普通序或归档状态', () => {
  const saved = fixture(), initial = structuredClone(saved)
  const local = setPinScope(saved,chat,{global:false, ids:['dev','dev','all']})
  assert.deepEqual(pinScopeFor(local,chat), {global:false, ids:['dev']})
  assert.equal(local.spaces, saved.spaces)
  assert.equal(local.meta[chat].pinOrder, 0)
  assert.equal(local.spaceViews.dev, saved.spaceViews.dev)
  assert.equal(spaceLayout(local,'dev').meta[chat].pinOrder, 1)
  assert.equal(spaceLayout(local,'loose').meta[chat].pinOrder, undefined)
  assert.equal(spaceLayout(local,'loose').meta[chat].pinned, false)
  assert.equal(setPinScope(local,chat,pinScopeFor(local,chat)), local)
  const clear = setPinScope(local,chat,unpinned)
  assert.deepEqual(clear.meta[chat], {cwd, order:1, pinned:false})
  assert.deepEqual(spaceLayout(clear,'dev').meta[chat], {cwd, order:0, pinned:false})
  assert.equal(clear.meta[other], saved.meta[other])
  assert.deepEqual(saved, initial)
  const archived = {meta:{[chat]:{archived:true}}}
  assert.equal(setPinScope(archived,chat,unpinned), archived)
  const restored = setPinScope(archived,chat,everywhere)
  assert.equal(restored.meta[chat].archived, false)
  assert.equal(spaceLayout(restored,'new').meta[chat].pinned, true)
})

test('继承全部手动序时首次拖动冻结未移动的行，以后全部区与局部区分别调整', () => {
  const third = 'session:third', keys = [chat,other,third]
  const saved = {meta:Object.fromEntries(keys.map((key,pinOrder) => [key,{pinned:true,pinOrder}])), pinSortBy:'custom'}
  const rows = layout => keys.map(key => ({key, data:layout.meta[key]})).sort(sidebarCompare(layout.pinSortBy,'pinOrder'))
  function swap(saved,id,from,to) {
    const layout = spaceLayout(saved,id), entries = rows(layout)
    const meta = moveWithinGroup(layout.meta,entries,entries,entries[from],entries[to],false,'pinOrder')
    return writeSpaceLayout(saved,id,{...layout, meta, pinSortBy:'custom'})
  }
  const folded = writeSpaceLayout(saved,'dev',{...spaceLayout(saved,'dev'), closed:{[root]:true}})
  const moved = swap(folded,'dev',1,0)
  assert.equal(moved.meta, saved.meta)
  assert.deepEqual(rows(spaceLayout(moved,'dev')).map(row => row.key), [other,chat,third])
  assert.deepEqual(rows(spaceLayout(moved,'loose')).map(row => row.key), keys)
  const resorted = swap(moved,'all',2,0)
  assert.deepEqual(rows(spaceLayout(resorted,'dev')).map(row => row.key), [other,chat,third])
  assert.equal(spaceLayout(resorted,'dev').meta[third].pinOrder, 2)
  assert.deepEqual(rows(spaceLayout(resorted,'loose')).map(row => row.key), [third,chat,other])
  const automatic = writeSpaceLayout(resorted,'all',{pinSortBy:'last_user_prompt'})
  assert.equal(spaceLayout(automatic,'dev').pinSortBy, 'custom')
  assert.equal(spaceLayout(automatic,'loose').pinSortBy, 'last_user_prompt')
  const changed = writeSpaceLayout(automatic,'loose',{pinSortBy:'default'})
  assert.equal(spaceLayout(changed,'loose').pinSortBy, 'default')
  assert.equal(changed.pinSortBy, 'last_user_prompt')
})

test('从排除区修改共享字段保留范围，归档会清空所有区域的置顶及其顺序', () => {
  const saved = setPinScope(fixture(),chat,{global:true, ids:['dev']})
  function update(saved,patch) {
    const layout = spaceLayout(saved,'dev')
    return writeSpaceLayout(saved,'dev',{...layout, meta:{...layout.meta, [chat]:{...layout.meta[chat], ...patch}}})
  }
  const moved = update(saved,{cwd:'E:/new'})
  assert.deepEqual(pinScopeFor(moved,chat), {global:true, ids:['dev']})
  assert.equal(spaceLayout(moved,'loose').meta[chat].cwd, 'E:/new')
  const archived = update(moved,{archived:true,pinned:false})
  assert.deepEqual(pinScopeFor(archived,chat), unpinned)
  assert.equal(archived.meta[chat].pinOrder, undefined)
  assert.equal(spaceLayout(archived,'loose').meta[chat].pinOrder, undefined)
  assert.equal(spaceLayout(update(archived,{archived:false}),'loose').meta[chat].pinned, false)
})

test('复制工作区带入指定与排除范围，临时身份持久化后删除最后指定区会取消汇总置顶', () => {
  const sid = 'session:durable'
  let saved = setPinScope(fixture(),chat,{global:false, ids:['dev']})
  saved = setPinScope(saved,other,{global:true, ids:['dev']})
  const copied = copySpacePins({...saved, spaces:[...saved.spaces,{id:'copy',members:{}}],
    spaceViews:{...saved.spaceViews,copy:saved.spaceViews.dev}}, 'dev','copy')
  assert.deepEqual(pinScopeFor(copied,chat), {global:false, ids:['dev','copy']})
  assert.deepEqual(pinScopeFor(copied,other), {global:true, ids:['dev','copy']})
  const moved = remapSpaces(copied,new Map([[chat,sid]]))
  assert.deepEqual(pinScopeFor(moved,chat), unpinned)
  assert.equal(spaceLayout(moved,'copy').meta[sid].pinOrder, 1)
  assert.equal(spaceLayout(moved,'copy').meta[other].pinned, false)
  function remove(saved,id) {
    const spaceViews = {...saved.spaceViews}
    delete spaceViews[id]
    return removeSpacePins({...saved,spaces:saved.spaces.filter(space => space.id !== id),spaceViews}, id)
  }
  const one = remove(moved,'dev')
  assert.deepEqual(pinScopeFor(one,sid), {global:false, ids:['copy']})
  assert.equal(spaceLayout(one,'copy').meta[sid].pinned, true)
  const none = remove(one,'copy')
  assert.deepEqual(pinScopeFor(none,sid), unpinned)
  assert.equal(none.meta[sid].pinned, false)
  assert.equal(none.meta[sid].pinOrder, undefined)
  assert.deepEqual(pinScopeFor(none,other), everywhere)
})

test('临时对话与已有全局置顶合并时沿用持久记录范围，遇到归档清理本区顺序', () => {
  const sid = 'session:durable', replacements = new Map([[chat,sid]])
  const saved = setPinScope(fixture(),chat,{global:false,ids:['dev']})
  const merge = data => remapSpaces({...saved,meta:{...saved.meta,[sid]:data}},replacements)
  const global = merge({pinned:true,pinOrder:3})
  assert.deepEqual(pinScopeFor(global,sid), everywhere)
  assert.equal(spaceLayout(global,'new').meta[sid].pinOrder, 3)
  const archived = merge({archived:true})
  assert.deepEqual(pinScopeFor(archived,sid), unpinned)
  assert.equal(spaceLayout(archived,'dev').meta[sid].pinOrder, undefined)
})

test('外部来源保留原始置顶覆盖和排序，不参与工作区迁移', () => {
  for (const source of ['agy','legacy','hermes']) {
    const key = `session:${source}:chat`
    const original = {meta:{[key]:{pinOrder:1, order:0}}, spaceViews:{dev:{meta:{[key]:{pinned:true}}}}}
    assert.equal(normalizePins(original), original)
    assert.equal(setPinScope(original,key,everywhere), original)
    assert.equal(spaceLayout(original,'dev').meta[key], original.meta[key])
    const reordered = writeSpaceLayout(original,'all',{meta:{[key]:{pinOrder:0, order:1}}})
    assert.deepEqual(reordered.meta[key], {pinOrder:0, order:1})
  }
})
