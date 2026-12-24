'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {createHash}=require('node:crypto')
const execFile=require('node:util').promisify(require('node:child_process').execFile)

// Preflight and extract from the same open archive. Only the checked central
// directory names are used. Never restore ZIP attributes, links or ACLs.
const extract=String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
try {
  Add-Type -AssemblyName System.IO.Compression,System.IO.Compression.FileSystem
  $work=$env:FORGE_UNPACK_WORK
  $root=[IO.Path]::Combine($work,'revar_forge')
  $zip=[IO.Compression.ZipFile]::Open([IO.Path]::Combine($work,'package.zip'),[IO.Compression.ZipArchiveMode]::Read,[Text.UTF8Encoding]::new($false,$true))
  try {
    if ($zip.Entries.Count -gt 20000) { throw '更新包条目过多' }
    $names=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $paths=[Collections.Generic.Dictionary[string,string]]::new([StringComparer]::OrdinalIgnoreCase)
    $dirs=[Collections.Generic.List[string]]::new()
    $trees='artwork','backend','dist-v2','locales','node_modules','plugins','resources','runtime','src'
    $files=@(
      '.forge-standalone','desktop.cjs','preload.cjs','panel-preload.cjs','package.json','fomp.cmd','rf.cmd','fomp.cjs','magpie-adapter.cjs',
      'LICENSE','Notice','README.md','THIRD_PARTY_NOTICES.txt','LICENSE.electron','LICENSES.chromium.html','version','revar_forge.exe',
      'chrome_100_percent.pak','chrome_200_percent.pak','d3dcompiler_47.dll','dxcompiler.dll','dxil.dll','ffmpeg.dll','icudtl.dat',
      'libEGL.dll','libGLESv2.dll','resources.pak','snapshot_blob.bin','v8_context_snapshot.bin','vk_swiftshader_icd.json','vk_swiftshader.dll','vulkan-1.dll'
    )
    [long]$total=0
    foreach ($entry in $zip.Entries) {
      $name=$entry.FullName
      if (!$name.StartsWith('revar_forge/',[StringComparison]::Ordinal) -or $name.Contains('//') -or $name.Length -gt 512) { throw '更新包路径不合法' }
      if (!$names.Add($name)) { throw '更新包路径重复' }
      $dir=$name.EndsWith('/')
      $attr=$entry.ExternalAttributes
      $kind=($attr -shr 16) -band 0xf000
      if (($attr -band 0x408) -or ($kind -notin 0,0x4000,0x8000) -or
          ($dir -and ($kind -eq 0x8000 -or $entry.Length -ne 0)) -or
          (!$dir -and ($kind -eq 0x4000 -or ($attr -band 0x10)))) { throw '更新包包含链接或特殊文件' }
      $total+=$entry.Length
      if ($entry.Length -gt 1GB -or $total -gt 2GB) { throw '更新包解压大小超限' }
      $parts=$name.TrimEnd('/').Split('/')
      $key='revar_forge'
      for ($i=1; $i -lt $parts.Length; $i++) {
        $part=$parts[$i]
        $folder=$dir -or $i -lt ($parts.Length - 1)
        # No DOS aliases, alternate streams, devices, empty components or hidden user directories.
        if ($part -cnotmatch '\A[\p{L}0-9_@+() .-]{1,255}\z' -or $part -match '[ .]\z|\A ' -or
            $part -match '\A(con|prn|aux|nul|com[0-9]|lpt[0-9]) *(\.|\z)' -or
            ($part.StartsWith('.') -and $name -cne 'revar_forge/.forge-standalone')) { throw '更新包路径不合法' }
        if (($i -eq 1 -and (($folder -and $part -cnotin $trees) -or (!$folder -and $part -cnotin $files))) -or
            $part -match '\A(revar_forge-data|home|data|workspace|sessions|backups|logs|profiles|user data|local storage|indexeddb|cookies)\z' -or
            $part -match '\A((desktop-options|settings|credentials|auth)\.json|(config|models)\.ya?ml)\z|\.(sqlite3?|db)(-wal|-shm|-journal)?\z|\.(log|jsonl|env|pem|key|asar)\z') {
          throw '更新包包含用户数据或非程序文件'
        }
        # Include implicit parent directories in case and file/directory collision checks.
        $key+='/'+$part
        $value=if ($folder) { $key+'/' } else { $key }
        if ($paths.ContainsKey($key)) {
          if (!$paths[$key].Equals($value)) { throw '更新包路径冲突' }
        } else {
          $paths.Add($key,$value)
          if ($folder) { $dirs.Add($key) }
        }
      }
      if ($dir -or $parts.Length -eq 2) { continue }
      # Restrict configuration-bearing directories to shipped program resources.
      $rel=$name.Substring('revar_forge/'.Length)
      if (($parts[1] -eq 'runtime' -and $rel -cnotmatch '\Aruntime/(lock\.json|pinned\.yml|forge-compaction\.ts|node/(node\.exe|LICENSE)|omp/(fomp\.exe|LICENSE))\z') -or
          ($parts[1] -eq 'resources' -and $rel -cnotmatch '\Aresources/(app/(launch\.cjs|package\.json)|forge\.agent\.mjs\.in)\z') -or
          ($parts[1] -eq 'backend' -and $rel -cnotmatch '\Abackend/[a-z][a-z0-9-]*\.(cjs|mjs|ts)\z') -or
          ($parts[1] -eq 'plugins' -and $rel -match '\.json\z' -and $rel -cnotmatch '/(plugin|mcp|sidecar|resources|settings-zh-dict|templates/[\w-]+)\.json\z')) {
        throw '更新包包含非发布资源'
      }
    }
    foreach ($dir in $dirs) {
      $created=[IO.Directory]::CreateDirectory([IO.Path]::Combine($work,$dir))
      if ($created.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '更新目录包含链接' }
    }
    $buffer=[byte[]]::new(256KB)
    foreach ($entry in $zip.Entries) {
      if ($entry.FullName.EndsWith('/')) { continue }
      $target=[IO.Path]::GetFullPath([IO.Path]::Combine($work,$entry.FullName))
      if (!$target.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase)) { throw '更新包路径越界' }
      $source=$entry.Open()
      try {
        $dest=[IO.File]::Open($target,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try {
          $remaining=$entry.Length
          while (($n=$source.Read($buffer,0,$buffer.Length)) -gt 0) {
            $remaining -= $n
            if ($remaining -lt 0) { throw '更新包文件大小不符' }
            $dest.Write($buffer,0,$n)
          }
          if ($remaining -ne 0) { throw '更新包文件大小不符' }
        } finally { $dest.Dispose() }
      } finally { $source.Dispose() }
    }
  } finally { $zip.Dispose() }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}`

async function checkRelease(root,version){
  const file=name=>path.join(root,name)
  async function required(name,limit=Infinity){
    const stat=await fs.promises.lstat(file(name))
    if(!stat.isFile()||!stat.size||stat.size>limit)throw Error('更新包缺少或损坏 '+name)
  }
  async function text(name){
    await required(name,1024*1024)
    return fs.promises.readFile(file(name),'utf8')
  }
  for(const [name,main] of [['package.json','desktop.cjs'],['resources/app/package.json','launch.cjs']]){
    const pkg=JSON.parse(await text(name))
    if(pkg.name!=='revar_forge'||pkg.main!==main||pkg.version!==version)throw Error('更新包版本或入口不符 '+name)
  }
  for(const name of ['desktop.cjs','preload.cjs','panel-preload.cjs','backend/locations.cjs','backend/engine.cjs',
    'backend/client.cjs','backend/daemon.cjs','resources/app/launch.cjs','revar_forge.exe','resources.pak','icudtl.dat',
    'v8_context_snapshot.bin','locales/en-US.pak','node_modules/diff/package.json','node_modules/diff/libcjs/index.js',
    'node_modules/node-pty/package.json','node_modules/node-pty/lib/index.js'])await required(name)
  try{await required('node_modules/node-pty/prebuilds/win32-x64/conpty.node')}
  catch(error){
    if(error.code!=='ENOENT')throw error
    await required('node_modules/node-pty/build/Release/conpty.node')
  }
  const html=await text('dist-v2/index.html')
  let script=false
  for(const [,tag,asset] of html.matchAll(/<(script|link)\b[^>]*?\b(?:src|href)=["']\.\/(assets\/[\w.-]+)["']/g)){
    await required('dist-v2/'+asset)
    if(tag==='script'&&asset.endsWith('.js'))script=true
  }
  if(!script)throw Error('更新包缺少界面脚本')
  const lock=JSON.parse(await text('runtime/lock.json'))
  if(lock.executable!=='fomp.exe'||!/^[0-9a-f]{40}$/.test(lock.revision)||lock.revision!==(await text('.forge-standalone')).trim()){
    throw Error('更新包引擎标记不符')
  }
  // Verify without loading any code from the update or activating a private runtime.
  for(const [name,key] of [['omp/fomp.exe','sha256'],['node/node.exe','nodeSha256'],['pinned.yml','policySha256'],['forge-compaction.ts','extensionSha256']]){
    const rel='runtime/'+name
    await required(rel)
    const hash=createHash('sha256')
    for await(const chunk of fs.createReadStream(file(rel),{highWaterMark:1024*1024}))hash.update(chunk)
    if(hash.digest('hex')!==lock[key])throw Error('更新包引擎校验失败 '+rel)
  }
}

async function unpackRelease({work,manifest}){
  if(process.platform!=='win32'||!path.isAbsolute(process.env.SystemRoot||''))throw Error('更新需要 Windows 系统解压工具')
  work=path.resolve(work)
  const root=path.join(work,'revar_forge')
  const zip=await fs.promises.lstat(path.join(work,'package.zip'))
  if(!zip.isFile()||zip.size!==manifest.size||!(await fs.promises.lstat(work)).isDirectory())throw Error('更新包或临时目录已变化')
  await fs.promises.mkdir(root)
  const exe=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  try{
    await execFile(exe,['-NoLogo','-NoProfile','-NonInteractive','-Command',extract],{
      windowsHide:true,cwd:path.dirname(exe),env:{...process.env,FORGE_UNPACK_WORK:work}
    })
  }catch(error){
    throw Error('更新包解压失败 '+(error.stderr?.trim().slice(0,300)||error.code))
  }
  await checkRelease(root,manifest.version)
  return root
}
module.exports={unpackRelease,checkRelease}
