'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {execFile}=require('node:child_process')

const names=['rf','fomp']
const marker='registration.json',link='package'
const format='revar_forge/commands/1'
// ASCII only. The junction keeps package paths out of cmd's code page and
// expansion rules, including after moving to a different drive.
const launch=base=>'@echo off\r\n@rem revar_forge managed command\r\nsetlocal DisableDelayedExpansion\r\n'+
  `"${base}\\runtime\\node\\node.exe" "${base}\\fomp.cjs" %*\r\nexit /b %errorlevel%\r\n`
const launcher=launch('%~dp0package')
const forward=launch('%LOCALAPPDATA%\\revar_forge\\commands\\package')
const key=file=>path.resolve(file).toLowerCase()
const same=(a,b)=>key(a)===key(b)
const stat=file=>fs.lstatSync(file,{throwIfNoEntry:false})
const occupied=file=>Error('已有文件或自建命令，已保留：'+file)

// Preserve value kind, unexpanded variables and even the distinction between an
// empty and an absent user Path. Never write back the merged process Path.
const readPath=String.raw`
$cu=[Microsoft.Win32.Registry]::CurrentUser
$envKey=$cu.OpenSubKey('Environment')
$value=$kind=$null
if ($envKey) {
  $value=$envKey.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if ($null -ne $value) { $kind=$envKey.GetValueKind('Path').ToString() }
}
`
const query=readPath+String.raw`
$apps=@()
foreach ($hive in @($cu,[Microsoft.Win32.Registry]::LocalMachine)) {
  foreach ($name in @('rf','fomp')) {
    $app=$hive.OpenSubKey("Software\Microsoft\Windows\CurrentVersion\App Paths\$name.exe")
    if ($app) { $apps+=$app.Name }
  }
}
@{user=@{value=$value;kind=$kind};machine=[Environment]::GetEnvironmentVariable('Path','Machine');apps=$apps} | ConvertTo-Json -Compress -Depth 3`
const change=readPath+String.raw`
$item=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
if ($kind -cne $item.before.kind -or $value -cne $item.before.value) { throw 'Path changed' }
$key=$cu.CreateSubKey('Environment')
if ($null -eq $item.after.kind) { $key.DeleteValue('Path') }
else { $key.SetValue('Path',$item.after.value,[Microsoft.Win32.RegistryValueKind]$item.after.kind) }`
const broadcast=String.raw`
Add-Type -Namespace Forge -Name Shell -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll",CharSet=System.Runtime.InteropServices.CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd,uint msg,IntPtr wParam,string lParam,uint flags,uint timeout,IntPtr result);'
if ([Forge.Shell]::SendMessageTimeout([IntPtr]0xffff,0x1a,[IntPtr]::Zero,'Environment',2,1000,[IntPtr]::Zero) -eq [IntPtr]::Zero) { throw 'WM_SETTINGCHANGE failed' }`

function windows(){
  const env=process.env
  if(process.platform!=='win32'||!path.isAbsolute(env.SystemRoot||''))throw Error('命令注册需要 Windows')
  const exe=path.join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  function run(script,input){
    const command="$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n"+script
    return new Promise((resolve,reject)=>{
      const child=execFile(exe,['-NoLogo','-NoProfile','-NonInteractive','-Command',command],
        {windowsHide:true,cwd:path.dirname(exe),timeout:15000,encoding:'utf8'},(error,output,stderr)=>{
          if(error)reject(Error('Windows 用户环境操作失败，请刷新后重试。'+(stderr.trim().split(/\r?\n/)[0]||error.code)))
          else resolve(output)
        })
      if(input){
        child.stdin.on('error',reject)
        child.stdin.end(Buffer.from(JSON.stringify(input)).toString('base64'))
      }
    })
  }
  return {env,read:async()=>JSON.parse(await run(query)),write:(before,after)=>run(change,{before,after}),notify:()=>run(broadcast)}
}

function searchPaths(env,{user,machine}){
  if(![null,'String','ExpandString'].includes(user.kind))throw Error('用户 PATH 类型异常，已保留原值。')
  const expand=text=>text.replace(/%([^%]+)%/g,(all,name)=>env[name.toUpperCase()]??all)
  const dirs=new Map()
  function add(list,source){
    for(const [index,raw] of (list||'').split(';').entries()){
      const value=source==='user'&&user.kind==='ExpandString'?expand(raw):raw
      for(let dir of value.split(';')){
        dir=dir.trim().replace(/^"(.*)"$/,'$1')
        if(!dir)continue
        const id=key(dir)
        if(!dirs.has(id))dirs.set(id,{dir,source,order:dirs.size,index:value.includes(';')?null:index})
      }
    }
  }
  if(env.SystemRoot){add(env.SystemRoot,'machine');add(path.join(env.SystemRoot,'System32'),'machine')}
  add(machine,'machine')
  add(user.value,'user')
  add(env.Path||env.PATH,'process')
  return dirs
}

