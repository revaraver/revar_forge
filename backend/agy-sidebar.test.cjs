'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {pathToFileURL} = require('node:url')
const {sidebarState} = require('./agy-sidebar.cjs')

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agy-view-'))
  t.after(() => fs.rmSync(dir, {recursive:true, force:true, maxRetries:4}))
  const root = path.join(dir, 'antigravity'), file = path.join(dir, 'app_storage.json')
  function put(name, value) {
    const target = path.join(dir, name)
    fs.mkdirSync(path.dirname(target), {recursive:true})
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value))
  }
  return {dir,root,file,put}
}

test('native projects sharing a folder remain distinct, with their own fold and preview state', t => {
  const {dir,root,file,put} = fixture(t)
  for (const [id,name] of [['a','游戏'],['b','git']]) put(`config/projects/${id}.json`, {
    id, name, projectResources:{resources:[{folderUri:pathToFileURL(dir).href}]}, settings:{private:'DO_NOT_COPY'}
  })
  put('config/projects/side.json',{id:'side',name:'plugin',sidecar:{}})
  put('config/projects/incomplete.json','{')
  put('app_storage.json', {projectsGroupBy:'project', projectsSortBy:'last_updated', pinned_conversations_sort:'last_user_prompt',
    projectsOrder:'["b","a"]', sidebar_collapsed_sections:'["a"]', projectsConversationOrder:'["one","two"]',
    sidebar_section_display:JSON.stringify({onlyShowFirstFewConvos:{b:false}}), unrelated:'DO_NOT_COPY'})
  const {view,row} = sidebarState(root,file)
  assert.equal(view.projects.length,2)
  assert.equal(view.projects[0].cwd,view.projects[1].cwd)
  assert.deepEqual(view.projects.map(p=>p.name).sort(),['git','游戏'])
  assert.equal(view.pinSortBy,'last_user_prompt')
  assert.deepEqual(view.order,['agy-project:b','agy-project:a'])
  assert.equal(view.closed['agy-project:a'],true)
  assert.equal(view.expanded['agy-project:b'],true)
  assert.equal(row({project_id:'b',conversation_id:'two'}).agyMeta.order,1)
  assert.equal(row({project_id:'a'}).agyName,'游戏')
  assert.doesNotMatch(JSON.stringify(view),/DO_NOT_COPY/)
})

test('annotation flags win over stale pin ranks, ignore quoted titles and refresh without rewriting files', t => {
  const {root,file,put} = fixture(t)
  put('app_storage.json',{pinned_conversations_order:'["off","on"]',projectsArchivedOnlyView:'false'})
  put('antigravity/annotations/off.pbtxt','title:"pinned:true" pinned:false archived:true')
  put('antigravity/annotations/on.pbtxt','archived:false pinned:true')
  put('antigravity/annotations/title.pbtxt','title:"escaped \\" pinned:true archived:true"')
  const {row} = sidebarState(root,file)
  const meta = id => row({conversation_id:id}).agyMeta
  assert.deepEqual(meta('off'),{pinned:false,archived:true,pinOrder:0})
  assert.deepEqual(meta('on'),{pinned:true,archived:false,pinOrder:1})
  assert.deepEqual(meta('title'),{pinned:false,archived:false})
  put('antigravity/annotations/on.pbtxt','pinned:false')
  assert.equal(sidebarState(root,file).row({conversation_id:'on'}).agyMeta.pinned,false)
  assert.equal(fs.readFileSync(path.join(root,'annotations/on.pbtxt'),'utf8'),'pinned:false')
})

test('child and hidden rows are suppressed without filtering on title or step count', t => {
  const {root,file,put} = fixture(t)
  put('app_storage.json','invalid')
  const {row} = sidebarState(root,file)
  assert.equal(row({nesting_depth:2}).agyHidden,true)
  assert.equal(row({parent_conversation_id:'parent'}).agyHidden,true)
  assert.equal(row({step_count:0}).agyHidden,false)
  assert.equal(row({}, {hidden:true}).agyHidden,true)
  assert.equal(row({}, {hidden:true,pinned:true}).agyHidden,false)
  assert.equal(row({project_id:'outside-of-project'}).agyStandalone,true)
  assert.equal(row({step_count:8,title:'',preview:'topic'}).agyHidden,false)
  assert.equal(row({}).agyHidden,false)
})

test('custom project order puts new folders in prompt order, standalone last, independent of row updates', async () => {
  const { agyFolderOrder } = await import('../src/sidebarSort.mjs')
  const projects = new Map(['git','game','cli','outside'].map(name => [name,{name,standalone:name==='outside'}]))
  const groups = new Map([...projects.keys()].map((key,i) => [key,[{session:{},updated:50-i,lastPrompt:i+1}]]))
  const view = {order:['cli'],folderSort:'custom',sortBy:'last_updated'}
  assert.deepEqual(agyFolderOrder(groups,projects,view),['game','git','cli','outside'])
  assert.deepEqual(agyFolderOrder(groups,projects,{...view,order:[]}),['git','game','cli','outside'])
  assert.deepEqual(agyFolderOrder(groups,projects,{...view,folderSort:'last_user_prompt'}),['cli','game','git','outside'])
})

test('raw summary flags suppress derived trajectories and recover pins without app storage', t => {
  const {root,put} = fixture(t)
  put('antigravity/annotations/orphan.pbtxt','pinned:false')
  const db = new (require('node:sqlite').DatabaseSync)(path.join(root,'conversation_summaries.db'))
  db.exec('CREATE TABLE conversation_summaries(conversation_id,raw_summary)')
  const add = db.prepare('INSERT INTO conversation_summaries VALUES (?,?)')
  for (const [id, bytes] of Object.entries({
    tool:[0x8a,1,4,0x62,2,0x18,1], battle:[0x8a,1,3,0x80,1,1],
    side:[0xb0,1,22], commit:[0xb0,1,23], normal:[0xb0,1,4],
    pinned:[0x7a,2,0x60,1], archive:[0x7a,2,0x20,1], orphan:[0x7a,2,0x60,1],
  })) add.run(id,Buffer.from(bytes))
  db.close()
  const prev = process.env.FORGE_AGY_ARCHIVE
  const file = require.resolve('./agy.cjs')
  t.after(() => {
    if (prev == null) delete process.env.FORGE_AGY_ARCHIVE
    else process.env.FORGE_AGY_ARCHIVE = prev
    delete require.cache[file]
  })
  process.env.FORGE_AGY_ARCHIVE = root
  delete require.cache[file]
  const {agyList} = require(file)
  const {rows} = agyList({sidebar:true})
  assert.deepEqual(rows.filter(r=>r.agyHidden).map(r=>r.id).sort(),['agy:battle','agy:commit','agy:side','agy:tool'])
  assert.deepEqual(rows.filter(r=>r.agyMeta.pinned).map(r=>r.id),['agy:pinned'])
  assert.deepEqual(rows.filter(r=>r.agyMeta.archived).map(r=>r.id),['agy:archive'])
  assert.equal(agyList().length,8)
})
