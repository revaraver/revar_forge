'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {execFileSync,execFile}=require('node:child_process')
const run=require('node:util').promisify(execFile)
const {generateKeyPairSync,createPrivateKey,createHash,sign}=require('node:crypto')
const {verifyManifest,signedBytes,deltaName,deltaIndex,compareVersions,baseBytes,verifyBase,BASE_FILE,MAX_CATALOG}=require('../../backend/update-fetch.cjs')
const {bundled,catalogBytes,verifyCatalog}=require('../../backend/update-catalog.cjs')
const {historyName,historyBytes,verifyHistory}=require('../../backend/update-history.cjs')
const {unpackRelease}=require('../../backend/update-unpack.cjs')
const {digestTree,hashFile}=require('../../backend/update-helper.cjs')
const {createDelta,applyDelta}=require('../../backend/update-delta.cjs')

const root=path.resolve(__dirname,'../..')
const signing=path.join(root,'.forge-runtime-signing')
const privateFile=path.join(signing,'ed25519.pkcs8.dpapi')
const publicFile=path.join(root,'backend','update-key.cjs')
const release=path.join(root,'.forge-runtime-release')
const source=path.join(release,'revar_forge')
const versionPattern=/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const stat=file=>fs.lstatSync(file,{throwIfNoEntry:false})

function directory(dir) {
  if(!stat(dir)?.isDirectory())throw Error('需要普通目录，不能使用链接或目录联接 '+dir)
}
function regular(file) {
  const info=stat(file)
  if(!info?.isFile()||info.nlink!==1)throw Error('需要普通文件，不能使用链接 '+file)
  return file
}