// Only the exact tools/engine/commands.cjs template in its original user
// directory may be retired by force. Never execute a candidate to identify it.
function identify(file,root,legacyDir){
  if(path.extname(file).toLowerCase()!=='.cmd')return
  const info=stat(file)
  if(!info?.isFile()||info.size>65536)return
  const original=fs.readFileSync(file,'utf8'),text=original.replaceAll('\r\n','\n')
  if(same(path.dirname(file),root)&&text==='@echo off\nsetlocal\n"%~dp0runtime\\node\\node.exe" "%~dp0fomp.cjs" %*\nexit /b %errorlevel%\n')return {current:true}
  const match=/^@echo off\nsetlocal\n"([^"\r\n]+)" "([^"\r\n]+)" %\*\nexit \/b %errorlevel%\n?$/i.exec(text)
  if(!match||text.includes('\uFFFD')||!path.isAbsolute(match[1])||!path.isAbsolute(match[2]))return
  const target=path.dirname(match[2])
  if(!same(match[1],path.join(target,'runtime/node/node.exe'))||!same(match[2],path.join(target,'fomp.cjs')))return
  const current=same(target,root)
  if(legacyDir&&same(path.dirname(file),legacyDir))return {current,legacy:{file,target,original}}
  return {current}
}

function readEntry(bin,name){
  const file=path.join(bin,name),info=stat(file)
  if(!info)return null
  if(name===link){
    if(!info.isSymbolicLink())throw occupied(file)
    return fs.readlinkSync(file)
  }
  if(!info.isFile()||info.size>65536)throw occupied(file)
  return fs.readFileSync(file,'utf8')
}

function owned(bin){
  for(const dir of [path.dirname(bin),bin]){
    const info=stat(dir)
    if(info&&!info.isDirectory())throw occupied(dir)
  }
  const files=new Map(),text=readEntry(bin,marker)
  let owner=null
  if(text!==null){
    try{owner=JSON.parse(text)}catch{throw occupied(path.join(bin,marker))}
    if(owner?.format!==format||!path.isAbsolute(owner.root||'')||!Array.isArray(owner.names)||!owner.names.length||
      owner.backup!==undefined&&typeof owner.backup!=='string'||owner.moved!==undefined&&!Number.isInteger(owner.moved)||
      owner.aliases!==undefined&&(!Array.isArray(owner.aliases)||!owner.aliases.every(n=>typeof n==='string'&&/^(rf|fomp)\.cmd$/i.test(n)))||
      !owner.names.every(n=>names.includes(n))||!['added','created','existing'].includes(owner.path))throw occupied(path.join(bin,marker))
    files.set(marker,text)
  }
  for(const entry of stat(bin)?fs.readdirSync(bin):[]){
    if(entry===marker)continue
    if(!owner||entry!==link&&!owner.names.some(n=>entry===n+'.cmd'))throw occupied(path.join(bin,entry))
    const value=readEntry(bin,entry)
    if(entry===link?!same(value,owner.root):value!==launcher)throw occupied(path.join(bin,entry))
    files.set(entry,value)
  }
  return {owner,files}
}

async function inspect(root,bin,env,snapshot){
  const {owner,files}=owned(bin)
  const dirs=searchPaths(env,snapshot),location=dirs.get(key(bin))
  const onPath=!!location&&location.source!=='process'
  const legacyDir=env.USERPROFILE&&path.join(env.USERPROFILE,'.local','bin')
  const aliases=new Map()
  // Also track managed forwarders when this terminal no longer searches .local/bin.
  if(legacyDir)for(const entry of owner?.aliases||[]){
    const file=path.join(legacyDir,entry),info=stat(file)
    if(info?.isFile()&&info.size===forward.length&&fs.readFileSync(file,'utf8')===forward)aliases.set(entry,forward)
  }
  const extensions=['','.exe','.com','.bat','.cmd','.ps1','.lnk','.pif',...(env.PATHEXT||'').toLowerCase().split(';')]
  const candidates=new Map(names.flatMap(name=>extensions.map(ext=>[name+ext,name])))
  const matches=await Promise.all([...dirs.values()].map(async({dir,source,order})=>{
    if(same(dir,bin))return []
    let entries
    try{entries=await fs.promises.readdir(dir)}catch(error){
      if(['ENOENT','ENOTDIR'].includes(error.code))return []
      throw Error('无法检查 PATH 中的同名命令：'+dir)
    }
    return entries.filter(entry=>candidates.has(entry.toLowerCase())).map(entry=>{
      const file=path.join(dir,entry)
      const managed=aliases.has(entry)&&same(dir,legacyDir)
      const info=managed?{current:true}:identify(file,root,source!=='machine'&&legacyDir)
      return {name:candidates.get(entry.toLowerCase()),file,source,order,...info}
    })
  }))
  const hits=matches.flat(),migrate=!!owner&&!same(owner.root,root)
  const legacy=hits.filter(h=>h.legacy).map(h=>h.legacy)
  const others=hits.filter(h=>!h.legacy&&!h.current)
  const machine=others.find(h=>h.source==='machine')
  const blocked=snapshot.apps.length?`Windows 的 App Paths 优先于用户 PATH。请先备份并移除对应的注册表项，或在原应用中取消注册，然后刷新：${snapshot.apps.join('、')}`:
    machine?`系统目录或系统 PATH 优先于用户 PATH。请让管理员重命名同名命令，或从系统 PATH 移除该目录后刷新：${machine.file}`:null
  const ahead=hit=>hit.source==='user'&&(!onPath||hit.order<location.order)
  const commands=names.map(name=>{
    const app=snapshot.apps.find(file=>file.toLowerCase().endsWith('\\'+name+'.exe'))
    if(app)return {name,status:'conflict',file:app}
    const found=hits.filter(item=>item.name===name)
    const conflict=found.find(h=>!h.current&&(h.source==='machine'||!owner?.names.includes(name)||!onPath||ahead(h)))
    if(conflict)return {name,status:'conflict',file:conflict.file}
    const file=path.join(bin,name+'.cmd')
    if(owner?.names.includes(name)){
      const ready=files.has(link)&&files.has(name+'.cmd')&&onPath
      return {name,status:migrate?'migrate':ready?'managed':'repair',file}
    }
    return found.length?{name,status:'external',file:found[0].file}:{name,status:'missing',file}
  })
  const conflict=commands.some(c=>c.status==='conflict')
  const registered=commands.every(c=>['managed','external'].includes(c.status))
  const view={commands,registered,bin,target:path.join(root,'fomp.cjs'),previous:migrate?owner.root:null,
    canRegister:!registered&&!conflict,canUnregister:!!owner&&!migrate,canForce:!blocked,blocked,
    legacy:legacy.map(({file,target})=>({file,target})),others:others.map(h=>h.file),backup:owner?.backup}
  return {owner,files,onPath,location,legacy,legacyDir,aliases,needsPriority:others.some(ahead),view}
}

function plan(root,bin,{view,owner,onPath,location,needsPriority},user,install,force){
  let after=user
  const files=new Map()
  if(install){
    if(!stat(path.join(root,'runtime/node/node.exe'))?.isFile()||!stat(view.target)?.isFile())throw Error('当前程序包缺少 Node 或 fomp.cjs，无法注册。')
    const managed=force?names:view.commands.filter(c=>c.status!=='external').map(c=>c.name)
    let ownership=owner?.path||'existing',moved=owner?.moved
    if(force&&needsPriority&&onPath&&location.index!==null){
      const parts=user.value.split(';'),[entry]=parts.splice(location.index,1)
      parts.unshift(entry)
      after={kind:user.kind,value:parts.join(';')}
      if(ownership==='existing')moved=location.index
    }else if(!onPath||force&&needsPriority){
      if(/[;"\r\n]/.test(bin)||user.kind==='ExpandString'&&/%[^%]+%/.test(bin))throw Error('命令目录包含无法写入用户 PATH 的字符。')
      const value=user.value?(force?bin+';'+user.value:user.value+';'+bin):bin
      if(value.length>=32767)throw Error('用户 PATH 过长，无法添加命令目录。')
      after={kind:user.kind||'String',value}
      ownership=user.kind?'added':'created'
      moved=undefined
    }
    files.set(link,root)
    for(const name of managed)files.set(name+'.cmd',launcher)
    return {files,after,registration:{format,root,names:managed,path:ownership,moved,backup:owner?.backup}}
  }else if(owner.path==='existing'&&owner.moved>0&&location?.source==='user'&&location.index===0){
    const parts=user.value.split(';'),entry=parts.shift()
    parts.splice(owner.moved,0,entry)
    after={kind:user.kind,value:parts.join(';')}
  }else if(owner.path!=='existing'&&user.kind){
    // An equivalent path with different spelling may have been added manually.
    const parts=user.value.split(';'),index=parts.lastIndexOf(bin)
    if(index>=0){
      parts.splice(index,1)
      after=!parts.length&&owner.path==='created'?{kind:null,value:null}:{kind:user.kind,value:parts.join(';')}
    }
  }
  return {files,after}
}

// Keep the backup on the same volume and outside command search. A successful
// unregister leaves it there, so an obsolete package cannot silently take over.
function retire(legacy,undo){
  const dir=fs.mkdtempSync(path.join(path.dirname(legacy[0].file),'revar-forge-backup-'))
  undo.push(()=>fs.rmdirSync(dir))
  for(const {file,original} of legacy){
    const backup=path.join(dir,path.basename(file))
    if(!stat(file)?.isFile()||fs.readFileSync(file,'utf8')!==original)throw occupied(file)
    fs.renameSync(file,backup)
    undo.push(()=>{
      if(stat(file))throw Error('原位置已占用，请手动恢复备份：'+backup)
      fs.renameSync(backup,file)
    })
  }
  return dir
}

function applyFiles(bin,previous,next,undo){
  if(next.size){
    for(const dir of [path.dirname(bin),bin])if(!stat(dir)){
      fs.mkdirSync(dir)
      undo.push(()=>fs.rmdirSync(dir))
    }
  }
  function add(name,value){
    const file=path.join(bin,name)
    if(name===link)return fs.symlinkSync(value,file,'junction')
    const fd=fs.openSync(file,'wx')
    try{
      try{fs.writeFileSync(fd,value)}finally{fs.closeSync(fd)}
    }catch(error){fs.unlinkSync(file);throw error}
  }
  function remove(name,value){
    if(readEntry(bin,name)!==value)throw occupied(path.join(bin,name))
    fs.unlinkSync(path.join(bin,name))
  }
  for(const name of new Set([...previous.keys(),...next.keys()])){
    const old=previous.get(name),value=next.get(name)
    if(old===value)continue
    if(old!==undefined){remove(name,old);undo.push(()=>add(name,old))}
    if(value!==undefined){add(name,value);undo.push(()=>remove(name,value))}
  }
}

async function perform(root,action,system){
  const {env}=system
  const local=env.LOCALAPPDATA||path.join(env.USERPROFILE,'AppData/Local')
  if(!path.isAbsolute(local)||!path.isAbsolute(root))throw Error('无法定位用户目录或程序包。')
  const bin=path.join(local,'revar_forge','commands')
  const snapshot=await system.read(),current=await inspect(root,bin,env,snapshot)
  const {view}=current,force=action==='force',install=force||action==='register'
  if(action==='status'||(!force&&(install?view.registered:!view.canUnregister)))return view
  if(force&&view.blocked)throw Error(view.blocked)
  if(action==='register'&&!view.canRegister)throw occupied(view.commands.find(c=>c.status==='conflict').file)
  const {user}=snapshot,{files,after,registration}=plan(root,bin,current,user,install,force)
  const undo=[]
  let result
  try{
    const aliases=install?new Map(current.aliases):new Map()
    if(force&&current.legacy.length){
      registration.backup=retire(current.legacy,undo)
      for(const {file} of current.legacy)aliases.set(path.basename(file),forward)
    }
    if(aliases.size)registration.aliases=[...aliases.keys()]
    if(install)files.set(marker,JSON.stringify(registration))
    applyFiles(bin,current.files,files,undo)
    if(aliases.size||current.aliases.size)applyFiles(current.legacyDir,current.aliases,aliases,undo)
    result=(await inspect(root,bin,env,{...snapshot,user:after})).view
    if(!install&&view.backup)result.backup=view.backup
    if(install&&!result.registered)throw Error('注册期间检测到命令冲突，请刷新后重试。')
    if(after!==user){
      // A helper can exit after SetValue but before acknowledging it. Restore
      // only our exact write, leaving a concurrent user edit alone.
      undo.push(async()=>{
        const {user:now}=await system.read()
        if(now.value===after.value&&now.kind===after.kind)await system.write(after,user)
      })
      await system.write(user,after)
    }
  }catch(error){
    const failures=[]
    for(const restore of undo.reverse())try{await restore()}catch(e){failures.push(e.message)}
    if(failures.length)throw Error(error.message+'。未能完全回滚：'+failures.join('、'))
    throw error
  }
  if(after!==user){
    try{await system.notify()}catch{result.warning='Windows 未能通知所有窗口。如命令未更新，请注销 Windows 后重新登录。'}
  }
  return {...result,changed:true}
}

// Serialize the welcome panel and preferences, which can be open together.
let pending=Promise.resolve()
module.exports=function commandRegistration({root,action},system){
  if(!['status','register','force','unregister'].includes(action))return Promise.reject(Error('不支持的命令注册操作'))
  const run=()=>perform(root,action,system||windows())
  const result=pending.then(run,run)
  pending=result
  return result
}
