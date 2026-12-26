'use strict'
// Copied beside the ordinary update helper. Only the fixed PowerShell worker
// runs elevated. Its pipe accepts one-byte operations, never paths or scripts.
const {spawn}=require('node:child_process')
const {randomBytes,randomUUID}=require('node:crypto')
const net=require('node:net')
const path=require('node:path').win32
const encode=text=>Buffer.from(text,'utf16le').toString('base64')
const flags=['-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand']

// Keep the worker out of the launcher's command line (and avoid encoding it
// twice). The launcher's only input is the base64 argument for PowerShell.
const launcher=encode(String.raw`
$ErrorActionPreference='Stop'
$system=[Environment]::SystemDirectory
$info=[Diagnostics.ProcessStartInfo]::new()
$info.FileName=$system+'\WindowsPowerShell\v1.0\powershell.exe'
$info.WorkingDirectory=$system
$info.UseShellExecute=$true
$info.Verb='RunAs'
$info.WindowStyle='Hidden'
$info.Arguments='${flags.join(' ')} '+[Console]::ReadLine()
try { $worker=[Diagnostics.Process]::Start($info) }
catch {
  if ($_.Exception.GetBaseException().NativeErrorCode -eq 1223) { exit 1223 }
  exit 1
}
$worker.WaitForExit()
exit $worker.ExitCode`)
function runAs(exe,args,options){
  const child=spawn(exe,[...flags,launcher],{...options,stdio:['pipe','ignore','ignore']})
  child.stdin.on('error',error=>child.emit('error',error))
  child.stdin.end(args.at(-1)+'\n')
  return child
}
const checkAdmin=`
$user=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$user.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 5 }`

