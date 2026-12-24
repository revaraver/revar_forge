'use strict'
// Installed in win-runtime/resources/app. Only isolated smoke tests load workspace code.
const path=require('node:path')
const fs=require('node:fs')
const root=path.resolve(__dirname,'../../..')
const {FORGE_RELAUNCH_FIXTURE:fixture,HOME,USERPROFILE,FORGE_DATA}=process.env
const smoke=process.argv.includes('--forge-relaunch-smoke')||!!fixture
if(smoke){
  if(!fixture||!path.basename(fixture).startsWith('forge-relaunch-')||HOME!==fixture||USERPROFILE!==fixture||FORGE_DATA!==path.join(fixture,'data'))process.exit(2)
  process.on('uncaughtException',error=>{
    fs.writeFileSync(path.join(fixture,'failure.txt'),String(error.stack||error).slice(0,1600))
    process.exit(1)
  })
  process.on('unhandledRejection',error=>{throw error})
  process.chdir(root)
  if(!process.env.FORGE_NODE){
    const dirs=(process.env.PATH||'').split(path.delimiter).map(dir=>dir.trim().replace(/^"|"$/g,'')).filter(dir=>path.isAbsolute(dir))
    const node=dirs.map(dir=>path.join(dir,'node.exe')).find(file=>fs.statSync(file,{throwIfNoEntry:false})?.isFile())
    if(!node)throw Error('revar Forge 需要 Node.js 26。请设置 FORGE_NODE 或将 Node.js 加入 PATH。')
    process.env.FORGE_NODE=node
  }
  require(path.join(root,'backend/relaunch-smoke.cjs'))
}else{
  const {app}=require('electron')
  const cwd=path.join(root,'.forge-runtime-standalone')
  const exe=path.join(cwd,'revar_forge.exe')
  const fail=error=>{
    console.error('无法启动 revar Forge 独立版',exe,error.message)
    try{fs.writeFileSync(path.join(root,'forge-startup-error.log'),String(error.message).slice(0,800))}catch{}
    app.exit(1)
  }
  try{
    if(!fs.statSync(exe,{throwIfNoEntry:false})?.isFile())throw Error('未找到独立版可执行文件。')
    const child=require('node:child_process').spawn(exe,[],{cwd,detached:true,stdio:'ignore'})
    child.once('error',fail)
    child.once('spawn',()=>{
      child.unref()
      app.exit(0)
    })
  }catch(error){fail(error)}
}
