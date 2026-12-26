'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const {destination,replaceRelease,copier,application,checkProgram,runtimeFile}=require('./release.cjs')
const {generate}=require('./adapter.cjs')

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forge-release-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  return root
}
function put(root,name,text) {
  const file=path.join(root,name)
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,text)
}

test('发布拒绝混入同步参数及指向现有安装的目录联接',t=>{
  const root=fixture(t),live=path.join(root,'live'),args=['--release']
  for(const mode of ['--sync','--test-ui','--candidate'])assert.throws(()=>destination(root,[...args,mode]),/单独/)
  fs.mkdirSync(live)
  const parent=path.join(root,'.forge-runtime-release')
  fs.symlinkSync(live,parent,'junction')
  assert.throws(()=>destination(root,args),/目录联接/)
  fs.unlinkSync(parent)
  const output=destination(root,args)
  assert.equal(output,path.join(parent,'revar_forge'))
  fs.symlinkSync(live,output,'junction')
  assert.throws(()=>destination(root,args),/目录联接/)
})

function releaseStage(root,revision){
  const stage=fs.mkdtempSync(path.join(root,'.forge-runtime-stage-'))
  put(stage,'.forge-standalone',revision+'\n')
  put(stage,'package.json',JSON.stringify({name:'revar_forge',forgeChannel:'release'}))
  put(stage,'runtime/engine',revision)
  put(stage,'runtime/lock.json',JSON.stringify({revision,managedRoots:fs.readdirSync(stage).sort()}))
  return stage
}

test('发布成功只清理本次换下的完整发布包，保留既有暂存目录和日常安装',t=>{
  const root=fixture(t),output=destination(root,['--release'])
  const first=releaseStage(root,'first'),old=first+'-previous',live=path.join(root,'revar_forge')
  for(const dir of [old,live])put(dir,'user.txt','keep')
  replaceRelease(root,first)
  const stage=releaseStage(root,'second')
  replaceRelease(root,stage)
  assert.equal(fs.readFileSync(path.join(output,'runtime/engine'),'utf8'),'second')
  assert.equal(fs.existsSync(stage+'-previous'),false)
  for(const dir of [old,live])assert.equal(fs.readFileSync(path.join(dir,'user.txt'),'utf8'),'keep')
})

test('新包切换失败恢复原发布目录，不把暂存目录联接当成新包',t=>{
  const root=fixture(t),output=destination(root,['--release']),live=path.join(root,'live')
  replaceRelease(root,releaseStage(root,'old'))
  put(live,'user.txt','keep')
  const stage=path.join(root,'.forge-runtime-stage-abcdef')
  fs.symlinkSync(live,stage,'junction')
  assert.throws(()=>replaceRelease(root,stage),/链接/)
  assert.equal(fs.readFileSync(path.join(output,'runtime/engine'),'utf8'),'old')
  assert.equal(fs.existsSync(stage+'-previous'),false)
  assert.equal(fs.readFileSync(path.join(live,'user.txt'),'utf8'),'keep')
})

test('旧包有自留内容、未知标记、异常清单或链接时仍完成切换并保留旧目录',t=>{
  const root=fixture(t),output=destination(root,['--release']),live=path.join(root,'live')
  put(live,'user.txt','keep')
  replaceRelease(root,releaseStage(root,'old'))
  for(const change of [
    dir=>put(dir,'user.txt','keep'),
    dir=>put(dir,'package.json','{"name":"other","forgeChannel":"release"}'),
    dir=>put(dir,'package.json','{"name":"revar_forge"}'),
    dir=>put(dir,'.forge-standalone','other'),
    dir=>put(dir,'runtime/lock.json','{'),
    dir=>fs.symlinkSync(live,path.join(dir,'runtime','linked'),'junction'),
    dir=>fs.linkSync(path.join(live,'user.txt'),path.join(dir,'runtime','linked.txt'))
  ]){
    change(output)
    const stage=releaseStage(root,'new'),previous=stage+'-previous'
    replaceRelease(root,stage)
    assert.equal(fs.readFileSync(path.join(output,'runtime/engine'),'utf8'),'new')
    assert.ok(fs.existsSync(path.join(previous,'runtime/engine')))
    assert.equal(fs.readFileSync(path.join(live,'user.txt'),'utf8'),'keep')
  }
})

