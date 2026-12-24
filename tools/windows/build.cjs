'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {execFileSync}=require('node:child_process')
const root=path.resolve(__dirname,'../..')
const {version,name}=require('../../package.json')
const title='revar Forge',file=`${name}.exe`
const icon=path.join(root,'artwork','brand',`${name}.ico`)
const src=path.dirname(require('electron'))
const output=path.join(root,'win-runtime')
const rcedit=path.join(__dirname,'node_modules','rcedit','bin',process.arch==='ia32'?'rcedit.exe':'rcedit-x64.exe')
if(process.platform!=='win32')throw Error('请在 Windows 中运行')
if(!fs.existsSync(rcedit))throw Error('请先运行 npm ci --prefix tools/windows --ignore-scripts')
for(const item of [icon,path.join(root,'dist-v2','index.html'),path.join(src,'electron.exe')])fs.accessSync(item)
const marker='.revar-forge-runtime'
if(fs.existsSync(output)&&!fs.existsSync(path.join(output,marker)))throw Error('输出目录不是本脚本生成的，已保留原目录')
const staging=fs.mkdtempSync(path.join(root,'.forge-runtime-'))
const old=staging+'-previous'
const run=(cmd,args)=>execFileSync(cmd,args,{cwd:root,windowsHide:true,timeout:60000,encoding:'utf8'})
try{
  // Always edit a separate copy. Leave npm's original Electron usable by the CMD.
  fs.cpSync(src,staging,{recursive:true,filter:source=>path.basename(source)!=='default_app.asar'})
  const exe=path.join(staging,file)
  fs.renameSync(path.join(staging,'electron.exe'),exe)
  const fields={FileDescription:title,ProductName:title,InternalName:name,OriginalFilename:file,CompanyName:'revar'}
  run(rcedit,[exe,'--set-icon',icon,'--set-file-version',version,'--set-product-version',version,
    ...Object.entries(fields).flatMap(([key,value])=>['--set-version-string',key,value])])
  const app=path.join(staging,'resources','app')
  fs.mkdirSync(app,{recursive:true})
  fs.writeFileSync(path.join(app,'package.json'),JSON.stringify({name,productName:title,version,main:'launch.cjs'},null,2)+'\n')
  fs.copyFileSync(path.join(__dirname,'launch.cjs'),path.join(app,'launch.cjs'))
  fs.writeFileSync(path.join(staging,marker),require('electron/package.json').version+'\n')
  if(fs.existsSync(output))fs.renameSync(output,old)
  try{fs.renameSync(staging,output)}catch(error){
    if(fs.existsSync(old))fs.renameSync(old,output)
    throw error
  }
  if(fs.existsSync(old))fs.rmSync(old,{recursive:true,force:true})
  console.log('Built',path.join(output,file),version)
  // Leave shortcuts untouched even when this shell is built before the standalone app.
}finally{if(fs.existsSync(staging))fs.rmSync(staging,{recursive:true,force:true})}
