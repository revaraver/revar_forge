'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const {pathToFileURL}=require('node:url')
const {destination,copier,application,plugins,runtimeFile}=require('./release.cjs')
const {generate,template}=require('./adapter.cjs')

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

test('仅复制受管插件入口和清单中的迁移资源，拒绝经目录联接读取私有文件',t=>{
  const root=fixture(t),stage=path.join(root,'stage'),copy=copier(root,stage)
  const plugin='plugins/desktop-context/',migration='plugins/migrated-omp/'
  const panel=plugin+'sidecars/context/sidecar.json'
  put(root,plugin+'plugin.json','{"name":"desktop-context"}')
  const memo='plugins/conversation-memo/'
  put(root,memo+'plugin.json','{"name":"conversation-memo"}')
  put(root,memo+'sidecars/memo_panel/sidecar.json','{"name":"memo_panel"}')
  put(root,memo+'index.cjs','module.exports = {}')
  put(root,memo+'archive.cjs','module.exports = {}')
  put(root,panel,'{"name":"context"}')
  put(root,migration+'resources.json',JSON.stringify({extensions:['enabled.ts'],optInExtensions:[],files:[]}))
  put(root,migration+'extensions/enabled.ts','export default 1')
  const privateFiles=[plugin+'node_modules/private/index.js',plugin+'.env',plugin+'sidecars/context/local.json',
    'plugins/unmanaged/plugin.json',migration+'extensions/personal.ts']
  for(const file of privateFiles)put(root,file,'local')
  plugins(root,copy,true)
  assert.equal(fs.readFileSync(path.join(stage,panel),'utf8'),'{"name":"context"}')
  for(const dir of [memo,plugin]){
    assert.equal(JSON.parse(fs.readFileSync(path.join(stage,dir,'plugin.json'),'utf8')).name,path.basename(dir))
  }
  assert.deepEqual(fs.readdirSync(stage),['plugins'])
  assert.throws(()=>copy(panel,'sidecars/context/sidecar.json'),/插件发布路径错误/)
  assert.equal(fs.readFileSync(path.join(stage,migration,'extensions/enabled.ts'),'utf8'),'export default 1')
  for(const file of privateFiles)assert.equal(fs.existsSync(path.join(stage,file)),false,file)
  const folder=path.dirname(path.join(root,panel)),privateFolder=path.join(root,'private')
  fs.renameSync(folder,privateFolder)
  fs.symlinkSync(privateFolder,folder,'junction')
  assert.throws(()=>plugins(root,copy,true),/不能发布链接/)
})

test('开发包逐项选用本地 ComfyUI 预设，发布包和无本地文件的同步只使用公开 JSON',t=>{
  const root=fixture(t),dev=path.join(root,'development'),release=path.join(root,'public')
  const plugin='plugins/local-comfyui',templates=path.join(plugin,'templates'),migration='plugins/migrated-omp/'
  fs.cpSync(path.resolve(__dirname,'../..',plugin),path.join(root,plugin),{
    recursive:true,filter:file=>!file.endsWith('.local')&&path.basename(file)!=='node_modules'
  })
  put(root,migration+'resources.json',JSON.stringify({extensions:[],optInExtensions:[],files:[]}))
  put(root,migration+'settings-zh-dict.json','{}')
  for(const dir of ['extensions','opt-in-extensions'])fs.mkdirSync(path.join(root,migration,dir))
  const develop=(from,to=from,filter)=>{
    const source=path.join(root,from),target=path.join(dev,to)
    fs.mkdirSync(path.dirname(target),{recursive:true})
    fs.cpSync(source,target,{recursive:true,filter})
  }
  const read=(stage,file)=>fs.readFileSync(path.join(stage,templates,file),'utf8')
  const presets=['styles','voices'],local='{"private":true}\n'
  const publicInput=path.resolve(__dirname,'../..')
  const original=presets.map(name=>fs.readFileSync(path.join(publicInput,plugin,'templates',name+'.json'),'utf8'))
  const check=(stage,expected)=>{
    assert.deepEqual(presets.map(name=>read(stage,name+'.json')),expected)
    assert.deepEqual(fs.readdirSync(path.join(stage,templates)).filter(file=>file.endsWith('.local')),[])
  }
  for(const name of presets)put(root,path.join(templates,name+'.local'),local)
  plugins(root,develop,false)
  check(dev,[local,local])
  const copyPublic=()=>copier(root,release)
  plugins(root,copyPublic(),true)
  check(release,original)
  assert.equal(fs.existsSync(path.join(release,'plugin.json')),false)
  for(const file of ['native','native.mjs','sidecars/comfy.local'])assert.equal(fs.existsSync(path.join(release,plugin,file)),false,file)
  for(const [stage,source] of [[dev,'native-bridge.mjs'],[release,'native-release.mjs']]){
    assert.deepEqual(fs.readFileSync(path.join(stage,plugin,'native-bridge.mjs')),fs.readFileSync(path.join(root,plugin,source)))
  }
  fs.unlinkSync(path.join(root,templates,'styles.local'))
  plugins(root,develop,false)
  check(dev,[original[0],local])
  fs.unlinkSync(path.join(root,templates,'voices.local'))
  plugins(root,develop,false)
  check(dev,original)
  plugins(root,copyPublic(),true)
  check(release,original)
})

