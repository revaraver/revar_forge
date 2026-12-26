'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const path=require('node:path')
const fs=require('node:fs')
const vm=require('node:vm')
const {spawnSync}=require('node:child_process')
const {createHash}=require('node:crypto')
const {swap,pending}=require('./sync-shell.cjs')
const {argument,redirectStartup,consumeRequest,shouldRelaunchNormal,temporaryElevation}=require('../../backend/launch-permission.cjs')
const enabled=()=>false

function fixture(t){
  const dataDir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'forge permissions '))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const runtime={dataDir,storage:path.resolve('便携 Forge')}
  const proc={env:{},platform:'win32',execPath:path.resolve('revar_forge.exe')}
  const save=administrator=>fs.writeFileSync(path.join(dataDir,'desktop-options.json'),JSON.stringify({administrator}))
  return {runtime,proc,save}
}

test('仅系统明确关闭 UAC 才跳过切换，静默提权、查询失败和未知值保留原流程',()=>{
  const load=vm.compileFunction(fs.readFileSync(require.resolve('../../backend/launch-permission.cjs'),'utf8'),['require','process','module'])
  for(const [status,stdout,off] of [[0,'  EnableLUA    REG_DWORD    0x0\r\n',true],[0,'EnableLUA REG_DWORD 0x1',false],
    [0,'ConsentPromptBehaviorAdmin REG_DWORD 0x0',false],[1,'EnableLUA REG_DWORD 0x0',false],[0,'',false],[0,'EnableLUA REG_DWORD 0x01',false]]){
    const mod={}
    load(name=>name==='node:child_process'?{spawnSync:()=>({status,stdout})}:require(name),{platform:'win32',env:{SystemRoot:path.resolve('Windows')}},mod)
    assert.equal(mod.exports.uacDisabled(),off,stdout)
    assert.equal(mod.exports.shouldRelaunchNormal(false,undefined,()=>true),!off)
    assert.equal(mod.exports.temporaryElevation(undefined,()=>false),!off)
  }
})

test('UAC 关闭时普通、管理员及旧进程重启请求均沿用现有权限，不触发兜底或修改偏好',t=>{
  const {runtime,proc,save}=fixture(t)
  const disabled=()=>true,unexpected=()=>assert.fail('不应发起权限检查或切换')
  for(const admin of [false,true]){
    save(admin)
    for(const request of [undefined,'normal','administrator']){
      assert.equal(redirectStartup(runtime,request,{proc,disabled,check:unexpected,elevate:unexpected}),false)
      assert.equal(proc.forgeShellFallback,undefined)
    }
    assert.equal(shouldRelaunchNormal(admin,disabled,unexpected),false)
    assert.equal(temporaryElevation(disabled,unexpected),false)
    assert.deepEqual(fs.readdirSync(runtime.dataDir),['desktop-options.json'])
    assert.equal(JSON.parse(fs.readFileSync(path.join(runtime.dataDir,'desktop-options.json'))).administrator,admin)
  }
})

test('UAC 开启时只为需要降权的完整重启交给资源管理器',()=>{
  assert.equal(shouldRelaunchNormal(true,enabled,()=>true),false)
  assert.equal(shouldRelaunchNormal(false,enabled,()=>true),true)
  assert.equal(shouldRelaunchNormal(false,enabled,()=>false),false)
  assert.equal(temporaryElevation(enabled,()=>true),false)
})

test('仅显式开启且当前没有管理员权限时转交，右键管理员和更新进程保留原 PID',t=>{
  const {runtime,proc,save}=fixture(t)
  const calls=[]
  const launch=(admin=false)=>redirectStartup(runtime,undefined,{proc,disabled:enabled,check:()=>{calls.push('check');return admin},elevate:(...args)=>calls.push(args)})
  for(const value of [undefined,null,'true',false,1]){
    save(value)
    assert.equal(launch(),false)
  }
  save(true)
  proc.env.FORGE_UPDATE_TOKEN='original'
  proc.argv=[proc.execPath,argument('normal',runtime.storage)]
  assert.equal(consumeRequest(proc),undefined)
  assert.equal(proc.env.FORGE_PRIVATE_ROOT,undefined)
  assert.equal(launch(),false)
  assert.equal(proc.env.FORGE_UPDATE_TOKEN,'original')
  delete proc.env.FORGE_UPDATE_TOKEN
  assert.equal(launch(true),false)
  assert.equal(launch(),true)
  assert.deepEqual(calls,['check','check',[proc.execPath,runtime.storage]])
})

