'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {createHash}=require('node:crypto')
const {root,cache,verify,lock:upstream}=require('./prepare.cjs')
const primary=require('./primary-lock.json')
if(primary.revision!==upstream.revision||primary.upstreamSha256!==upstream.sha256)throw Error('需先重新验证 Forge 存储补丁')
verify(path.join(__dirname,'forge-sql.patch'),primary.patchSha256)
const lock={...upstream,...primary}
const {buildSync}=require('esbuild')
const {execFileSync}=require('node:child_process')
const {adapter,template}=require('./adapter.cjs')
const pack=require('./release.cjs')
const args=process.argv.slice(2)
const release=args.includes('--release')
const candidate=args.includes('--candidate')
const sync=args.includes('--sync')
const marker='.forge-standalone'
const output=release?pack.destination(root,args):path.join(root,candidate?'.forge-runtime-next':'.forge-runtime-standalone')
if(candidate&&sync)throw Error('请单独构建待切换的完整包')
if(!candidate&&fs.existsSync(path.join(output,'.forge-update','launch.cjs')))throw Error('独立版已准备升级。请等待任务空闲后在设置 → 运行状态中完整重启，再同步后续改动。')
const app=path.join(root,'win-runtime')
const installed=sync&&JSON.parse(fs.readFileSync(path.join(output,'runtime','lock.json')))
const distributed=release||(sync?installed.sha256===primary.releaseSha256:!fs.existsSync(path.join(cache,lock.executable)))
if(distributed)lock.sha256=primary.releaseSha256
const source=path.join(cache,distributed?'release':'',lock.executable)
const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex')
if(process.platform!=='win32'||process.arch!=='x64'||process.versions.node!==lock.nodeVersion)throw Error(`请使用 Node ${lock.nodeVersion} Windows x64`)
if(sync){
  if(installed.revision!==lock.revision||installed.sha256!==lock.sha256) throw Error('引擎版本已变化，请重新构建独立版')
  verify(path.join(output,'runtime/omp',lock.executable),lock.sha256)
  verify(path.join(output,'runtime/node/node.exe'),lock.nodeSha256)
}else{
  verify(process.execPath,lock.nodeSha256)
  verify(source,lock.sha256)
  fs.accessSync(path.join(app,'revar_forge.exe'))
  fs.accessSync(path.join(app,'.revar-forge-runtime'))
}
if(fs.existsSync(output)&&!fs.existsSync(path.join(output,marker)))throw Error('独立版输出目录已被占用')
function assemble(stage) {
  const copy=release?pack.copier(root,stage):
    (from,to=from,filter)=>fs.cpSync(path.resolve(root,from),path.join(stage,to),{recursive:true,filter})
  for(const file of ['desktop.cjs','preload.cjs','panel-preload.cjs','artwork/brand/revar_forge.ico','src/attachmentPaths.mjs'])copy(file)
  for(const license of ['GoogleSansFlex-OFL.txt','SmileySans-OFL.txt'])copy('src/fonts/'+license,'dist-v2/assets/'+license)
  const pkg=pack.application(root,stage,copy,release)
  if(sync && args.includes('--test-ui'))fs.cpSync(path.join(stage,'dist-v2'),path.join(root,'dist-v2'),{recursive:true})
  pack.plugins(root,copy,release)
  require('./magpie-plugins.cjs').stage(stage)
  // Profile sharing reads YAML in the desktop process, also on existing local installs.
  const yaml='node_modules/yaml'
  copy(yaml,yaml,file=>{
    const rel=release?file:path.relative(path.join(root,yaml),file).split(path.sep).join('/')
    return !rel||pack.runtimeFile('yaml',rel)
  })
  // Replace only the location provider in the assembled copy, never the development install.
  fs.writeFileSync(path.join(stage,'backend/locations.cjs'),"'use strict'\nmodule.exports=require('./engine.cjs').activate()\n")
  copy('tools/engine/launch.cjs','resources/app/launch.cjs')
  for(const name of ['fomp.cmd','fomp.cjs'])copy('tools/engine/'+name,name)
  copy('tools/engine/fomp.cmd','rf.cmd')
  if(release){
    copy('LICENSE')
    copy('Notice')
    copy('README.md')
    copy('tools/engine/adapter.cjs','magpie-adapter.cjs')
    fs.writeFileSync(path.join(stage,'resources/forge.agent.mjs.in'),template())
    pack.windows(copy)
    const editor=path.join(root,'tools/windows/node_modules/rcedit/bin/rcedit-x64.exe')
    execFileSync(editor,[path.join(stage,'revar_forge.exe'),'--set-file-version',pkg.version,'--set-product-version',pkg.version],{windowsHide:true})
    const {name,productName,main}=JSON.parse(fs.readFileSync(path.join(app,'resources/app/package.json'),'utf8'))
    fs.writeFileSync(path.join(stage,'resources/app/package.json'),JSON.stringify({name,productName,version:pkg.version,main},null,2)+'\n')
  }else{
    const storage=process.env.FORGE_PRIVATE_ROOT ?? path.join(root,'revar_forge-data')
    fs.writeFileSync(path.join(stage,'forge.agent.mjs'),adapter(storage))
    if(!sync){
      copy('node_modules/diff')
      copy('node_modules/node-addon-api')
      copy('node_modules/node-pty','node_modules/node-pty',file=>{
        const rel=path.relative(path.join(root,'node_modules/node-pty'),file).split(path.sep).join('/')
        return !rel||/^(lib|prebuilds|build|LICENSE|package.json)(\/|$)/.test(rel)&&!/(?:\.pdb|\.map|\.test\.js)$|^prebuilds\/(?!win32-x64)/.test(rel)
      })
      for(const name of fs.readdirSync(app))if(name!=='resources'&&!name.startsWith('.'))copy(path.join(app,name),name)
      copy('win-runtime/resources/app/package.json','resources/app/package.json')
    }
  }
  if(sync){
    require('./sync-shell.cjs').stageShell(output,stage)
  }else{
    require('./elevation-manifest.cjs').setExecutionLevel(path.join(stage,'revar_forge.exe'))
    copy(process.execPath,'runtime/node/node.exe')
    copy(path.join(path.dirname(process.execPath),'LICENSE'),'runtime/node/LICENSE')
    copy(source,'runtime/omp/'+lock.executable)
    copy('tools/engine/LICENSE.omp','runtime/omp/LICENSE')
  }
  copy('tools/engine/pinned.yml','runtime/pinned.yml')
  const extension=path.join(stage,'runtime/forge-compaction.ts')
  buildSync({absWorkingDir:root,entryPoints:[path.join(root,'backend/forge-compaction.ts')],platform:'node',format:'esm',external:['@oh-my-pi/*'],bundle:true,outfile:extension})
  const manifest={...lock,policySha256:sha(path.join(stage,'runtime/pinned.yml')),extensionSha256:sha(extension),
    bundledResources:require('../../backend/bundled-extensions.cjs').bundledDigests(stage)}
  if(release){
    fs.writeFileSync(path.join(stage,marker),lock.revision+'\n')
    require('./third-party.cjs').generate(stage)
    manifest.managedRoots=fs.readdirSync(stage).sort()
  }
  fs.writeFileSync(path.join(stage,'runtime/lock.json'),JSON.stringify(manifest,null,2)+'\n')
  if(sync){
    // Publish assets before the HTML entry. Old asset names still serve open windows.
    const files=fs.readdirSync(stage,{recursive:true}).filter(name=>fs.statSync(path.join(stage,name)).isFile())
    const rank=file=>file===path.join('dist-v2','index.html')?2:file===path.join('runtime','lock.json')?1:
      file.startsWith('backend'+path.sep+'forge-')?-1:0
    for(const file of files.sort((a,b)=>rank(a)-rank(b))){
      const dest=path.join(output,file), from=path.join(stage,file)
      if(fs.existsSync(dest)&&sha(dest)===sha(from))continue
      fs.mkdirSync(path.dirname(dest),{recursive:true})
      fs.renameSync(from,dest)
    }
    console.log('已同步独立版业务代码，未移动运行程序',output)
    return
  }
  verify(path.join(stage,'runtime/omp',lock.executable),lock.sha256)
  if(release)verify(path.join(stage,'runtime/node/node.exe'),lock.nodeSha256)
  if(!release)fs.writeFileSync(path.join(stage,marker),lock.revision+'\n')
  const previous=stage+'-previous'
  if(fs.existsSync(output))fs.renameSync(output,previous)
  try { fs.renameSync(stage,output) } catch(error) {
    if(fs.existsSync(previous))fs.renameSync(previous,output)
    throw error
  }
  if(fs.existsSync(previous))console.log('上一构建保留在',previous)
  console.log('独立版',output)
}

async function build(){
  const stage=fs.mkdtempSync(path.join(root,'.forge-runtime-stage-'))
  try {
    const outDir=path.join(stage,'dist-v2')
    if(release){
      // A checkout's public/ and local Vite configuration are not release inputs.
      const {build}=await import('vite')
      await build({root,base:'./',configFile:false,envFile:false,envPrefix:[],publicDir:false,build:{outDir}})
    }else{
      const fonts=path.join(root,'public','fonts.local')
      const localFonts=fs.existsSync(fonts)?fs.readdirSync(fonts).filter(name=>/^[a-z-]+\.ttf$/.test(name)).map(name=>name.slice(0,-4)):[]
      execFileSync(process.execPath,['node_modules/vite/bin/vite.js','build','--base=./','--outDir',outDir],{
        cwd:root,windowsHide:true,stdio:'inherit',env:{...process.env,VITE_LOCAL_FONTS:localFonts.join(',')}
      })
    }
    assemble(stage)
  } finally { fs.rmSync(stage,{recursive:true,force:true}) }
}
build().catch(error=>{console.error(error);process.exitCode=1})
