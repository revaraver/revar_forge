'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const {randomUUID} = require('node:crypto')
const copy = require('./archive-copy.cjs')
const {createLegacyHistory} = require('./legacy-history.cjs')
const {createHistoryPages} = require('./history-pages.cjs')
const scopes = require('./scopes.cjs')

test('续聊只接收树节点，按真实父链继承，读取完整当前分支，保留两种原件',async t=>{
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-cont-'))
  const agent=path.join(base,'new'),old=path.join(base,'old'),dataDir=path.join(base,'data')
  const env={FORGE_SQL_PRIMARY:'0',FORGE_CONFIG_ROOT:'',PI_CODING_AGENT_DIR:agent,PI_CONFIG_DIR:path.join(base,'config'),PI_PROFILE:'',OMP_PROFILE:''}
  for (const [key,value] of Object.entries(env)) {
    const previous=process.env[key]; process.env[key]=value
    t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous})
  }
  t.after(()=>fs.rmSync(base,{recursive:true,force:true,maxRetries:5}))
  const api=scopes({dataDir,broadcast(){}}),id=randomUUID()
  const create=(name,parentId,cwd)=>api.projectEdit({action:'create',name,parentId,cwd}).projectId
  const game=create('游戏开发',null,base)
  api.scopeUpdate({scope:'project',projectId:game,patch:{fontSize:17}})
  let target=game
  for(let i=0;i<32;i++) target=create('分组'+i,target)
  const root=path.join(old,'sessions','legacy'),file=path.join(root,'history.jsonl')
  fs.mkdirSync(root,{recursive:true})
  const entries=[{type:'session',version:3,id,cwd:old,title:'测试'}]
  for(let i=0;i<400;i++)entries.push({type:'message',id:'a'+i,message:{role:'user',content:'item-'+i+'-'+('x'.repeat(124))}})
  entries.push({type:'message',id:'bad',message:{role:'user',content:'discarded'}})
  entries.push({type:'message',id:'b',parentId:'a399',message:{role:'assistant',content:[{type:'text',text:'last-reply'},
    {type:'thinking',thinking:'hidden-data'},{type:'toolCall',name:'old-action'}]}})
  const raw=entries.map(e=>JSON.stringify(e)).join('\n')+'\n'
  fs.writeFileSync(file,raw)
  const archive={messages:[{role:'user',content:'archive-question'},{role:'assistant',content:'answer'}],memo:'memo-context'}
  const ctx={defaultWork:base,legacyHistory:createLegacyHistory(old),call:(method,p)=>api[method](p),agy:{
    agyList:()=>[{source:'agy',id:'agy:'+id,title:'档案'}],agyRead:()=>archive}}
  await assert.rejects(copy(ctx,{id:'legacy:'+id,cwd:base}),/项目树/)
  await assert.rejects(copy(ctx,{id:'agy:'+id,projectId:'missing'}),/已移除/)
  const a=await copy(ctx,{id:'legacy:'+id,projectId:target})
  const b=await copy(ctx,{id:'agy:'+id,projectId:game,includeMemo:true})
  const c=await copy(ctx,{id:'agy:'+id,projectId:target,selection:'selection-only'})
  assert.equal(new Set([a.id,b.id,c.id,id]).size,4)
  assert.equal(a.cwd,base)
  assert.equal(api.scopeGet({id:a.id}).projectPath.length,33)
  assert.equal(api.scopeGet({id:a.id}).config.fontSize,17)
  assert.equal(api.scopeGet({id:b.id}).projectId,game)
  assert.ok(api.projectTree().nodes.some(n=>n.parentId===game))
  const read=row=>fs.readFileSync(row.file,'utf8')
  const checkTitle=(row,title)=>{
    assert.equal(row.title,title)
    assert.equal(JSON.parse(read(row).split('\n')[0]).title,title)
  }
  checkTitle(a,'测试 · OMP')
  checkTitle(b,'档案 · Antigravity')
  checkTitle(c,'档案 · Antigravity')
  const prefix='长'.repeat(120-' · Antigravity'.length-1)
  const longArchive={...ctx.agy,agyList:()=>[{id:'agy:'+id,source:'agy',title:prefix+'𠮷末尾'}]}
  checkTitle(await copy({...ctx,agy:longArchive},{id:'agy:'+id,projectId:game}),prefix+' · Antigravity')
  assert.match(read(a),/item-0-/);assert.match(read(a),/last-reply/);assert.match(read(a),/"type":"compaction"/)
  assert.doesNotMatch(read(a),/discarded|hidden-data|old-action/)
  assert.match(read(b),/memo-context/);assert.match(read(b),/archive-question/)
  assert.match(read(c),/selection-only/);assert.doesNotMatch(read(c),/memo-context|archive-question/)
  const result=await createHistoryPages(path.join(agent,'sessions')).offline('test',{file:a.file,sid:a.id})
  assert.equal(result.messages.length,402);assert.equal(result.state.model,undefined)
  assert.equal(fs.readFileSync(file,'utf8'),raw)
  assert.equal(archive.messages.length,2)
  const other=create('其他')
  api.scopeUpdate({scope:'project',projectId:other,patch:{fontSize:22}})
  api.projectEdit({action:'edit',projectId:game,name:'改名',parentId:other})
  api.scopeUpdate({scope:'project',projectId:game,patch:{fontSize:null}})
  assert.deepEqual(api.scopeGet({id:a.id}).projectPath.slice(0,2),['其他','改名'])
  assert.equal(api.scopeGet({id:a.id}).config.fontSize,22)
})
