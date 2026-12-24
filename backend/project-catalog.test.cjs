'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const {projectCatalog,projectChoices,bindProjectKeys,projectKey} = require('../src/projectCatalog.mjs')
const cwd='D:\\cache\\omp', key=projectKey(cwd)
function fixture(){
  const state={projects:[{name:'日常',cwd}],hiddenProjects:{[projectKey('D:/hidden')]:true},
    closed:{[key]:false},expanded:{[key]:true},projectOrder:{omp:['project:git',key],agy:['a']},
    meta:{'session:old':{cwd,order:12},'session:absent':{cwd},'session:assigned':{cwd},'session:agy:a':{cwd}}}
  const sessions=[{id:'old',cwd:'D:/workspace'},{id:'local',cwd:'D:/CACHE/omp/'},{id:'assigned',cwd},
    {id:'other',source:'omp-legacy',cwd},{id:'agy:a',source:'agy',cwd},{id:'hidden',cwd:'D:/hidden'}]
  const tree={nodes:[{id:'git',name:'git',path:['git'],cwd,workDir:cwd},
    {id:'child',parentId:'git',path:['git','日常'],name:'日常',cwd:'',workDir:cwd}],members:{'sid:assigned':'git'}}
  return {state,sessions,tree}
}
test('项目列表按身份区分共用目录和同名子项目，排除隐藏项和只读来源，不改原布局',()=>{
  const {state,sessions,tree}=fixture()
  const initial=structuredClone({state,sessions,tree})
  const rows=projectChoices(projectCatalog(tree,sessions,state,'D:/work'),state.hiddenProjects)
  assert.deepEqual(rows.map(p=>p.key),[key,'project:git','project:child'])
  assert.deepEqual(rows[0].ids,['old','local'])
  assert.equal(rows[0].name,'日常')
  assert.deepEqual(rows[2].chain,['project:child','project:git'])
  assert.deepEqual({state,sessions,tree},initial)
})
test('只移除已核实落盘成员的旧分组字段，保留折叠、排序和未载入会话',()=>{
  const {state}=fixture()
  const result=bindProjectKeys(state,new Map([[key,'project:daily']]),{'sid:old':'daily','sid:assigned':'git'})
  assert.deepEqual(result.meta, {...state.meta,'session:old':{order:12}})
  assert.deepEqual(result.projects,[])
  assert.deepEqual(result.projectOrder,{omp:['project:git','project:daily'],agy:['a']})
  assert.deepEqual(result.closed,{'project:daily':false})
  assert.deepEqual(result.expanded,{'project:daily':true})
  assert.equal(state.meta['session:old'].cwd,cwd)
})