test('更新成功时沿用发起安装的权限，不因更改下次启动设置而再次切换',t=>{
  const {runtime,proc,save}=fixture(t)
  proc.env.FORGE_UPDATE_TOKEN='f27509db-8a78-4567-874d-583296ea3ff0'
  for(const administrator of [true,false]){
    save(!administrator)
    assert.equal(redirectStartup(runtime,undefined,{proc,check:()=>administrator,elevate:()=>assert.fail('不应再次申请权限')}),false)
    assert.equal(proc.forgeShellFallback,undefined)
  }
})

test('拒绝授权或交接权限不符时只尝试一次，保留桌面和诊断信息',t=>{
  const {runtime,proc,save}=fixture(t)
  save(true)
  let attempts=0
  const elevate=()=>{attempts++;throw Error('已取消')}
  assert.equal(redirectStartup(runtime,undefined,{proc,disabled:enabled,check:()=>false,elevate}),false)
  assert.match(proc.forgeShellFallback.reason,/已取消/)
  for(const level of ['administrator','normal']){
    delete proc.forgeShellFallback
    proc.argv=[proc.execPath,argument(level,runtime.storage),'--other']
    const request=consumeRequest(proc)
    assert.equal(proc.env.FORGE_PRIVATE_ROOT,runtime.storage)
    assert.deepEqual(proc.argv,[proc.execPath,'--other'])
    assert.equal(redirectStartup(runtime,request,{proc,disabled:enabled,check:()=>level==='normal',elevate}),false)
    assert.equal(proc.forgeShellFallback.permission,true)
    assert.equal(fs.readFileSync(proc.forgeShellFallback.log,'utf8'),proc.forgeShellFallback.reason)
  }
  assert.equal(attempts,1)
})

test('正常和更新启动直接进入桌面，保留原更新令牌，不再请求二次提权',()=>{
  const run=vm.compileFunction(fs.readFileSync(require.resolve('./launch.cjs'),'utf8'),['require','process','__dirname'])
  const root=path.resolve('便携 Forge')
  for(const token of [undefined,'f27509db-8a78-4567-874d-583296ea3ff0']){
    const events=[],env={FORGE_UPDATE_TOKEN:token}
    const proc={env,argv:[],platform:'win32',chdir:dir=>events.push(dir)}
    run(name=>{
      if(name==='node:path')return path
      if(name===path.join(root,'backend/launch-permission.cjs'))return {
        consumeRequest:()=>consumeRequest(proc),redirectStartup:(runtime,request)=>redirectStartup(runtime,request,{proc,check:()=>assert.fail('unexpected permission check'),elevate:()=>assert.fail('unexpected elevation')})
      }
      if(name===path.join(root,'backend/locations.cjs'))return {work:'workspace',dataDir:root}
      assert.equal(name,path.join(root,'desktop.cjs'))
      events.push('desktop')
    },proc,path.join(root,'resources/app'))
    assert.deepEqual(events,['workspace','desktop'])
    assert.equal(env.FORGE_UPDATE_TOKEN,token)
  }
})

test('旧独立版只切换通过完整性检查的待安装文件，失败保留旧文件',{skip:process.platform!=='win32'},t=>{
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'forge-shell-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const exe=path.join(dir,'revar_forge.exe'),next=exe+'.pending'
  fs.writeFileSync(exe,'old');fs.writeFileSync(next,'new')
  const script=`function Start-ForgeDesktop($FilePath,$WorkingDirectory,$backup){
    [IO.File]::WriteAllText($FilePath+'.previous-'+$env:FORGE_SHELL_HASH+'.ready','')
    $child=New-Object PSObject
    Add-Member -InputObject $child -MemberType ScriptMethod -Name WaitForExit -Value {param($ms) return $false}
    return $child
  }\n`+swap
  for(const valid of [false,true]){
    const hash=createHash('sha256').update(valid?'new':'other').digest('hex')
    const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,encoding:'utf8',env:{...process.env,FORGE_SHELL_PID:'2147483647',FORGE_SHELL_HASH:hash,FORGE_SHELL_DIR:dir}})
    assert.equal(result.status,valid?0:1,fs.existsSync(path.join(dir,'startup-error.log'))?fs.readFileSync(path.join(dir,'startup-error.log'),'utf8'):result.stderr)
    assert.equal(result.stdout.includes('FORGE_SHELL_STARTED'),valid)
    assert.equal(fs.readFileSync(exe,'utf8'),valid?'new':'old')
    assert.equal(fs.existsSync(next),!valid)
  }
})

