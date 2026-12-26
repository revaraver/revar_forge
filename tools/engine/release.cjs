'use strict'
const fs=require('node:fs')
const path=require('node:path')
const migrationDir=path.join('plugins','migrated-omp')
const migrationFile=path.join(migrationDir,'resources.json')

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
    // Keep same-named entry points from different plugins in separate packages.
    const [tree,id]=from.split(/[\\/]/)
    if(tree==='plugins' && !path.relative(stage,dest).startsWith(path.join(tree,id)+path.sep)){
      throw Error(`插件发布路径错误 ${from} → ${to}`)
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
  if(!release){
    // Sync replaces individual files. Always write the merged manifest, even
    // when removing a local allowlist, so no previous names survive a sync.
    const {readLocalSkills}=require('../../backend/omp-resources.cjs')
    const manifest=JSON.parse(fs.readFileSync(path.join(root,migrationFile),'utf8'))
    manifest.skills=readLocalSkills(path.join(root,migrationDir))
    fs.mkdirSync(path.join(stage,migrationDir),{recursive:true})
    fs.writeFileSync(path.join(stage,migrationFile),JSON.stringify(manifest,null,2)+'\n')
  }
  for(const file of fs.readdirSync(path.join(root,'backend'))){
    if(!/\.(cjs|mjs|ts)$/.test(file)||/(?:smoke|\.test\.|^locations\.cjs$)/.test(file))continue
    if(release&&(!/^[a-z][a-z0-9-]*\.(cjs|mjs|ts)$/.test(file)||/(?:^|-)(?:test|spec|perf)[-.]/.test(file)))continue
    copy('backend/'+file)
  }
  return pkg
}

// Explicit files keep checkout-local plugin configuration, dependencies and
// generated media out of public builds, even in a source archive without Git.
const mcp=skill=>['mcp.json',`skills/${skill}/SKILL.md`]
const comfyPresets=['styles','voices']
const managed={
  'conversation-memo':['archive.cjs','index.cjs','sidecars/memo_panel/sidecar.json'],
  'project-archive':[
    'catalog.cjs','cli.cjs','snapshot.cjs','github.cjs','skills/project-archive/SKILL.md',
    ...['sidecar.json','main.mjs','index.html'].map(file=>'sidecars/projects/'+file)
  ],
  'desktop-context':['sidecars/context/sidecar.json'],
  'local-comfyui':[
    ...mcp('local-comfyui'),'comfy.mjs','jobs.mjs','local.mjs','main.mjs','nodes.mjs',
    'recipes.mjs','records.mjs','runtime.mjs','stdio.mjs',
    'native-tools.mjs',
    ...['index.html','live.mjs','main.mjs','sidecar.json'].map(file=>'sidecars/comfy_monitor/'+file),
    ...['01_minimax_h3_image','02_t2i_moss','03_t2i_illustrious','04_inpaint_diff','05_cutout_birefnet',
      '06_video_minimax_h3','07_edit_moss','08_music_minimax3','09_music_acestep15','10_music_yue2',
      '11_music_stable_audio3','12_voice_design_qwen3','13_t2i_krea2',...comfyPresets].map(name=>'templates/'+name+'.json')
  ],
  'fish-speech-agent':[...mcp('fish-speech'),'local.mjs','main.mjs','stdio.mjs'],
  'director-hub-agent':[...mcp('director-hub'),'client.mjs','hub.mjs','index.html','main.mjs','stdio.mjs','studio.mjs'],
  'google-flow-agent':[...mcp('google-flow'),'config.mjs','main.mjs','studio.mjs'],
  'obsidian-agent':[...mcp('obsidian'),'http.mjs','main.mjs'],
  'colab-mcp-agent':[...mcp('colab-mcp'),'http.mjs','main.mjs'],
  'chrome-devtools-plugin':[...mcp('chrome-devtools'),'main.mjs'],
  'wt-bridge':[...mcp('wt-bridge'),'start.py']
}
function plugins(root,copy,release) {
  for(const [name,files] of Object.entries(managed)){
    const dir=path.join('plugins',name)
    if(!fs.existsSync(path.join(root,dir,'plugin.json')))continue
    if(release){
      for(const file of ['plugin.json',...files])copy(path.join(dir,file))
      if(name==='local-comfyui')copy(path.join(dir,'native-release.mjs'),path.join(dir,'native-bridge.mjs'))
    }else{
      copy(dir,dir,file=>{
        const base=path.basename(file)
        if(['node_modules','.git','__pycache__'].includes(base)||base.startsWith('.env'))return false
        if(name==='local-comfyui'&&path.basename(path.dirname(file))==='templates'){
          const preset=path.parse(base)
          if(/\.local$/i.test(base)||preset.ext==='.json'&&comfyPresets.includes(preset.name))return false
        }
        return true
      })
      // Always stage a JSON file, including on the first sync after removing a local preset.
      if(name==='local-comfyui')for(const preset of comfyPresets){
        const base=path.join(dir,'templates',preset),local=base+'.local',json=base+'.json'
        copy(fs.existsSync(path.join(root,local))?local:json,json)
      }
    }
  }
  // Migration resources are installed on demand and are not an AI plugin.
  if(!release){
    for(const name of ['extensions','opt-in-extensions','settings-zh-dict.json'])copy(path.join(migrationDir,name))
    return
  }
  const dest=copy(migrationFile)
  const manifest=JSON.parse(fs.readFileSync(dest,'utf8'))
  manifest.skills=[]
  fs.writeFileSync(dest,JSON.stringify(manifest,null,2)+'\n')
  for(const [subdir,files] of [['extensions',manifest.extensions],['opt-in-extensions',manifest.optInExtensions],['',manifest.files]]){
    for(const file of files){
      if(!/^[a-z][\w-]*\.(ts|json)$/.test(file))throw Error('无效的迁移资源文件名')
      copy(path.join(migrationDir,subdir,file))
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
module.exports={destination,copier,application,plugins,windows,runtimeFile}
