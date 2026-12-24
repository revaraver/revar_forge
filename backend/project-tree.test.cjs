'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const scopes=require('./scopes.cjs')
function fixture(t){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-tree-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:5}))
  const ctx={dataDir,broadcast(){}}
  const api=scopes(ctx)
  const add=(name,parentId,cwd)=>api.projectEdit({action:'create',name,parentId,cwd}).projectId
  const assign=(id,projectId,patch)=>api.projectEdit({action:'assign',id,projectId,patch})
  const set=(projectId,patch)=>api.scopeUpdate({scope:'project',projectId,patch})
  return {api,ctx,add,assign,set,dataDir}
}
test('项目按树继承，目录可空或共享，新对话仅继承项目设置，已有文件不迁移',t=>{
  const {api,ctx,add,assign,set,dataDir}=fixture(t)
  const game=add('游戏开发',null,dataDir),art=add('资源收集',game),music=add('音乐',art),balance=add('数值设计',game,dataDir)
  const pathA=path.join(dataDir,'A'),pathB=path.join(dataDir,'B')
  api.scopeUpdate({scope:'global',patch:{theme:'light',pluginDirs:{work:pathA,video:pathA}}})
  api.scopeUpdate({scope:'project',cwd:dataDir,patch:{theme:'system',instructions:'旧项目'}})
  set(game,{theme:'dark',pluginDirs:{image:pathA}});set(art,{pluginDirs:{video:pathB}});set(music,{pluginDirs:{audio:pathA}})
  assign('a',music,{instructions:'不共享',pluginDirs:{work:pathB}});assign('b',music);assign('c',balance)
  const get=id=>scopes(ctx).scopeGet({id,cwd:dataDir})
  assert.deepEqual(get('a').projectPath,['游戏开发','资源收集','音乐'])
  assert.deepEqual(get('a').config.pluginDirs,{work:pathB,image:pathA,audio:pathA,video:pathB})
  assert.equal(get('b').config.instructions,undefined);assert.equal(get('b').config.pluginDirs.work,pathA)
  assert.equal(get('c').config.pluginDirs.video,pathA);assert.equal(get('d').config.instructions,'旧项目')
  assert.equal(api.projectTree().nodes.find(n=>n.id===music).workDir,dataDir)
  assert.equal(scopes.resolve({dataDir,id:'b'}).theme,'dark')
  const same=scopes.inProject(dataDir,'a',dataDir)
  assert.equal(same({id:'b',cwd:pathA}),true);assert.equal(same({id:'c',cwd:dataDir}),false)
  assert.deepEqual(fs.readdirSync(dataDir),['scopes.json'])
  assert.throws(()=>set(art,{pluginDirs:{video:'relative'}}),/配置值无效/)
  set(art,{pluginDirs:{video:null}});assert.equal(get('a').config.pluginDirs.video,pathA)
})
test('压缩后注入用户原话默认关闭，仅全局可保存，项目、会话和模板不能覆盖',t=>{
  const {api,ctx,add,assign,set,dataDir}=fixture(t)
  const projectId=add('项目'),id='one'
  assign(id,projectId,{theme:'dark'})
  const enabled=()=>scopes.resolve({dataDir,id}).originalTurns
  const save=originalTurns=>api.scopeUpdate({scope:'global',patch:{originalTurns}})
  assert.equal(enabled(),false)
  assert.throws(()=>save('true'),/originalTurns/)
  assert.throws(()=>api.scopeUpdate({scope:'global',patch:{model:{id:'partial'}}}),/提供商/)
  save(true)
  assert.equal(scopes(ctx).scopeGet({id}).global.originalTurns,true)
  assert.equal(enabled(),true)
  const patch={originalTurns:false}
  assert.throws(()=>set(projectId,patch),/originalTurns/)
  assert.throws(()=>api.scopeUpdate({scope:'session',id,patch}),/originalTurns/)
  assert.throws(()=>api.scopePreview({scope:'session',projectId,patch}),/originalTurns/)
  assert.throws(()=>api.scopeTemplateSave({name:'模板',config:patch}),/originalTurns/)
  assert.equal(enabled(),true)
  save(false)
  assert.equal(enabled(),false)
  save(true)
  save(null)
  assert.equal(enabled(),false)
  assert.deepEqual(api.scopeGet({id}).session,{theme:'dark'})
})
test('预览、移动与移除只改变归属；拒绝循环、未知项目和原版历史',t=>{
  const {api,add,assign,set,dataDir}=fixture(t)
  const a=add('父'),b=add('子',a),c=add('孙',b),d=add('其他')
  assert.throws(()=>add(' 子 ',a),/同名/)
  const another=add('子',d)
  assert.throws(()=>api.projectEdit({action:'edit',projectId:another,parentId:a,name:'子'}),/同名/)
  set(a,{fontSize:13});set(d,{fontSize:20});assign('s',c,{theme:'dark'})
  const preview=api.scopePreview({id:'s',toProjectId:d})
  assert.equal(preview.before.fontSize,13);assert.equal(preview.after.fontSize,20)
  const original=api.projectTree()
  assert.throws(()=>api.projectEdit({action:'edit',projectId:a,name:'循环',parentId:c}),/不能/)
  assert.throws(()=>assign('s','missing'),/不存在/);assert.throws(()=>assign('legacy:x',d),/Forge/)
  assert.throws(()=>assign('agy:x',d),/Forge/)
  assert.deepEqual(api.projectTree(),original)
  api.projectEdit({action:'edit',projectId:b,name:'改名',parentId:d})
  assert.deepEqual(api.scopeGet({id:'s'}).config,{fontSize:20,theme:'dark'})
  api.projectEdit({action:'remove',projectId:b});assert.deepEqual(api.scopeGet({id:'s'}).projectPath,['其他','孙'])
  api.scopeMigrate({id:'s',sid:'real'});api.projectEdit({action:'remove',projectId:c})
  assert.equal(api.scopeGet({id:'real'}).projectId,d)
  api.scopeUpdate({cwd:dataDir,scope:'project',patch:{fontSize:17}})
  const {projectId}=api.projectEdit({action:'create',name:'目录',adopt:{cwd:dataDir,ids:['old']}})
  assert.equal(api.scopeGet({id:'old'}).projectId,projectId);assert.equal(api.scopeGet({id:'old'}).config.fontSize,17)
})
test('移动子树仅写父级，多层目录和配置重新继承，保留已有项目和会话历史',t=>{
  const {ctx,add,set,assign,dataDir}=fixture(t)
  const dir=path.join(dataDir,'new')
  const old=add('旧',null,dataDir),root=add('新',null,dir),dest=add('分组',root)
  const branch=add('分支',old),leaf=add('叶',branch)
  set(old,{theme:'light'});set(root,{theme:'dark'});set(dest,{fontSize:18})
  set(branch,{instructions:'保留'});assign('a',branch);assign('b',leaf,{fontSize:15})
  const events=[],api=scopes({...ctx,broadcast:event=>events.push(event)})
  const stored=()=>JSON.parse(fs.readFileSync(path.join(dataDir,'scopes.json')))
  const history=path.join(dataDir,'agent','sessions','project','b.jsonl')
  const header=JSON.stringify({type:'session',id:'b',cwd:dataDir})+'\n'
  fs.mkdirSync(path.dirname(history),{recursive:true})
  fs.writeFileSync(history,header)
  const expected=stored()
  expected.tree[branch].parentId=dest
  assert.equal(api.projectTree().nodes.find(n=>n.id===leaf).workDir,dataDir)
  const result=api.projectEdit({action:'move',projectId:branch,expectedParentId:old,parentId:dest,name:'忽略',cwd:dataDir})
  assert.deepEqual(stored(),expected)
  assert.equal(fs.readFileSync(history,'utf8'),header)
  assert.deepEqual(result,{...scopes(ctx).projectTree(),projectId:branch})
  assert.deepEqual(events,[{type:'scopeChanged',scope:'project',tree:true,id:undefined,projectId:branch}])
  for(const node of result.nodes.filter(n=>[branch,leaf].includes(n.id))){
    assert.equal(node.cwd,'');assert.equal(node.workDir,dir)
  }
  assert.deepEqual(api.scopeGet({id:'b'}).projectPath,['新','分组','分支','叶'])
  assert.deepEqual(api.scopeGet({id:'a'}).config,{theme:'dark',fontSize:18,instructions:'保留'})
  assert.deepEqual(api.scopeGet({id:'b'}).config,{theme:'dark',fontSize:15,instructions:'保留'})
})
test('并发编辑后移动保留最新名称和显式目录，父级过期时拒绝覆盖',t=>{
  const {api,ctx,add,dataDir}=fixture(t)
  const projectId=add('原名'),parentId=add('目标'),other=scopes(ctx)
  const move={action:'move',projectId,expectedParentId:null,parentId}
  other.projectEdit({action:'edit',projectId,parentId:null,name:'新名',cwd:dataDir})
  const moved=api.projectEdit(move).nodes.find(n=>n.id===projectId)
  assert.equal(moved.name,'新名');assert.equal(moved.cwd,dataDir)
  assert.throws(()=>other.projectEdit({...move,parentId:null}),/父级已变化/)
  const back={...move,expectedParentId:parentId,parentId:null}
  const restored=other.projectEdit(back).nodes.find(n=>n.id===projectId)
  assert.equal(restored.parentId,null);assert.equal(restored.cwd,dataDir)
  assert.throws(()=>api.projectEdit(back),/父级已变化/)
})
test('移动拒绝缺失或非法父级、未知节点、循环和同级重名，失败不写入或广播',t=>{
  const {ctx,add,dataDir}=fixture(t)
  const root=add('根'),projectId=add('Café',root),leaf=add('叶',add('子',projectId)),dest=add('目标')
  add('CAFE\u0301',dest);add('café')
  const events=[],api=scopes({...ctx,broadcast:event=>events.push(event)})
  const stored=()=>fs.readFileSync(path.join(dataDir,'scopes.json'),'utf8'),before=stored()
  const move=(parentId,extra={})=>api.projectEdit({action:'move',projectId,parentId,expectedParentId:root,...extra})
  for(const invalid of [undefined,'',false,0,{},[]]){
    assert.throws(()=>move(invalid),/目标父项目/)
    assert.throws(()=>move(root,{expectedParentId:invalid}),/expectedParentId/)
  }
  assert.throws(()=>api.projectEdit({action:'move',projectId:root,parentId:dest}),/expectedParentId/)
  assert.throws(()=>move('missing'),/不存在/)
  assert.throws(()=>move(root,{projectId:'missing'}),/不存在/)
  for(const id of [projectId,leaf])assert.throws(()=>move(id),/不能/)
  for(const id of [dest,null])assert.throws(()=>move(id),/同名/)
  assert.equal(stored(),before);assert.deepEqual(events,[])
})
function directoryGroup(name,cwd,...ids){
  return {name,cwd,adopt:{cwd,ids}}
}
test('双收编按父子顺序带入目录设置和 Fuse 覆盖，只提交和广播一次',t=>{
  const {api,ctx,dataDir}=fixture(t)
  const parent=directoryGroup('父目录',dataDir,'p'),child=directoryGroup('子目录',path.join(dataDir,'sub'),'c')
  api.scopeUpdate({scope:'project',cwd:parent.cwd,patch:{theme:'dark'}})
  api.scopeUpdate({scope:'project',cwd:child.cwd,patch:{fontSize:17}})
  const {createFuse,defaults}=require('./fuse.cjs')
  const fuse=createFuse({...ctx,workers:new Map(),owners:new Map()}),settings=fuse.api.fuseSettings
  settings({scope:'project',cwd:parent.cwd,save:{...defaults,enabled:true},overrides:['enabled']})
  settings({scope:'project',cwd:child.cwd,save:{...defaults,budget:22},overrides:['budget']})
  const calls=[],events=[],editor=scopes({...ctx,broadcast:e=>events.push(e),editFuseProject(target,id){
    calls.push([target,id]);return fuse.editProject(target,id)
  }})
  const rename=t.mock.method(fs,'renameSync')
  const request=Object.freeze({action:'create',...child,parentId:null,adoptParent:parent})
  const result=editor.projectEdit(request),{projectId,adoptedParentId}=result
  assert.ok(adoptedParentId);assert.notEqual(projectId,adoptedParentId)
  assert.deepEqual(calls,[
    [{action:'create',...parent,parentId:null},adoptedParentId],
    [{action:'create',...child,parentId:adoptedParentId},projectId],
  ])
  assert.equal(rename.mock.calls.filter(c=>c.arguments[1]===path.join(dataDir,'scopes.json')).length,1)
  assert.deepEqual(events,[{type:'scopeChanged',scope:'project',tree:true,id:undefined,projectId}])
  assert.deepEqual(result,{...api.projectTree(),projectId,adoptedParentId})
  assert.deepEqual(result.members,{'sid:p':adoptedParentId,'sid:c':projectId})
  assert.deepEqual(api.scopeGet({id:'p'}).config,{theme:'dark'})
  assert.deepEqual(api.scopeGet({id:'c'}).config,{theme:'dark',fontSize:17})
  assert.deepEqual(api.scopeGet({id:'c'}).projectPath,['父目录','子目录'])
  assert.equal(settings({scope:'session',id:'p'}).config.budget,defaults.budget)
  const config=settings({scope:'session',id:'c'}).config
  assert.equal(config.enabled,true);assert.equal(config.budget,22)
})
test('只收编父目录时可新建无工作目录的子项目，继承父目录设置',t=>{
  const {api,dataDir}=fixture(t)
  api.scopeUpdate({scope:'project',cwd:dataDir,patch:{fontSize:18}})
  const parent=directoryGroup('父目录',dataDir,'old')
  parent.adopt.cwd+=path.sep
  const {projectId,adoptedParentId,nodes,members}=api.projectEdit({action:'create',name:'新建',parentId:null,adoptParent:parent})
  assert.deepEqual(members,{'sid:old':adoptedParentId})
  assert.equal(nodes.find(n=>n.id===adoptedParentId).parentId,null)
  assert.equal(nodes.find(n=>n.id===projectId).workDir,dataDir)
  const child=api.scopeGet({projectId})
  assert.deepEqual(child.projectPath,['父目录','新建'])
  assert.deepEqual(child.project,{})
  assert.deepEqual(child.config,{fontSize:18})
})
test('已有节点拖入一级目录组保留子树和成员，编辑也可收编新的父目录',t=>{
  const {ctx,api,add,assign,dataDir}=fixture(t)
  const root=add('原父级'),projectId=add('分支',root),leaf=add('叶',projectId)
  assign('s',leaf,{fontSize:20})
  api.scopeUpdate({scope:'project',cwd:dataDir,patch:{theme:'dark'}})
  const calls=[],events=[],editor=scopes({...ctx,broadcast:e=>events.push(e),editFuseProject:(...args)=>calls.push(args)})
  const parent=directoryGroup('一级目录',dataDir,'old')
  const move={action:'move',projectId,expectedParentId:root,parentId:null}
  const {adoptedParentId,nodes,members}=editor.projectEdit({...move,adoptParent:parent})
  assert.deepEqual(calls,[[{action:'create',...parent,parentId:null},adoptedParentId],[{...move,parentId:adoptedParentId},projectId]])
  assert.deepEqual(members,{'sid:old':adoptedParentId,'sid:s':leaf})
  assert.deepEqual(api.scopeGet({id:'s'}).projectPath,['一级目录','分支','叶'])
  assert.deepEqual(api.scopeGet({id:'s'}).config,{theme:'dark',fontSize:20})
  assert.equal(nodes.find(n=>n.id===leaf).workDir,dataDir)
  const other=directoryGroup('空目录',path.join(dataDir,'empty'))
  const edit={action:'edit',projectId,name:'改名',cwd:dataDir,parentId:null}
  const result=editor.projectEdit({...edit,adoptParent:other})
  assert.equal(result.projectId,projectId);assert.notEqual(result.adoptedParentId,adoptedParentId)
  assert.deepEqual(calls.slice(2),[[{action:'create',...other,parentId:null},result.adoptedParentId],[{...edit,parentId:result.adoptedParentId},projectId]])
  assert.deepEqual(api.scopeGet({id:'s'}).projectPath,['空目录','改名','叶'])
  assert.equal(result.nodes.find(n=>n.id===leaf).workDir,dataDir)
  assert.equal(events.length,2)
})
test('收编父目录拒绝格式错误、目录或会话冲突及过期移动，主操作失败不保存父项目',t=>{
  const {ctx,add,assign,dataDir}=fixture(t)
  const projectId=add('已有'),dest=add('目标');assign('owned',projectId)
  const parent=directoryGroup('父目录',dataDir,'p'),child=directoryGroup('子目录',path.join(dataDir,'sub'),'c')
  const create={action:'create',...child,parentId:null,adoptParent:parent}
  const move={action:'move',projectId,expectedParentId:null,parentId:null,adoptParent:parent}
  const calls=[],api=scopes({...ctx,broadcast:()=>calls.push('广播'),editFuseProject:()=>calls.push('Fuse')})
  const stored=()=>fs.readFileSync(path.join(dataDir,'scopes.json'),'utf8'),before=stored()
  const rename=t.mock.method(fs,'renameSync')
  for(const adoptParent of [undefined,null,false,'',[],{},parent.adopt,{...parent,name:'  '},{...parent,name:'a/b'},
    {...parent,action:'remove'},{...parent,parentId:null},{...parent,adoptParent:parent},{...parent,cwd:child.cwd},
    {...parent,cwd:undefined},directoryGroup('父','相对路径'),{...parent,adopt:null},{...parent,adopt:{cwd:dataDir}},
    {...parent,adopt:{cwd:dataDir,ids:'p'}},{...parent,adopt:{...parent.adopt,extra:true}},
    ...['legacy:x','agy:x',null,'',' bad ',{},0].map(id=>directoryGroup('父',dataDir,id))]){
    assert.throws(()=>api.projectEdit({...create,adoptParent}))
  }
  for(const parentId of [undefined,'',false,0,{},[],dest])assert.throws(()=>api.projectEdit({...create,parentId}),/parentId/)
  for(const action of ['remove','assign','other'])assert.throws(()=>api.projectEdit({...move,action,id:'s'}),/adoptParent/)
  assert.throws(()=>api.projectEdit({...move,adopt:child.adopt}),/格式/)
  assert.throws(()=>api.projectEdit({...move,expectedParentId:dest}),/父级已变化/)
  assert.throws(()=>api.projectEdit({...move,projectId:'missing'}),/不存在/)
  assert.throws(()=>api.projectEdit({...create,adoptParent:{...parent,name:' 已有 '}}),/同名/)
  assert.throws(()=>api.projectEdit({...create,name:''}),/项目名称/)
  assert.throws(()=>api.projectEdit({...create,adopt:{cwd:dataDir+path.sep+'.',ids:[]}}),/同一目录分组/)
  for(const ids of [['c','c'],['c','p'],['c','owned']]){
    assert.throws(()=>api.projectEdit({...create,adopt:{cwd:child.cwd,ids}}),/所属项目/)
  }
  for(const id of ['p','owned'])assert.throws(()=>api.projectEdit({...move,adoptParent:directoryGroup('父',dataDir,'p',id)}),/所属项目/)
  assert.equal(rename.mock.callCount(),0);assert.equal(stored(),before);assert.deepEqual(calls,[])
})
test('后来出现的未分组对话可使用同一工作目录，保留原项目和成员',t=>{
  const {api,dataDir}=fixture(t)
  const original=api.projectEdit({action:'create',...directoryGroup('旧组',dataDir,'first')})
  const newer=api.projectEdit({action:'create',...directoryGroup('新组',dataDir,'second')})
  assert.notEqual(original.projectId,newer.projectId)
  assert.deepEqual(newer.members,{'sid:first':original.projectId,'sid:second':newer.projectId})
})
test('第二次 Fuse 调用或 scopes 写入失败时逆序回滚，两个设置文件均不残留部分修改',t=>{
  const {ctx,add,dataDir}=fixture(t)
  add('保留')
  const parent=directoryGroup('父',dataDir,'p'),child=directoryGroup('子',path.join(dataDir,'sub'),'c')
  const request={action:'create',...child,parentId:null,adoptParent:parent}
  const {createFuse,defaults}=require('./fuse.cjs')
  const fuse=createFuse({...ctx,workers:new Map(),owners:new Map()})
  for(const {cwd} of [parent,child]){
    fuse.api.fuseSettings({scope:'project',cwd,save:{...defaults,enabled:true},overrides:['enabled']})
  }
  const files=()=>['scopes.json','fuse-settings.json'].map(file=>fs.readFileSync(path.join(dataDir,file),'utf8'))
  const before=files(),events=[],calls=[]
  let failure
  const editor=scopes({...ctx,broadcast:e=>events.push(e),editFuseProject(target,id){
    calls.push(target.name)
    if(target.name===failure)throw Error('Fuse 失败')
    const undo=fuse.editProject(target,id)
    return ()=>{
      calls.push('撤销'+target.name)
      undo()
      if(failure==='回滚' && target.name==='子')throw Error('撤销失败')
    }
  }})
  const rename=fs.renameSync
  t.mock.method(fs,'renameSync',(from,to)=>{
    if(to===path.join(dataDir,'scopes.json'))throw Error('写入失败')
    return rename(from,to)
  })
  for(const [stage,error,expected] of [
    ['父',/Fuse 失败/,['父']],
    ['子',/Fuse 失败/,['父','子','撤销父']],
    ['写入',/写入失败/,['父','子','撤销子','撤销父']],
    ['回滚',AggregateError,['父','子','撤销子','撤销父']],
  ]){
    failure=stage;calls.length=0
    assert.throws(()=>editor.projectEdit(request),error)
    assert.deepEqual(calls,expected);assert.deepEqual(files(),before);assert.deepEqual(events,[])
    assert.equal(fs.readdirSync(dataDir).some(name=>name.endsWith('.tmp')),false)
  }
  calls.length=0
  assert.throws(()=>editor.projectEdit({action:'create',...parent}),/写入失败/)
  assert.deepEqual(calls,['父','撤销父']);assert.deepEqual(files(),before);assert.deepEqual(events,[])
})
test('Fuse 项目层按节点继承，同目录不同节点互相独立',t=>{
  const {ctx,add,assign,dataDir}=fixture(t)
  const a=add('父'),b=add('子',a),c=add('另一个',null,dataDir)
  assign('s',b);assign('t',c)
  const {createFuse,defaults}=require('./fuse.cjs')
  const settings=createFuse({...ctx,workers:new Map(),owners:new Map()}).api.fuseSettings
  settings({scope:'project',projectId:a,save:{...defaults,enabled:true,budget:22},overrides:['enabled','budget']})
  assert.equal(settings({scope:'project',projectId:b}).source,'ancestor')
  const get=id=>settings({scope:'session',id,cwd:dataDir}).config.budget
  assert.equal(get('s'),22);assert.equal(get('t'),defaults.budget)
  settings({scope:'project',projectId:b,save:{...defaults,budget:8},overrides:['budget']})
  assert.equal(get('s'),8);settings({scope:'project',projectId:b,save:null});assert.equal(get('s'),22)
})
test('纳入目录分组时带入 Fuse 覆盖项，移除节点后保留原目录配置', t=>{
  const {ctx,dataDir}=fixture(t)
  const {createFuse,defaults}=require('./fuse.cjs')
  const fuse=createFuse({...ctx,workers:new Map(),owners:new Map()})
  const api=scopes({...ctx,editFuseProject:fuse.editProject})
  const settings=fuse.api.fuseSettings, original={scope:'project',cwd:dataDir}
  settings({...original,save:{...defaults,enabled:true},overrides:['enabled']})
  const {projectId}=api.projectEdit({action:'create',name:'已纳入',adopt:{cwd:dataDir,ids:['s']}})
  assert.equal(settings({scope:'session',id:'s'}).config.enabled,true)
  settings({scope:'project',projectId,save:{...defaults,enabled:false},overrides:['enabled']})
  assert.equal(settings(original).config.enabled,true)
  api.projectEdit({action:'remove',projectId})
  const stored=JSON.parse(fs.readFileSync(path.join(dataDir,'fuse-settings.json')))
  assert.equal(stored['project:node:'+projectId],undefined)
  assert.equal(settings(original).config.enabled,true)
})

test('项目内排序，父级依据后代活动排序，手动模式保持同级顺序',async()=>{
  const {projectForest}=await import('../src/sidebarSort.mjs')
  const groups=new Map([['a',[]],['b',[{updated:10}]],['c',[{updated:20}]],['d',[{updated:30}]]])
  const projects=new Map([['b',{parentKey:'a'}],['d',{parentKey:'b'}]])
  const sorted=projectForest(groups,projects,'project','last_updated',[])
  assert.deepEqual(sorted.map(x=>x.key),['a','c']);assert.equal(sorted[0].children[0].children[0].key,'d')
  assert.deepEqual(projectForest(groups,projects,'default','last_updated',['c','a']).map(x=>x.key),['c','a'])
})