test('只有公开包参与版本更新，包中提供客户端及更新模块并排除测试和备份',t=>{
  const root=fixture(t),stage=path.join(root,'stage')
  fs.mkdirSync(stage)
  put(root,'package.json',JSON.stringify({name:'example',version:'1.0.0'}))
  put(root,'plugins/migrated-omp/resources.json','{"skills":[]}')
  const runtime=['client-update.cjs','update-server.cjs','update-win32-helper.cjs']
  const local=['client-update.test.cjs','update-server.test.cjs','update-smoke.cjs','update-server.bak.cjs','private_notes.cjs']
  for(const file of [...runtime,...local])put(root,'backend/'+file,file)
  const channel=()=>JSON.parse(fs.readFileSync(path.join(stage,'package.json'),'utf8')).forgeChannel
  const copy=copier(root,stage)
  application(root,stage,copy,true)
  assert.equal(channel(),'release')
  for(const file of runtime)assert.equal(fs.readFileSync(path.join(stage,'backend',file),'utf8'),file)
  for(const file of local)assert.equal(fs.existsSync(path.join(stage,'backend',file)),false,file)
  application(root,stage,copy,false)
  assert.equal(channel(),undefined)
})

test('本机插件、扩展、预设和 Magpie 模板无法通过程序包分发',t=>{
  const root=fixture(t),stage=path.join(root,'stage'),copy=copier(root,stage)
  put(root,'package.json','{}')
  put(root,'backend/example.cjs','module.exports={}\n')
  const files=['plugins/local-comfyui/plugin.json','plugins/migrated-omp/resources.json','plugins/custom/template.local',
    'resources/forge.agent.mjs.in','resources/magpie/example/index.mjs','forge.agent.mjs']
  for(const file of files)put(root,file,'private')
  for(const release of [true,false]){
    fs.mkdirSync(stage,{recursive:true})
    application(root,stage,copy,release)
    assert.deepEqual(fs.readdirSync(stage).sort(),['backend','package.json'])
  }
  checkProgram(stage)
  fs.mkdirSync(path.join(stage,'plugins'))
  assert.throws(()=>checkProgram(stage),/不能包含插件/)
  for(const file of files){
    assert.throws(()=>copy(file,'backend/other.cjs'),/不能包含插件/)
    assert.throws(()=>copy('backend/example.cjs',file),/不能包含插件/)
    const bad=fixture(t)
    put(bad,file,'private')
    assert.throws(()=>checkProgram(bad),/不能包含插件/)
  }
  fs.renameSync(path.join(root,'backend'),path.join(root,'private'))
  fs.symlinkSync(path.join(root,'private'),path.join(root,'backend'),'junction')
  assert.throws(()=>copy('backend/example.cjs'),/不能发布链接/)
})

test('发布依赖可以独立读取 YAML 1.1 文件并无损修改默认配置',t=>{
   const stage=fixture(t),dir='node_modules/yaml'
   copier(path.resolve(__dirname,'../..'),stage)(dir,dir,rel=>runtimeFile('yaml',rel))
   const yaml=require(path.join(stage,dir))
   assert.equal(yaml.parse('enabled: yes',{version:'1.1'}).enabled,true)
   const doc=yaml.parseDocument('# 保留注释\ncompaction:\n  enabled: true\n')
   doc.setIn(['compaction','thresholdPercent'],72)
   assert.match(doc.toString(),/^# 保留注释/)
   assert.deepEqual(yaml.parse(doc.toString()).compaction,{enabled:true,thresholdPercent:72})
 })
 
test('Windows 终端同时支持预编译和本地编译产物，不携带其它平台或编译记录',t=>{
  const root=fixture(t),stage=path.join(root,'stage')
  const runtime=['lib/windowsPtyAgent.js','prebuilds/win32-x64/conpty/OpenConsole.exe','build/Release/conpty.node']
  const local=['build/config.gypi','build/Release/obj.target/pty.obj','build/Release/pty.pdb','prebuilds/linux-x64/pty.node',
    'lib/windowsPtyAgent.test.js','lib/node_modules/private/index.js']
  for(const file of [...runtime,...local])put(root,'pty/'+file,file)
  copier(root,stage)('pty','pty',rel=>runtimeFile('node-pty',rel))
  for(const file of runtime)assert.equal(fs.readFileSync(path.join(stage,'pty',file),'utf8'),file)
  for(const file of local)assert.equal(fs.existsSync(path.join(stage,'pty',file)),false,file)
})

test('适配器生成工具仅使用明确提供的本地模板，保留已有配置',t=>{
  const root=fixture(t),storage=path.join(root,'用户数据'),source=path.join(root,'source.mjs')
  put(root,'source.mjs',"export default '__FORGE_AGENT_DIR__'")
  const file=generate(source,storage)
  assert.equal(fs.readFileSync(file,'utf8'),'export default '+JSON.stringify(path.join(storage,'home/.omp/agent').split(path.sep).join('/')))
  fs.writeFileSync(file,'用户修改')
  assert.throws(()=>generate(source,storage),/保留现有/)
  assert.equal(fs.readFileSync(file,'utf8'),'用户修改')
})
