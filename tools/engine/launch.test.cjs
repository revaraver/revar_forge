'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const path=require('node:path')
const fs=require('node:fs')
const vm=require('node:vm')
const {spawnSync}=require('node:child_process')
const {createHash}=require('node:crypto')
const {swap,pending}=require('./sync-shell.cjs')

test('正常和更新启动直接进入桌面，保留原更新令牌，不再请求二次提权',()=>{
  const run=vm.compileFunction(fs.readFileSync(require.resolve('./launch.cjs'),'utf8'),['require','process','__dirname'])
  const root=path.resolve('便携 Forge')
  for(const token of [undefined,'f27509db-8a78-4567-874d-583296ea3ff0']){
    const events=[],env={FORGE_UPDATE_TOKEN:token}
    run(name=>{
      if(name==='node:path')return path
      if(name===path.join(root,'backend/locations.cjs'))return {work:'workspace'}
      assert.equal(name,path.join(root,'desktop.cjs'))
      events.push('desktop')
    },{env,chdir:dir=>events.push(dir)},path.join(root,'resources/app'))
    assert.deepEqual(events,['workspace','desktop'])
    assert.equal(env.FORGE_UPDATE_TOKEN,token)
  }
})

test('旧独立版只切换通过完整性检查的待安装文件，失败保留旧文件',{skip:process.platform!=='win32'},t=>{
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'forge-shell-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const exe=path.join(dir,'revar_forge.exe'),next=exe+'.pending'
  fs.writeFileSync(exe,'old');fs.writeFileSync(next,'new')
  const script=`function Start-Process($FilePath,$WorkingDirectory,$Verb,[switch]$PassThru){
    if($Verb -ne 'RunAs' -or !$PassThru){throw 'Missing RunAs or PassThru'}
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
  const script=`function Start-Process($FilePath,$WorkingDirectory,$Verb,[switch]$PassThru){
    if($Verb -ne 'RunAs' -or !$PassThru){throw 'Missing RunAs or PassThru'}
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
    if(!(${pending.toString()})(${JSON.stringify(hash)},${JSON.stringify(script)},resume))process.stdout.write('desktop')
  `)
  const env={...process.env};delete env.FORGE_PRIVATE_ROOT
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