function command(paths,name,nonce,elevated){
  return encode(String.raw`
$ErrorActionPreference='Stop'
$PSModuleAutoLoadingPreference='None'
${elevated?checkAdmin:''}
$dirs=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encode(paths.join('\0'))}')).Split([char]0)
function CheckDirectory([string]$dir) {
  while ($dir) {
    $attributes=[IO.File]::GetAttributes($dir)
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or !($attributes -band [IO.FileAttributes]::Directory)) { return $false }
    $dir=[IO.Path]::GetDirectoryName($dir)
  }
  return $true
}
function MoveDirectory([string]$from,[string]$to) {
  if (!(CheckDirectory $from) -or !(CheckDirectory ([IO.Path]::GetDirectoryName($to)))) { return -1 }
  if ([IO.DirectoryInfo]::new($to).Attributes -ne -1) { return 183 }
  try {
    [IO.Directory]::Move($from,$to)
    return 0
  } catch { return ($_.Exception.GetBaseException().HResult -band 65535) }
}
# Do not lend the privileged token to the pipe server.
$pipe=[IO.Pipes.NamedPipeClientStream]::new('.','${name}',[IO.Pipes.PipeDirection]::InOut,[IO.Pipes.PipeOptions]::None,[Security.Principal.TokenImpersonationLevel]::Anonymous)
try {
  $pipe.Connect(10000)
  $hello=[Convert]::FromBase64String('${nonce.toString('base64')}')
  $pipe.Write($hello,0,$hello.Length)
  # Only a successful rename changes which moves are authorized. Once the
  # original is restored this pipe must never move it away a second time.
  $allowed=@(1)
  while ($true) {
    $op=$pipe.ReadByte()
    if ($op -lt 0) { return }
    if ($allowed -notcontains $op) { $result=-3 }
    else {
      switch ($op) {
        1 { $from=0; $to=2; $next=@(2,4) }
        2 { $from=1; $to=0; $next=@(3) }
        3 { $from=0; $to=1; $next=@(4) }
        4 { $from=2; $to=0; $next=@() }
      }
      try { $result=MoveDirectory $dirs[$from] $dirs[$to] }
      catch { $result=-2 }
      if ($result -eq 0) { $allowed=$next }
    }
    $reply=[BitConverter]::GetBytes([int]$result)
    $pipe.Write($reply,0,$reply.Length)
  }
} finally { $pipe.Dispose() }`)
}
function localPath(dir){
  return typeof dir==='string'&&/^[a-z]:\\/i.test(dir)&&dir.slice(3).split('\\').every(part=>
    part&&!/[ .]$|[\x00-\x1f<>:"/|?*]|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
}
function validate(paths){
  if(!paths.every(localPath))throw Error('更新目录必须是本地绝对路径')
  const [root,stage,previous]=paths,work=path.dirname(stage),prefix=root+'.previous-'
  if(path.dirname(root)!==path.dirname(work)||!path.relative(root,work)||path.basename(stage)!=='revar_forge'||
    !/^\.revar-forge-update-[a-z0-9]+$/i.test(path.basename(work))||!previous.startsWith(prefix)||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(previous.slice(prefix.length))){
    throw Error('更新目录必须是原程序旁的暂存目录和本次备份目录')
  }
}
function moveError(status){
  if(status===-1)return Error('更新目录不能是重解析点或文件')
  if(status===-2)return Error('无法检查更新目录')
  if(status===-3)return Error('禁止在当前安装步骤执行此目录操作')
  if(status===80||status===183)return Error('更新目标已存在，未覆盖')
  const error=Error(`管理员重命名目录失败（Windows ${status}）`)
  if([5,16,32,33,170,1224].includes(status))Object.assign(error,{syscall:'rename',code:'EPERM'})
  return error
}

async function openElevation({root,stage,previous},{launch=runAs}={}){
  const paths=[root,stage,previous]
  validate(paths)
  const {SystemRoot,TEMP,TMP}=process.env
  if(process.platform!=='win32'||!localPath(SystemRoot))throw Error('无法定位 Windows 系统目录')
  const system=path.join(SystemRoot,'System32')
  const exe=path.join(system,'WindowsPowerShell/v1.0/powershell.exe')
  const name='forge-update-'+randomUUID(),nonce=randomBytes(24)
  const encoded=command(paths,name,nonce,launch===runAs)
  if(encoded.length+exe.length+flags.join(' ').length>32760)throw Error('更新目录路径过长')
  const operations=[[root,previous],[stage,root],[root,stage],[previous,root]]
  return new Promise((resolve,reject)=>{
    const server=net.createServer()
    let socket,child,pending,closed,ready=false
    const timer=setTimeout(()=>stop(Error('等待管理员授权超时')),120000)
    function stop(error){
      if(closed)return
      closed=error
      clearTimeout(timer)
      if(server.listening)server.close()
      socket?.destroy()
      child?.unref()
      if(!ready)reject(error)
      pending?.reject(error)
    }
    const broker={
      async move(from,to){
        if(closed)throw closed
        const op=operations.findIndex(([a,b])=>a===from&&b===to)+1
        if(!op)throw Error('禁止的更新目录操作')
        if(pending)throw Error('上一次更新目录操作尚未结束')
        return new Promise((resolve,reject)=>{
          pending={resolve,reject}
          socket.write(Buffer.from([op]))
        })
      },
      close(){stop(Error('管理员更新助手已关闭'))}
    }
    server.on('error',stop)
    server.maxConnections=1
    server.once('connection',client=>{
      server.close()
      socket=client
      client.on('error',stop)
      client.on('close',()=>stop(Error('管理员更新助手已断开连接')))
      client.on('readable',()=>{
        const size=ready?4:nonce.length,reply=client.read(size)
        if(!reply)return
        if(reply.length!==size)return stop(Error('管理员更新助手响应不完整'))
        if(!ready){
          if(!reply.equals(nonce))return stop(Error('管理员更新助手身份校验失败'))
          clearTimeout(timer)
          ready=true
          resolve(broker)
          return
        }
        if(!pending)return stop(Error('管理员更新助手返回了意外结果'))
        const status=reply.readInt32LE(),request=pending
        pending=undefined
        if(status)request.reject(moveError(status))
        else request.resolve()
      })
    })
    server.listen('\\\\.\\pipe\\'+name,()=>{
      try{
        child=launch(exe,[...flags,encoded],{cwd:system,windowsHide:true,stdio:'ignore',env:{SystemRoot,WINDIR:SystemRoot,Path:system,TEMP,TMP}})
        child.on('error',stop)
        child.once('exit',code=>stop(Error(code===1223?'已取消管理员授权':code===5?'更新助手未获得管理员权限':`管理员更新助手已退出（${code}）`)))
      }catch(error){stop(error)}
    })
  })
}
module.exports={openElevation}
