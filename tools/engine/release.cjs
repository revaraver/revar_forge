'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {isDeepStrictEqual}=require('node:util')

function destination(root,args) {
  if(args.length!==1 || args[0]!=='--release')throw Error('请单独使用 --release 构建发布包')
  const dir=path.join(root,'.forge-runtime-release')
  const output=path.join(dir,'revar_forge')
  // A junction must never make the publish rename operate on a live install.
  for(const name of [dir,output]){
    const stat=fs.lstatSync(name,{throwIfNoEntry:false})
    if(stat&&!stat.isDirectory())throw Error('发布目录被占用或存在目录联接 '+name)
  }
  fs.mkdirSync(dir,{recursive:true})
  return output
}

// Inspect only the backup just moved by this build. Never follow links, even
// through runtime/ to read the manifest or inside an otherwise managed root.
function checkPrevious(dir) {
  function read(file){
    const name=path.join(dir,file),stat=fs.lstatSync(name)
    if(!stat.isFile()||stat.nlink!==1)throw Error('不是独立的普通文件 '+file)
    return fs.readFileSync(name,'utf8')
  }
  if(!fs.lstatSync(dir).isDirectory()||!fs.lstatSync(path.join(dir,'runtime')).isDirectory())throw Error('发布目录异常')
  const pkg=JSON.parse(read('package.json'))
  const lock=JSON.parse(read('runtime/lock.json'))
  if(pkg.name!=='revar_forge'||pkg.forgeChannel!=='release'||lock.localBuild||read('.forge-standalone').trim()!==lock.revision)
    throw Error('无法确认上一构建为发布包')
  if(!isDeepStrictEqual(fs.readdirSync(dir).sort(),lock.managedRoots))throw Error('目录内容与发布清单不符')
  function checkFiles(folder){
    for(const name of fs.readdirSync(folder)){
      const file=path.join(folder,name),stat=fs.lstatSync(file)
      if(stat.isDirectory())checkFiles(file)
      else if(!stat.isFile()||stat.nlink!==1)throw Error('包含链接或特殊文件 '+file)
    }
  }
  checkFiles(dir)
}

function replaceRelease(root,stage) {
  const output=destination(root,['--release']),previous=stage+'-previous'
  if(path.dirname(stage)!==root||!/^\.forge-runtime-stage-[a-zA-Z0-9]{6}$/.test(path.basename(stage)))throw Error('发布暂存目录异常')
  const saved=fs.existsSync(output)
  if(saved){
    if(fs.lstatSync(previous,{throwIfNoEntry:false}))throw Error('备份路径已被占用 '+previous)
    fs.renameSync(output,previous)
  }
  try{
    if(!fs.lstatSync(stage).isDirectory())throw Error('发布暂存目录不能是链接')
    fs.renameSync(stage,output)
  }catch(error){
    if(saved)fs.renameSync(previous,output)
    throw error
  }
  if(saved){
    try{
      checkPrevious(previous)
      fs.rmSync(previous,{recursive:true,maxRetries:3})
    }catch(error){console.warn('上一构建保留在',previous,error.message)}
  }
}

function copier(root,stage) {
  const physical=fs.realpathSync.native(root)
  return (from,to=from,filter)=>{
    const src=path.resolve(root,from),dest=path.join(stage,to)
    for(const name of [path.relative(root,src),path.relative(stage,dest)]){
      if(pluginPath.test(name))throw Error('程序包不能包含插件 '+name)
    }
    // Reject junctions in parent directories as well as links at the leaf.
    if(!path.isAbsolute(from)&&path.relative(path.resolve(physical,from),fs.realpathSync.native(src)))throw Error('不能发布链接 '+from)
    // Directory recursion is reserved for explicitly filtered runtime trees.
    if(!filter){
      if(!fs.lstatSync(src).isFile())throw Error('发布输入必须是普通文件 '+from)
      fs.mkdirSync(path.dirname(dest),{recursive:true})
      fs.copyFileSync(src,dest)
      return dest
    }
    fs.cpSync(src,dest,{recursive:true,filter:file=>{
      const rel=path.relative(src,file).split(path.sep).join('/')
      if(rel&&!filter(rel))return false
      if(fs.lstatSync(file).isSymbolicLink())throw Error('不能发布链接 '+file)
      return true
    }})
  }
}

