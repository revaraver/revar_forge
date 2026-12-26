'use strict'
const path = require('node:path')
const root = path.resolve(__dirname,'../..')
const {app} = require('electron')

// This file ships alone. Check the token before activating the runtime, which
// creates the profile and installs extensions. Empty input means check only.
const retryFlag='--forge-uac-relaunch'
const elevate=String.raw`
$ErrorActionPreference='Stop'
$inputText=[Console]::In.ReadToEnd()
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$principal=[Security.Principal.WindowsPrincipal]::new($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 0 }
if (!$inputText) { exit 12 }
$launch=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($inputText)) | ConvertFrom-Json
$info=[Diagnostics.ProcessStartInfo]::new()
$info.FileName=$launch.exe
$info.WorkingDirectory=$launch.cwd
$info.Arguments=$launch.args
$info.UseShellExecute=$true
$info.Verb='runas'
try {
  $child=[Diagnostics.Process]::Start($info)
  if (!$child) { exit 12 }
  $child.Dispose()
  exit 10
} catch {
  if ($_.Exception.GetBaseException().NativeErrorCode -eq 1223) { exit 11 }
  throw
}`

// Quote for CommandLineToArgvW, including backslashes before a closing quote.
function quote(arg){
  return '"'+arg.replace(/(\\*)"/g,'$1$1\\"').replace(/\\+$/,s=>s+s)+'"'
}

function handoff(){
  const {env,argv,execPath}=process
  if(process.platform!=='win32'||process.type!=='browser'||!app.isPackaged||env.ELECTRON_RUN_AS_NODE)return false
  if(path.relative(path.join(root,'revar_forge.exe'),execPath))return false
  // update-helper waits for the exact PID it spawned. An old, unelevated
  // helper must finish this handoff before a later normal start can elevate.
  if(/^[0-9a-f-]{36}$/.test(env.FORGE_UPDATE_TOKEN))return false
  // Never promote a disposable or externally redirected profile.
  if(env.FORGE_PRIVATE_ROOT!=null&&path.relative(path.resolve(root,'../revar_forge-data'),env.FORGE_PRIVATE_ROOT))return false
  const args=argv.slice(1)
  if(args.some(arg=>/^--(?:type|headless|offscreen|forge-relaunch-smoke)(?:=|$)/i.test(arg)))return false
  const system=env.SystemRoot
  if(!/^[a-z]:\\/i.test(system))throw Error('无法定位 Windows 系统目录')
  const system32=path.join(system,'System32')
  const exe=path.join(system32,'WindowsPowerShell/v1.0/powershell.exe')
  // Never replay arbitrary Chromium, Node or debugger switches as administrator.
  const safe=args.filter(arg=>!/^[-/]/.test(arg)||/^--(?:disable-gpu|start-maximized|lang=[a-z-]+|force-device-scale-factor=\d+(?:\.\d+)?)$/i.test(arg))
  const launch={exe:execPath,cwd:process.cwd(),args:[retryFlag,...safe].map(quote).join(' ')}
  const result=require('node:child_process').spawnSync(exe,['-NoLogo','-NoProfile','-NonInteractive','-Command',elevate],{
    cwd:path.dirname(exe),windowsHide:true,env:{SystemRoot:system,windir:system,Path:system32},
    input:args.includes(retryFlag)?'':Buffer.from(JSON.stringify(launch)).toString('base64')
  })
  if(result.error)throw result.error
  if(result.status===0)return false
  if(result.status!==10&&result.status!==11)throw Error('无法以管理员身份启动 revar Forge')
  app.exit(result.status===10?0:1)
  return true
}

try {
  if(handoff())return
  const runtime=require(path.join(root,'backend','locations.cjs'))
  process.chdir(runtime.work)
  require(path.join(root,'desktop.cjs'))
} catch (error) {
  console.error(error.message)
  const fs=require('node:fs')
  try { fs.writeFileSync(path.join(root,'startup-error.log'),String(error.message).slice(0,800)) } catch {}
  app.exit(1)
}
