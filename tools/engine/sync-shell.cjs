'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {createHash}=require('node:crypto')
const {executionLevel,setExecutionLevel}=require('./elevation-manifest.cjs')
const {explorer}=require('../../backend/launch-permission.cjs')

// The old image already runs elevated. Only keep its token for an explicit
// preference. Explorer returns no child handle, so the new image reports its PID.
const startDesktop=String.raw`
function Start-ForgeDesktop($exe,$root,$backup) {
  if ($env:FORGE_SHELL_ADMIN -eq '1') {
    return Start-Process -FilePath $exe -WorkingDirectory $root -PassThru
  }
  ${explorer}
  $desktop.ShellExecute($exe,$env:FORGE_SHELL_ARG,$root,'open',1)
  $until=[DateTime]::UtcNow.AddSeconds(15)
  while (![IO.File]::Exists($backup+'.pid')) {
    if ([DateTime]::UtcNow -ge $until) { throw 'Explorer did not start desktop' }
    Start-Sleep -Milliseconds 100
  }
  return Get-Process -Id ([int][IO.File]::ReadAllText($backup+'.pid'))
}
`

// Only an existing development installation needs this one-time handoff. Never
// replace an image used by the running desktop, or wait for the daemon to exit.
const swap=String.raw`
$ErrorActionPreference='Stop'
$root=$env:FORGE_SHELL_DIR
$exe=[IO.Path]::Combine($root,'revar_forge.exe')
$next=$exe+'.pending'
try {
  $parent=Get-Process -Id ([int]$env:FORGE_SHELL_PID) -ErrorAction SilentlyContinue
  if ($parent -and !$parent.WaitForExit(15000)) { throw 'Desktop handoff timed out' }
  if (![IO.File]::Exists($next)) { throw 'Staged executable missing' }
  $backup=$exe+'.previous-'+$env:FORGE_SHELL_HASH
  foreach ($file in @($backup,($backup+'.ready'),($backup+'.pid'))) {
    if ([IO.FileInfo]::new($file).Attributes -ne -1) { throw 'Previous executable or handoff marker already exists' }
  }
  if ((Get-FileHash -LiteralPath $next -Algorithm SHA256).Hash -ne $env:FORGE_SHELL_HASH) { throw 'Unexpected staged executable' }
  $until=[DateTime]::UtcNow.AddSeconds(8)
  while ($true) {
    try { [IO.File]::Replace($next,$exe,$backup); break }
    catch [IO.IOException] { if ([DateTime]::UtcNow -ge $until) { throw }; Start-Sleep -Milliseconds 150 }
  }
  $child=Start-ForgeDesktop $exe $root $backup
  if (!$child) { throw 'New desktop did not start' }
  $until=[DateTime]::UtcNow.AddSeconds(45)
  while (![IO.File]::Exists($backup+'.ready')) {
    if ($child.WaitForExit(200)) { throw 'New desktop exited during startup' }
    if ([DateTime]::UtcNow -ge $until) { Write-Output 'FORGE_SHELL_BUSY'; exit 0 }
  }
  Write-Output 'FORGE_SHELL_STARTED'
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  [IO.File]::WriteAllText([IO.Path]::Combine($root,'startup-error.log'),$_.Exception.Message)
  exit 1
}`
function pending(hash,script,resume,permission){
  const fs=require('node:fs'),path=require('node:path'),root=path.resolve(__dirname,'../..')
  const exe=path.join(root,'revar_forge.exe'),attempt=exe+'.attempt-'+hash,log=path.join(root,'startup-error.log')
  const {app}=require('electron')
  const storage=path.resolve(root,'../revar_forge-data')
  if(process.type!=='browser'||!app.isPackaged||process.env.FORGE_UPDATE_TOKEN||process.env.FORGE_PRIVATE_ROOT&&path.relative(storage,process.env.FORGE_PRIVATE_ROOT))return false
  function fallback(reason){
    try{fs.writeFileSync(log,reason)}catch{}
    process.forgeShellFallback={reason,log}
    return false
  }
  // Claim before leaving the usable desktop. Even a killed helper must not loop.
  if(fs.existsSync(attempt)){
    const backup=exe+'.previous-'+hash
    if(fs.existsSync(backup)&&!fs.existsSync(exe+'.pending')){
      try{
        fs.writeFileSync(backup+'.pid.tmp',String(process.pid),{flag:'wx'})
        fs.renameSync(backup+'.pid.tmp',backup+'.pid')
      }catch(error){return fallback('无法确认新进程。'+error.message)}
      process.forgeShellReady=()=>{
        try{fs.writeFileSync(backup+'.ready','',{flag:'wx'})}catch{}
        delete process.forgeShellReady
      }
      return false
    }
    let reason='上次切换未完成，已跳过相同的更新文件。'
    try{reason=fs.readFileSync(attempt,'utf8').trim()||reason}catch{}
    process.forgeShellFallback={reason,log}
    return false
  }
  if(!fs.existsSync(exe+'.pending'))return false
  try{fs.writeFileSync(attempt,'',{flag:'wx'})}catch(error){return fallback('无法登记启动切换，已保留原程序。'+error.message)}
  // Windows PowerShell 5.1 ConsoleHost exits immediately with code 0 without running
  // -Command when spawned directly with DETACHED_PROCESS (detached:true), while a
  // non-detached child is terminated with Electron on app.exit(0). Bridge via Node.
  const node=path.join(root,'runtime/node/node.exe')
  const powershell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe')
  const env={...process.env,FORGE_SHELL_PID:String(process.pid),FORGE_SHELL_DIR:root,FORGE_SHELL_HASH:hash,FORGE_SHELL_PS:powershell,FORGE_SHELL_SCRIPT:script}
  env.FORGE_SHELL_ADMIN=permission.uacDisabled()||permission.wantsAdministrator(path.join(storage,'data'))?'1':'0'
  env.FORGE_SHELL_ARG=permission.argument('normal',storage)
  for(const key of Object.keys(env))if(/^(?:NODE_OPTIONS|NODE_PATH|NODE_CHANNEL_FD|ELECTRON_RUN_AS_NODE)$/i.test(key))delete env[key]
  function runner(){
    const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process')
    const {FORGE_SHELL_DIR:root,FORGE_SHELL_HASH:hash,FORGE_SHELL_PS:ps,FORGE_SHELL_SCRIPT:script}=process.env
    const exe=path.join(root,'revar_forge.exe'),backup=exe+'.previous-'+hash,attempt=exe+'.attempt-'+hash
    function report(reason){
      try{fs.writeFileSync(attempt,reason)}catch{}
      try{fs.writeFileSync(path.join(root,'startup-error.log'),reason)}catch{}
    }
    function identity(file){
      const stat=fs.lstatSync(file,{bigint:true})
      if(!stat.isFile()||stat.nlink!==1n)throw Error('启动程序不能是链接或特殊文件')
      return `${stat.dev}:${stat.ino}`
    }
    const original=identity(exe),staged=identity(exe+'.pending')
    async function restore(){
      // The failed child may have exited before Windows released its image.
      const until=performance.now()+8000
      for(;;){
        if(identity(backup)!==original||identity(exe)!==staged)throw Error('启动程序已变化，未覆盖')
        try{return fs.renameSync(backup,exe)}catch(error){
          if(!['EPERM','EBUSY','EACCES'].includes(error.code)||performance.now()>=until)throw error
          await require('node:timers/promises').setTimeout(150)
        }
      }
    }
    process.once('message',async()=>{
      process.disconnect()
      const r=cp.spawnSync(ps,['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']})
      if(r.status===0&&r.stdout?.trim()==='FORGE_SHELL_BUSY'){
        report('窗口尚未确认就绪，程序仍在运行，已保留原启动程序。')
        return
      }
      if(r.status===0&&r.stdout?.trim()==='FORGE_SHELL_STARTED'){
        try{fs.unlinkSync(attempt);fs.unlinkSync(backup);fs.unlinkSync(backup+'.ready');fs.rmSync(backup+'.pid',{force:true})}catch{}
        return
      }
      const replaced=!fs.existsSync(exe+'.pending')&&fs.existsSync(backup)
      const reason=(replaced?'新版启动失败。':'启动程序切换未完成。')+(r.error?.message||r.stderr?.trim().slice(0,400)||'未收到启动成功确认。')
      report(reason)
      if(replaced){
        try{await restore()}catch(error){report(reason+' 恢复失败，旧程序保留在 '+backup+'。'+error.message);return}
        try{fs.rmSync(backup+'.pid',{force:true})}catch{}
      }
      try{if(identity(exe)!==original)throw Error('启动程序已变化，已停止重启')}
      catch(error){report(reason+' '+error.message);return}
      for(const key of Object.keys(process.env))if(key.startsWith('FORGE_SHELL_'))delete process.env[key]
      const old=cp.spawn(exe,[],{cwd:root,windowsHide:true,detached:true,stdio:'ignore'})
      old.once('error',error=>report(reason+' 原程序启动失败。'+error.message))
      old.unref()
    })
    process.send('ready')
  }
  let child,settled=false,timer
  function failed(error){
    if(settled)return
    settled=true
    clearTimeout(timer)
    const reason='启动助手不可用。'+error.message
    try{fs.writeFileSync(attempt,reason)}catch{}
    fallback(reason)
    resume()
  }
  try{
    child=require('node:child_process').spawn(node,['-e',`(${runner.toString()})()`],{
      cwd:require('node:os').tmpdir(),env,windowsHide:true,detached:true,stdio:['ignore','ignore','ignore','ipc']
    })
  }catch(error){failed(error);return true}
  timer=setTimeout(()=>{failed(Error('等待启动助手超时'));child.kill()},10000)
  child.once('error',failed)
  child.once('exit',()=>failed(Error('启动助手意外退出')))
  child.once('message',()=>{
    if(settled)return
    child.send('go',error=>{
      if(error)return failed(error)
      if(settled)return
      settled=true
      clearTimeout(timer)
      child.unref();app.exit(0)
    })
  })
  return true
}
function stageShell(output,stage){
  const current=path.join(output,'revar_forge.exe')
  if(executionLevel(current)==='asInvoker')return
  const target=path.join(stage,'revar_forge.exe.pending')
  fs.copyFileSync(current,target)
  setExecutionLevel(target)
  const hash=createHash('sha256').update(fs.readFileSync(target)).digest('hex')
  const launch=path.join(stage,'resources/app/launch.cjs')
  const text=fs.readFileSync(launch,'utf8')
  fs.writeFileSync(launch,`'use strict'\nfunction desktop(){\n${text}\n}\nif(!(${pending.toString()})(${JSON.stringify(hash)},${JSON.stringify(startDesktop+swap)},desktop,require('../../backend/launch-permission.cjs')))desktop()\n`)
  console.log('已准备普通权限启动清单，桌面端退出后下次启动时切换')
}
module.exports={stageShell,swap,pending}