function application(root,stage,copy,release) {
  const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'))
  pkg.scripts={start:'.\\revar_forge.exe'}
  // All standalone builds share the engine marker. Only the public package
  // participates in release updates, including after a development sync.
  if(release)pkg.forgeChannel='release'
  else delete pkg.forgeChannel
  fs.writeFileSync(path.join(stage,'package.json'),JSON.stringify(pkg,null,2)+'\n')
  for(const file of fs.readdirSync(path.join(root,'backend'))){
    if(!/\.(cjs|mjs|ts)$/.test(file)||/(?:smoke|\.test\.|^locations\.cjs$)/.test(file))continue
    if(release&&(!/^[a-z][a-z0-9-]*\.(cjs|mjs|ts)$/.test(file)||/(?:^|-)(?:test|spec|perf)[-.]/.test(file)))continue
    copy('backend/'+file)
  }
  return pkg
}

const pluginPath=/^(?:plugins(?:[\\/]|$)|resources[\\/](?:magpie(?:[\\/]|$)|forge\.agent\.mjs\.in$)|forge\.agent\.mjs$)/i
function checkProgram(stage) {
  for(const name of fs.readdirSync(stage)) {
    if(pluginPath.test(name))throw Error('程序包不能包含插件 '+name)
    if(name.toLowerCase()==='resources')for(const file of fs.readdirSync(path.join(stage,name))){
      if(pluginPath.test(name+'/'+file))throw Error('程序包不能包含插件 '+file)
    }
  }
}

function runtimeFile(pkg,rel) {
  if(/^(?:LICENSE(?:\.md|\.txt)?|package\.json)$/i.test(rel))return true
  if(rel.split('/').includes('node_modules'))return false
  if(pkg==='node-addon-api')return rel==='index.js'
  if(pkg==='yaml')return /^dist(?:\/(?:[\w-]+|yaml-1\.1))*(?:\.js)?$/.test(rel)
  if(pkg==='diff')return /^libcjs(?:\/[\w-]+)*(?:\.js|\/package\.json)?$/.test(rel)
  if(pkg!=='node-pty')return false
  // node-pty can use the npm prebuild or the locally built Release binary.
  // Leave out node-gyp project files, intermediate objects and debug symbols.
  return /^lib(?:\/[\w-]+)*(?:\.js|\/package\.json)?$/.test(rel)||
    /^(?:prebuilds|build)$/.test(rel)||
    /^(?:prebuilds\/win32-x64|build\/Release)(?:\/(?:conpty|winpty))?(?:\/[\w-]+\.(?:node|dll|exe))?$/i.test(rel)
}
function windows(copy) {
  for(const name of ['diff','node-addon-api','node-pty']){
    const dir=path.join('node_modules',name)
    copy(dir,dir,rel=>runtimeFile(name,rel))
  }
  for(const file of ['revar_forge.exe','chrome_100_percent.pak','chrome_200_percent.pak','d3dcompiler_47.dll',
    'dxcompiler.dll','dxil.dll','ffmpeg.dll','icudtl.dat','libEGL.dll','libGLESv2.dll','LICENSES.chromium.html',
    'resources.pak','snapshot_blob.bin','v8_context_snapshot.bin','version','vk_swiftshader_icd.json',
    'vk_swiftshader.dll','vulkan-1.dll'])copy(path.join('win-runtime',file),file)
  copy('win-runtime/LICENSE','LICENSE.electron')
  copy('win-runtime/locales','locales',rel=>/^[a-z]{2,3}(?:-[A-Za-z0-9]+)?\.pak$/.test(rel))
}
module.exports={destination,replaceRelease,copier,application,checkProgram,windows,runtimeFile}
