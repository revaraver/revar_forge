'use strict'
// Only render a template supplied by the user. Never execute it here.
const fs=require('node:fs')
const path=require('node:path')
function generate(source,storage){
  if(!source||!path.isAbsolute(storage)||/[$\r\n]/.test(storage))throw Error('请指定本地适配器模板和绝对数据路径')
  const file=path.join(storage,'forge.agent.mjs')
  const dir=path.join(storage,'home','.omp','agent').split(path.sep).join('/')
  const template=fs.readFileSync(source,'utf8')
  if(!template.includes("'__FORGE_AGENT_DIR__'"))throw Error('模板缺少 Forge 配置路径标记')
  const content=template.replace("'__FORGE_AGENT_DIR__'",()=>JSON.stringify(dir))
  fs.mkdirSync(storage,{recursive:true})
  try {fs.writeFileSync(file,content,{flag:'wx'})}catch(error){
    if(error.code!=='EEXIST')throw error
    if(!fs.lstatSync(file).isFile()||fs.readFileSync(file,'utf8')!==content)throw Error('已保留现有适配器 '+file)
  }
  return file
}
if(require.main===module){
  const storage=process.env.FORGE_PRIVATE_ROOT??path.resolve(__dirname,'..','revar_forge-data')
  const rel=path.relative(__dirname,storage)
  if(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep))throw Error('数据必须放在程序包之外')
  console.log(generate(process.argv[2],storage))
}
module.exports={generate}
