'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const path=require('node:path').win32
const vm=require('node:vm')
const source=require('node:fs').readFileSync(require.resolve('./launch.cjs'),'utf8')
const run=vm.compileFunction(source,['require','process','__dirname','console'])
const root='D:\\便携 Forge\\app',exe=path.join(root,'revar_forge.exe'),cwd="D:\\用户 & '项目'"
const profile=path.resolve(root,'../revar_forge-data')

// Supply only in-memory modules. This never starts Electron or the RunAs helper.
function launch({status=0,args=[],env={},platform='win32',type='browser',isPackaged=true}={}){
  const events=[],requests=[]
  const proc={platform,type,execPath:exe,argv:[exe,...args],cwd:()=>cwd,chdir:dir=>events.push(dir),
    env:{SystemRoot:'C:\\Windows',...env}}
  function load(name){
    switch(name){
      case 'electron':return {app:{isPackaged,exit:code=>events.push(code)}}
      case 'node:path':return path
      case 'node:child_process':return {spawnSync(file,argv,options){
        requests.push({file,argv,options});events.push('check');return {status}
      }}
      case 'node:fs':return {writeFileSync:()=>events.push('error')}
      case path.join(root,'backend/locations.cjs'):events.push('backend');return {work:'workspace'}
      case path.join(root,'desktop.cjs'):events.push('desktop');return
      default:throw Error(name)
    }
  }
  run(load,proc,path.join(root,'resources/app'),{error(){}})
  return {events,requests,env:proc.env}
}

const normal=['backend','workspace','desktop']
test('管理员直接启动，交接、取消或失败时原进程不加载用户数据',()=>{
  assert.deepEqual(launch().events,['check',...normal])
  assert.deepEqual(launch({status:10}).events,['check',0])
  assert.deepEqual(launch({status:11}).events,['check',1])
  const again=launch({status:12,args:['--forge-uac-relaunch']})
  assert.deepEqual(again.events,['check','error',1])
  assert.equal(again.requests[0].options.input,'')
  assert.deepEqual(launch({args:['--forge-uac-relaunch']}).events,['check',...normal])
})

test('RunAs 按 Windows 规则保留工作目录及普通参数，隔离脚本、危险开关和环境变量',()=>{
  const args=['--disable-gpu','--inspect=9000','--remote-debugging-port=9001','/load-extension=bad','--js-flags=bad',
    'D:\\中文 目录\\','a"b','$(whoami) & x','']
  const {requests}=launch({status:10,args,env:{FORGE_PRIVATE_ROOT:profile,NODE_OPTIONS:'bad',PSModulePath:'bad',Path:'bad'}})
  const [{file,argv,options}]=requests
  assert.equal(file,'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.deepEqual(argv,launch().requests[0].argv)
  assert.equal(options.windowsHide,true)
  assert.deepEqual(options.env,{SystemRoot:'C:\\Windows',windir:'C:\\Windows',Path:'C:\\Windows\\System32'})
  assert.deepEqual(JSON.parse(Buffer.from(options.input,'base64')),{exe,cwd,
    args:String.raw`"--forge-uac-relaunch" "--disable-gpu" "D:\中文 目录\\" "a\"b" "$(whoami) & x" ""`})
})

test('更新确认沿用 helper 指定的 PID 和令牌，后续普通启动恢复检查',()=>{
  const token='f27509db-8a78-4567-874d-583296ea3ff0'
  const update=launch({env:{FORGE_UPDATE_TOKEN:token,FORGE_PRIVATE_ROOT:profile}})
  assert.deepEqual(update.events,normal)
  assert.equal(update.env.FORGE_UPDATE_TOKEN,token)
  assert.deepEqual(launch({env:{FORGE_PRIVATE_ROOT:profile}}).events,['check',...normal])
})

test('不提升开发、子进程、命令行或隔离测试',()=>{
  for(const options of [{platform:'linux'},{type:'renderer'},{isPackaged:false},{env:{ELECTRON_RUN_AS_NODE:'1'}},
    {args:['--type=utility']},{args:['--headless=new']},{args:['--offscreen']},{env:{FORGE_PRIVATE_ROOT:'D:\\isolated'}}]){
    assert.deepEqual(launch(options).events,normal)
  }
})