function powershell(script,options) {
  const exe=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe')
  return execFileSync(exe,['-NoLogo','-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop'\n"+script],{windowsHide:true,...options})
}

// Only the static script goes on the command line. Key bytes use binary pipes.
function dpapi(operation,input) {
  return powershell(`
Add-Type -AssemblyName System.Security
$buffer = [IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($buffer)
$result = [Security.Cryptography.ProtectedData]::${operation}(
  $buffer.ToArray(), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::OpenStandardOutput().Write($result, 0, $result.Length)
`,{input})
}

function initialize() {
  directory(path.dirname(publicFile))
  if(stat(signing))directory(signing)
  if(stat(publicFile)||stat(privateFile))throw Error('已有更新公钥或私钥，拒绝重新初始化或覆盖密钥')
  const {privateKey,publicKey}=generateKeyPairSync('ed25519')
  const pem=publicKey.export({type:'spki',format:'pem'})
  const der=privateKey.export({type:'pkcs8',format:'der'})
  let protectedKey
  try { protectedKey=dpapi('Protect',der) } finally { der.fill(0) }
  fs.mkdirSync(signing,{recursive:true,mode:0o700})
  directory(signing)
  const created=[]
  try {
    for(const [file,data] of [[privateFile,protectedKey],[publicFile,`'use strict'\nmodule.exports=${JSON.stringify(pem)}\n`]]){
      const fd=fs.openSync(file,'wx',0o600)
      created.push(file)
      try { fs.writeFileSync(fd,data) } finally { fs.closeSync(fd) }
    }
  } catch(error) {
    for(const file of created)fs.unlinkSync(file)
    throw error
  }
  console.log('已生成当前 Windows 用户的签名密钥。请保留私钥，只提交公钥',publicFile)
}

function packageVersion() {
  directory(release)
  directory(source)
  require('./release.cjs').checkProgram(source)
  for(const name of ['THIRD_PARTY_NOTICES.txt','Notice','LICENSE','.forge-standalone','package.json'])regular(path.join(source,name))
  // A development engine can include an OAuth client that cannot be redistributed.
  if(require('./elevation-manifest.cjs').executionLevel(regular(path.join(source,'revar_forge.exe')))!=='asInvoker')throw Error('桌面端必须使用 Windows asInvoker 清单')
  const binary=regular(path.join(source,'runtime','omp','fomp.exe'))
  require('../../backend/engine.cjs').verify(binary,require('./primary-lock.json').releaseSha256)
  const {version,forgeChannel}=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8'))
  if(forgeChannel!=='release'||typeof version!=='string'||!versionPattern.test(version)){
    throw Error('需要 forgeChannel 为 release 且版本号为 x.y.z 的正式发布包')
  }
  // Clients load this module at startup. Never execute code from the assembled tree here.
  directory(path.join(source,'backend'))
  const bundled=regular(path.join(source,'backend','update-key.cjs'))
  if(!fs.readFileSync(bundled).equals(fs.readFileSync(publicFile)))throw Error('发布包中的更新公钥不匹配，请重新组装发布包')
  return version
}

function zip(destination) {
  powershell(`
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
function Add-Tree([string]$folder, [string]$prefix) {
  foreach ($item in (Get-ChildItem -LiteralPath $folder -Force)) {
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.LinkType) {
      throw ('Cannot publish link: ' + $item.FullName)
    }
    $name = $prefix + $item.Name
    if ($item -is [IO.DirectoryInfo]) {
      Add-Tree $item.FullName ($name + '/')
    } elseif ($item -is [IO.FileInfo]) {
      [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
        $archive, $item.FullName, $name, [IO.Compression.CompressionLevel]::Optimal)
    } else {
      throw ('Not a regular file: ' + $item.FullName)
    }
  }
}
$archive = [IO.Compression.ZipFile]::Open(
  $env:FORGE_ZIP, [IO.Compression.ZipArchiveMode]::Create, [Text.Encoding]::UTF8)
try { Add-Tree $env:FORGE_SOURCE 'revar_forge/' } finally { $archive.Dispose() }
`,{env:{...process.env,FORGE_SOURCE:source,FORGE_ZIP:destination}})
}

async function manifestFor(archive,version,file,extra={}) {
  const hash=createHash('sha256')
  let size=0
  for await(const chunk of fs.createReadStream(archive)){
    hash.update(chunk)
    size+=chunk.length
  }
  const sha256=hash.digest('hex')
  return signFields({version,file,size,sha256,...extra})
}

function signFields(fields) {
  const base=fields.file===BASE_FILE
  const signature=signMessage(base?baseBytes(fields):signedBytes(fields))
  return (base?verifyBase:verifyManifest)({...fields,signature},require(publicFile))
}

function signMessage(message){
  const der=dpapi('Unprotect',fs.readFileSync(privateFile))
  try {
    const key=createPrivateKey({key:der,format:'der',type:'pkcs8'})
    if(key.asymmetricKeyType!=='ed25519')throw Error('更新签名私钥必须为 Ed25519')
    return sign(null,message,key).toString('base64')
  } finally { der.fill(0) }
}

function releaseCatalog(history,version,full,deltas,publicKey,signer){
  if(!full&&!deltas.length)throw Error('仅发布增量时，至少需要一个已验证的补丁')
  const row={version,full,deltas:deltas.sort(compareVersions)}
  const fields={version,rows:[row,...history]}
  const index=verifyCatalog({...fields,signature:signer(catalogBytes(fields))},publicKey,version)
  const text=JSON.stringify(index)+'\n'
  if(Buffer.byteLength(text)>MAX_CATALOG)throw Error('版本目录超过客户端下载上限')
  return text
}

function releasePlan(dir,version,full,requested,publicKey){
  const start=bundled[0].version
  if(compareVersions(version,start)<0)throw Error(`正式版不能早于当前基线 v${start}`)
  if(version===start){
    if(!full||requested.size)throw Error(`基线 v${start} 只能发布完整包，不能使用 --delta-only 或 --from`)
    return {history:[],baselines:[]}
  }
  // Each release retains its signed index and ZIP manifest, including when
  // only a patch is uploaded. Rebuilding a version uses the same predecessor.
  let prior
  for(const name of fs.readdirSync(dir)){
    const v=/^(?:versions|update)-v(\d+\.\d+\.\d+)\.json$/.exec(name)?.[1]
    if(!v||!versionPattern.test(v)||compareVersions(v,start)<0||compareVersions(v,version)>=0)continue
    if(!prior||compareVersions(v,prior)>0)prior=v
  }
  if(!prior)throw Error(`缺少 v${start} 起的正式版基线，请保留上版签名目录、清单和 ZIP`)
  const read=name=>JSON.parse(fs.readFileSync(regular(path.join(dir,name)),'utf8'))
  const history=verifyCatalog(read(`versions-v${prior}.json`),publicKey,prior).rows
  const baselines=[]
  for(const from of requested.size?requested:[prior]){
    if(!history.some(row=>row.version===from))throw Error(`差分基线 v${from} 不在当前正式版目录中`)
    const item=verifyManifest(read(`update-v${from}.json`),publicKey)
    if(item.from||item.version!==from)throw Error(`基线清单与 v${from} 完整包不匹配`)
    baselines.push(item)
  }
  return {history,baselines}
}

// The initial full release has no predecessor. Every later index carries all
// subsequent Stable notes, regardless of which delta bases were requested.
function releaseHistory(dir,history,described,publicKey,signer){
  const {version,sha256,notes}=described
  const entries=[{version,body:notes}]
  if(history.length>1){
    const prior=history[0].version
    const read=name=>JSON.parse(fs.readFileSync(regular(path.join(dir,name)),'utf8'))
    const manifest=verifyManifest(read(`update-v${prior}.json`),publicKey)
    const previous=verifyHistory(read(historyName(prior)),publicKey,manifest)
    if(previous.entries.length!==history.length-1||previous.entries.some((row,i)=>row.version!==history[i].version)){
      throw Error('上版签名说明与正式版本目录不一致')
    }
    entries.push(...previous.entries)
  }
  const fields={version,sha256,entries}
  const index=verifyHistory({...fields,signature:signer(historyBytes(fields))},publicKey,described)
  const text=JSON.stringify(index)+'\n'
  if(Buffer.byteLength(text)>8*1024*1024)throw Error('正式版更新说明超过客户端下载上限')
  return text
}

async function buildDelta(stage,work,previous,full,tree){
  const from=previous.version,version=full.version
  // Read only the signed, previously distributed ZIP. Never use a working
  // installation, which may have local files or have been modified in place.
  fs.mkdirSync(work)
  const archive=path.join(work,'package.zip')
  fs.copyFileSync(regular(path.join(release,previous.file)),archive,fs.constants.COPYFILE_EXCL)
  if(await hashFile(archive)!==previous.sha256)throw Error('基线完整包与签名不匹配')
  const base=await unpackRelease({work,manifest:previous})
  const file=deltaName(version,from),dest=path.join(stage,file)
  await createDelta({base,target:source,dest})
  if(fs.statSync(dest).size>=full.size)return []
  const restored=path.join(work,'restored')
  await applyDelta({base,dest,root:restored})
  if(await digestTree(restored)!==tree)throw Error('增量重建与目标程序不一致，已停止发布')
  const delta=await manifestFor(dest,version,file,{from,fullSha256:full.sha256,tree})
  const index=deltaIndex(from)
  fs.writeFileSync(path.join(stage,index),JSON.stringify(delta,null,2)+'\n')
  console.log(`增量包 v${from} → v${version}，${delta.size} 字节，重建与完整目录一致`,file,index)
  return [file,index]
}

async function verifyBaseline(stage,previous,manifest,tree){
  const work=path.join(stage,'base-'+previous.version)
  const delta=await buildDelta(stage,work,previous,manifest,tree)
  await fs.promises.rm(work,{recursive:true,force:true})
  if(!delta.length)return []
  await require('./verify-release.cjs').verify(previous.version,stage)
  return delta
}

async function main(args) {
  if(process.platform!=='win32')throw Error('请在 Windows 上生成发布包')
  if(args.length===1&&args[0]==='--init')return initialize()
  const requested=new Set()
  let full=true
  for(let i=0;i<args.length;i++){
    if(args[i]==='--delta-only'&&full){full=false;continue}
    const from=args[i+1]
    if(args[i]!=='--from'||!versionPattern.test(from))throw Error('用法：node tools/engine/publish.cjs [--init | [--delta-only] [--from x.y.z ...]]')
    i++
    if(requested.has(from))throw Error('重复的差分基线 v'+from)
    requested.add(from)
  }
  if(!stat(privateFile)||!stat(publicFile))throw Error('缺少签名密钥。仅首次发布时在组装前运行 node tools/engine/publish.cjs --init')
  directory(signing)
  regular(privateFile)
  regular(publicFile)
  const version=packageVersion()
  const {history,baselines}=releasePlan(release,version,full,requested,require(publicFile))
  const file=`revar_forge-v${version}-windows-x64.zip`
  const stage=fs.mkdtempSync(path.join(release,'.publish-'))
  try {
    const archive=path.join(stage,file)
    const json=path.join(stage,'update.json')
    zip(archive)
    const manifest=await manifestFor(archive,version,file)
    const retained=`update-v${version}.json`
    const text=JSON.stringify(manifest,null,2)+'\n'
    fs.writeFileSync(json,text)
    fs.writeFileSync(path.join(stage,retained),text)
    const notes=fs.readFileSync(path.join(root,'src/release-notes.txt'),'utf8').replace(/\r\n?/g,'\n').trim()
    const described=signFields({...manifest,notes})
    fs.writeFileSync(path.join(stage,'update-v2.json'),JSON.stringify(described,null,2)+'\n')
    const base=path.join(stage,BASE_FILE)
    execFileSync(process.execPath,[path.join(__dirname,'nightly.cjs'),'base',source,base],{windowsHide:true,stdio:'inherit'})
    const baseline=await manifestFor(base,version,BASE_FILE)
    fs.writeFileSync(path.join(stage,'nightly-base.json'),JSON.stringify(baseline,null,2)+'\n')
    const files=[retained,'update-v2.json',BASE_FILE,'nightly-base.json']
    if(history.length){
      const name=historyName(version)
      fs.writeFileSync(path.join(stage,name),releaseHistory(release,history,described,require(publicFile),signMessage))
      files.push(name)
    }
    const tree=baselines.length?await digestTree(source):null
    if(baselines.length===1){
      const delta=await verifyBaseline(stage,baselines[0],manifest,tree)
      if(!delta.length)console.log('差分不小于完整包，仅发布完整包')
      files.push(...delta)
    }else if(baselines.length){
      // Each historical client must run in its own process, with its own module cache.
      const parallel=Math.min(24,require('node:os').availableParallelism(),baselines.length)
      for(let offset=0;offset<baselines.length;offset+=parallel){
        const batch=baselines.slice(offset,offset+parallel)
        const results=await Promise.allSettled(batch.map(async previous=>{
          const {stdout}=await run(process.execPath,['-e',
            'require("./publish.cjs").verifyBaseline(...JSON.parse(process.argv[1])).then(files=>{if(!files.length)throw Error("差分不小于完整包")})',
            JSON.stringify([stage,previous,manifest,tree])],{cwd:__dirname,windowsHide:true})
          console.log(stdout.trim())
          return [deltaName(version,previous.version),deltaIndex(previous.version)]
        }))
        for(const result of results){
          if(result.status==='rejected')throw result.reason
          files.push(...result.value)
        }
      }
    }
    const deltas=baselines.map(m=>m.version).filter(from=>files.includes(deltaIndex(from)))
    const catalog=releaseCatalog(history,version,full,deltas,require(publicFile),signMessage)
    for(const name of ['versions.json',`versions-v${version}.json`]){
      fs.writeFileSync(path.join(stage,name),catalog)
      files.push(name)
    }
    console.log('请随更新清单发布 versions.json',full?'及完整 ZIP':'，本次只发布增量，ZIP 留在本地')
    for(const name of [file,...files,'update.json'])fs.renameSync(path.join(stage,name),path.join(release,name))
    console.log('已完成压缩和签名验证',path.join(release,file),path.join(release,'update.json'))
  } finally { fs.rmSync(stage,{recursive:true,force:true}) }
}

if(require.main===module)main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1})
module.exports={verifyBaseline,releasePlan,releaseCatalog,releaseHistory}