test('开发包只合并显式技能名，移除清单后清空，发布包不读取本地清单或携带技能',t=>{
  const root=fixture(t),dev=path.join(root,'development'),release=path.join(root,'public')
  const dir='plugins/migrated-omp/',file=dir+'resources.json',local=dir+'skills.local'
  const manifest={extensions:['default.ts'],optInExtensions:['manual.ts'],protectedExtensions:[],
    files:['settings-zh-dict.json'],skills:['fixture-stale']}
  const names=['fixture-one','fixture-two']
  put(root,'package.json','{}')
  put(root,'backend/example.cjs','module.exports={}\n')
  put(root,file,JSON.stringify(manifest))
  put(root,dir+'extensions/default.ts','export default 1')
  put(root,dir+'opt-in-extensions/manual.ts','export default 2')
  put(root,dir+'settings-zh-dict.json','{}')
  put(root,dir+'skills/fixture-one/SKILL.md','fixture body')
  put(root,local,JSON.stringify(names))
  fs.mkdirSync(dev)
  fs.mkdirSync(release)
  const develop=(from,to=from,filter)=>fs.cpSync(path.join(root,from),path.join(dev,to),{recursive:true,filter})
  const check=(stage,skills)=>{
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stage,file),'utf8')),{...manifest,skills})
    assert.equal(fs.existsSync(path.join(stage,local)),false)
    assert.equal(fs.existsSync(path.join(stage,dir,'skills')),false)
    assert.equal(fs.readFileSync(path.join(stage,dir,'opt-in-extensions/manual.ts'),'utf8'),'export default 2')
  }
  application(root,dev,develop,false)
  plugins(root,develop,false)
  check(dev,names)
  put(root,local,'invalid JSON')
  const publish=copier(root,release)
  application(root,release,publish,true)
  plugins(root,publish,true)
  check(release,[])
  fs.unlinkSync(path.join(root,local))
  application(root,dev,develop,false)
  check(dev,[])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,file),'utf8')),manifest)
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

test('Magpie 按解压后的目录定位配置，兼容自定义私有目录，保护已有文件',async t=>{
  const root=fixture(t),base=path.join(root,'用户目录','revar_forge')
  put(base,'resources/forge.agent.mjs.in',template())
  const custom=path.join(root,"Forge user's data")
  for(const storage of [undefined,custom]){
    const dir=storage??path.join(root,'用户目录','revar_forge-data')
    const file=generate(base,storage)
    const {agent}=await import(pathToFileURL(file).href)
    const expected=path.join(dir,'home','.omp','agent').split(path.sep).join('/')
    assert.equal(agent.config,expected+'/models.yml')
    assert.equal(agent.startup.config,expected+'/config.yml')
    assert.equal(generate(base,storage),path.join(dir,'forge.agent.mjs'))
    fs.writeFileSync(file,'user configuration')
    assert.throws(()=>generate(base,storage),/保留现有适配器/)
    assert.equal(fs.readFileSync(file,'utf8'),'user configuration')
  }
  assert.throws(()=>generate(base,path.join(base,'data')),/程序包之外/)
  assert.throws(()=>generate(base,'relative'),/绝对路径/)
})
