'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {spawn,spawnSync}=require('node:child_process')

function wantsAdministrator(dataDir){
  try{return JSON.parse(fs.readFileSync(path.join(dataDir,'desktop-options.json'),'utf8'))?.administrator===true}
  catch{return false}
}
const powershell=()=>path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe')
const flags=['-NoLogo','-NoProfile','-NonInteractive','-Command']
function run(script,env=process.env){
  const result=spawnSync(powershell(),[...flags,"$ErrorActionPreference='Stop'\n"+script],{
    env,windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']
  })
  if(result.error)throw result.error
  if(result.status!==0)throw Error(result.stderr.trim()||'Windows 权限请求失败')
  return result.stdout.trim()
}
// Only an explicit EnableLUA=0 disables switching. Suppressed consent prompts
// (ConsentPromptBehaviorAdmin=0) still leave split tokens available.
let disabled
function uacDisabled(){
  if(process.platform!=='win32'||!path.isAbsolute(process.env.SystemRoot||''))return false
  if(disabled===undefined){
    const key=String.raw`HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System`
    const {status,stdout}=spawnSync(path.join(process.env.SystemRoot,'System32','reg.exe'),['query',key,'/v','EnableLUA','/reg:64'],
      {windowsHide:true,encoding:'utf8',timeout:2000})
    disabled=status===0&&/^\s*EnableLUA\s+REG_DWORD\s+0x0+\s*$/im.test(stdout)
  }
  return disabled
}
let administrator
function isAdministrator(){
  if(process.platform!=='win32')return false
  if(administrator===undefined){
    const value=run('[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)')
    if(value!=='True'&&value!=='False')throw Error('无法确认当前 Windows 权限')
    administrator=value==='True'
  }
  return administrator
}
// ShellExecute can drop the caller's environment. Carry just the private root,
// never the caller's Chromium switches, through the Windows shell.
function argument(level,storage){return `--forge-${level}=${Buffer.from(storage).toString('base64url')}`}
function consumeRequest(proc=process){
  if(proc.env.FORGE_UPDATE_TOKEN)return
  const index=proc.argv.findIndex(arg=>/^--forge-(administrator|normal)=/.test(arg))
  if(index===-1)return
  const [flag,encoded]=proc.argv.splice(index,1)[0].split('=')
  const storage=Buffer.from(encoded,'base64url').toString()
  if(!path.isAbsolute(storage))throw Error('重启数据目录无效')
  proc.env.FORGE_PRIVATE_ROOT=storage
  return flag==='--forge-normal'?'normal':'administrator'
}
function requestAdministrator(exe,storage){
  const pid=run(`$child=Start-Process -FilePath $env:FORGE_LAUNCH_EXE -WorkingDirectory ([IO.Path]::GetDirectoryName($env:FORGE_LAUNCH_EXE)) -ArgumentList $env:FORGE_LAUNCH_ARG -Verb RunAs -PassThru
$child.Id`,{...process.env,FORGE_LAUNCH_EXE:exe,FORGE_LAUNCH_ARG:argument('administrator',storage)})
  if(!/^[1-9]\d*$/.test(pid))throw Error('未能确认管理员进程已启动')
}
function redirectStartup(runtime,request,{proc=process,check=isAdministrator,elevate=requestAdministrator,disabled=uacDisabled}={}){
  // The updater authenticates the exact PID it launched and owns its token.
  if(proc.platform!=='win32'||proc.env.FORGE_UPDATE_TOKEN)return false
  if(!request&&!wantsAdministrator(runtime.dataDir))return false
  if(disabled())return false
  try{
    if(request==='normal'){
      if(check())throw Error('Windows 启动的新进程仍为管理员权限。请检查用户账户控制（UAC）和程序兼容性设置。')
      return false
    }
    if(check())return false
    if(request)throw Error('新进程没有获得管理员权限')
    elevate(proc.execPath,runtime.storage)
    return true
  }catch(error){
    const reason=(request==='normal'?'未能切换到普通权限。':'未能确认管理员启动，已保留当前权限。')+error.message.slice(0,400)
    const log=path.join(runtime.dataDir,'startup-error.log')
    try{fs.writeFileSync(log,reason)}catch{}
    proc.forgeShellFallback={permission:true,reason,log}
    return false
  }
}

