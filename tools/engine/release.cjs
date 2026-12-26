'use strict'
const fs=require('node:fs')
const path=require('node:path')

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
module.exports={destination,copier,application,checkProgram,windows,runtimeFile}