test('脱离父进程退出后仍能完成待安装可执行文件切换',{skip:process.platform!=='win32'},async t=>{
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'forge-shell-detached-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100}))
  fs.mkdirSync(path.join(dir,'runtime/node'),{recursive:true})
  fs.mkdirSync(path.join(dir,'resources/app'),{recursive:true})
  fs.copyFileSync(process.execPath,path.join(dir,'runtime/node/node.exe'))
  const exe=path.join(dir,'revar_forge.exe'),next=exe+'.pending',done=path.join(dir,'launched.txt')
  fs.writeFileSync(exe,'old')
  fs.copyFileSync(process.execPath,next)
  const digest=createHash('sha256')
  for await(const chunk of fs.createReadStream(next))digest.update(chunk)
  const hash=digest.digest('hex')
  // Keep the real child alive through the startup check, without invoking ShellExecute or UAC.
  fs.writeFileSync(path.join(dir,'child.cjs'),`'use strict'
    const fs=require('node:fs'),parent=Number(process.argv[2]),deadline=Date.now()+15000
    fs.writeFileSync(process.execPath+'.previous-'+process.env.FORGE_SHELL_HASH+'.ready','')
    const timer=setInterval(()=>{
      if(Date.now()>=deadline)process.exit(1)
      try{process.kill(parent,0)}catch(error){
        if(error.code!=='ESRCH')throw error
        clearInterval(timer)
        fs.writeFileSync('launched.tmp',process.execPath)
        fs.renameSync('launched.tmp','launched.txt')
      }
    },50)
  `)
  const script=`function Start-ForgeDesktop($FilePath,$WorkingDirectory,$backup){
    $info=New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName=$FilePath
    $info.WorkingDirectory=$WorkingDirectory
    $info.Arguments="child.cjs $PID"
    $info.UseShellExecute=$false
    $info.CreateNoWindow=$true
    return [System.Diagnostics.Process]::Start($info)
  }\n`+swap
  const entry=path.join(dir,'resources/app/test-entry.cjs')
  fs.writeFileSync(entry,`'use strict'
    const Module=require('node:module'),orig=Module._load
    Module._load=(req,parent,isMain)=>req==='electron'?{app:{isPackaged:true,exit:c=>process.exit(c)}}:orig(req,parent,isMain)
    process.type='browser'
    function resume(){process.stdout.write('fallback')}
    const permission=require(${JSON.stringify(require.resolve('../../backend/launch-permission.cjs'))})
    if(!(${pending.toString()})(${JSON.stringify(hash)},${JSON.stringify(script)},resume,permission))process.stdout.write('desktop')
  `)
  const env={...process.env};delete env.FORGE_PRIVATE_ROOT;delete env.FORGE_UPDATE_TOKEN
  const launch=()=>spawnSync(process.execPath,[entry],{windowsHide:true,encoding:'utf8',env,timeout:10000})
  const parent=launch()
  assert.equal(parent.status,0,parent.stderr)
  assert.equal(parent.stdout,'')
  const deadline=Date.now()+20000
  while(!fs.existsSync(done)){
    if(Date.now()>=deadline)assert.fail(fs.existsSync(path.join(dir,'startup-error.log'))?fs.readFileSync(path.join(dir,'startup-error.log'),'utf8'):'Timed out waiting for detached swap')
    await new Promise(r=>setTimeout(r,100))
  }
  assert.equal(fs.readFileSync(done,'utf8'),exe)
  assert.equal(fs.existsSync(next),false)
  const restart=launch()
  assert.equal(restart.status,0,restart.stderr)
  assert.equal(restart.stdout,'desktop')
  assert.equal(fs.statSync(exe).size,fs.statSync(process.execPath).size)
})