function shouldRelaunchNormal(administrator,disabled=uacDisabled,check=isAdministrator){
  return !administrator&&!disabled()&&check()
}
function temporaryElevation(disabled=uacDisabled,check=isAdministrator){
  return process.platform==='win32'&&!disabled()&&!check()
}

// Use the interactive desktop's Explorer COM object. ShellExecute on a new
// Shell.Application object alone can inherit the elevated caller's token.
const explorer=String.raw`
$location=0; $rootFolder=0; $hwnd=0
$windows=(New-Object -ComObject Shell.Application).Windows()
$desktop=$windows.FindWindowSW([ref]$location,[ref]$rootFolder,8,[ref]$hwnd,1).Document.Application
if (!$desktop) { throw 'Windows Explorer desktop unavailable' }
`
const restart=String.raw`
$ErrorActionPreference='Stop'
try {
  $parent=Get-Process -Id ([int]$env:FORGE_LAUNCH_PID)
  ${explorer}
  [Console]::Out.WriteLine('READY')
  if ([Console]::In.ReadLine() -ne 'go') { exit 1 }
  if (!$parent.WaitForExit(60000)) { throw 'Desktop shutdown timed out' }
  $exe=$env:FORGE_LAUNCH_EXE
  $desktop.ShellExecute($exe,$env:FORGE_LAUNCH_ARG,[IO.Path]::GetDirectoryName($exe),'open',1)
} catch {
  [IO.File]::WriteAllText($env:FORGE_LAUNCH_LOG,$_.Exception.Message)
  exit 1
}`
// Detached Windows PowerShell can exit without running -Command. Keep a
// detached Node host alive until PowerShell has observed desktop shutdown.
function bridge(){
  const child=require('node:child_process').spawn(process.env.FORGE_LAUNCH_PS,JSON.parse(process.env.FORGE_LAUNCH_ARGS),{windowsHide:true,stdio:['pipe','pipe','ignore']})
  child.once('error',()=>process.exit(1))
  child.once('exit',code=>process.exit(code??1))
  require('node:readline').createInterface({input:child.stdout}).once('line',line=>{
    if(line==='READY')process.send('ready')
  })
  process.once('message',()=>child.stdin.end('go\n',()=>{
    process.send('armed',()=>process.disconnect())
  }))
  process.once('disconnect',()=>child.stdin.end())
}
async function relaunchNormal(){
  const {node,storage,dataDir}=require('./locations.cjs')
  const env={...process.env,FORGE_LAUNCH_PS:powershell(),FORGE_LAUNCH_ARGS:JSON.stringify([...flags,restart]),
    FORGE_LAUNCH_PID:String(process.pid),FORGE_LAUNCH_EXE:process.execPath,FORGE_LAUNCH_ARG:argument('normal',storage),
    FORGE_LAUNCH_LOG:path.join(dataDir,'startup-error.log')}
  for(const key of Object.keys(env))if(/^(?:NODE_OPTIONS|NODE_PATH|NODE_CHANNEL_FD|ELECTRON_RUN_AS_NODE|FORGE_UPDATE_TOKEN)$/i.test(key))delete env[key]
  const child=spawn(node,['-e',`(${bridge.toString()})()`],{cwd:path.dirname(node),env,windowsHide:true,detached:true,stdio:['ignore','ignore','ignore','ipc']})
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill();reject(Error('等待普通权限重启助手超时'))},10000)
    child.once('error',reject)
    child.once('exit',()=>reject(Error('无法连接 Windows 资源管理器，未重启')))
    child.once('message',()=>{
      child.once('message',()=>{clearTimeout(timer);child.unref();resolve()})
      child.send('go',error=>{if(error)reject(error)})
    })
    child.once('close',()=>clearTimeout(timer))
  })
}
module.exports={isAdministrator,uacDisabled,wantsAdministrator,argument,consumeRequest,redirectStartup,shouldRelaunchNormal,temporaryElevation,relaunchNormal,explorer}
