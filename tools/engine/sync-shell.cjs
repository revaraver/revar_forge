'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {createHash}=require('node:crypto')
const {executionLevel,requireAdministrator}=require('./elevation-manifest.cjs')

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
  if ([IO.File]::Exists($next)) {
    if ((Get-FileHash -LiteralPath $next -Algorithm SHA256).Hash -ne $env:FORGE_SHELL_HASH) { throw 'Unexpected staged executable' }
    $until=[DateTime]::UtcNow.AddSeconds(8)
    while ([IO.File]::Exists($next)) {
      try { [IO.File]::Replace($next,$exe,[NullString]::Value); break }
      catch [IO.IOException] { if ([DateTime]::UtcNow -ge $until) { throw }; Start-Sleep -Milliseconds 150 }
    }
  }
  Start-Process -FilePath $exe -WorkingDirectory $root -Verb RunAs
} catch {
  if ($_.Exception.GetBaseException().NativeErrorCode -ne 1223) { [IO.File]::WriteAllText([IO.Path]::Combine($root,'startup-error.log'),$_.Exception.Message) }
  exit 1
}`
function pending(hash,script){
  const path=require('node:path'),root=path.resolve(__dirname,'../..')
  if(!require('node:fs').existsSync(path.join(root,'revar_forge.exe.pending')))return false
  const {app}=require('electron')
  if(process.type!=='browser'||!app.isPackaged||process.env.FORGE_PRIVATE_ROOT&&path.relative(path.resolve(root,'../revar_forge-data'),process.env.FORGE_PRIVATE_ROOT))return false
  const powershell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe')
  const child=require('node:child_process').spawn(powershell,['-NoProfile','-NonInteractive','-Command',script],{
    env:{...process.env,FORGE_SHELL_PID:String(process.pid),FORGE_SHELL_DIR:root,FORGE_SHELL_HASH:hash},
    windowsHide:true,detached:true,stdio:'ignore'
  })
  child.once('error',()=>app.exit(1))
  child.once('spawn',()=>{child.unref();app.exit(0)})
  return true
}
function stageShell(output,stage){
  const current=path.join(output,'revar_forge.exe')
  if(executionLevel(current)==='requireAdministrator')return
  const target=path.join(stage,'revar_forge.exe.pending')
  fs.copyFileSync(current,target)
  requireAdministrator(target)
  const hash=createHash('sha256').update(fs.readFileSync(target)).digest('hex')
  const launch=path.join(stage,'resources/app/launch.cjs')
  const text=fs.readFileSync(launch,'utf8')
  fs.writeFileSync(launch,`'use strict'\nif((${pending.toString()})(${JSON.stringify(hash)},${JSON.stringify(swap)}))return\n${text}`)
  console.log('已准备原生管理员清单，桌面端退出后下次启动时切换')
}
module.exports={stageShell,swap}
