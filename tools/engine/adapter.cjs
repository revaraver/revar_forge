'use strict'
const fs = require('node:fs')
const path = require('node:path')
function template() {
  const icon = fs.readFileSync(path.join(__dirname,'../../artwork/brand/echo.svg'),'base64')
  return fs.readFileSync(path.join(__dirname,'forge.agent.mjs'),'utf8')
    .replace('__FORGE_ICON__','data:image/svg+xml;base64,'+icon)
}
const agentDir=storage=>path.join(storage,'home','.omp','agent')
function adapter(storage, source=template()) {
  if (!path.isAbsolute(storage) || /[$\r\n]/.test(storage)) throw Error('请为 Magpie 指定不含变量的绝对路径')
  const dir = agentDir(storage).split(path.sep).join('/')
  return source.replace("'__FORGE_AGENT_DIR__'",()=>JSON.stringify(dir))
}

// Run with the packaged Node outside Magpie. Neither plugin registration nor
// generating this file needs to launch Forge or initialize its user database.
function generate(base, storage=path.resolve(base,'..','revar_forge-data')) {
  const source=fs.readFileSync(path.join(base,'resources/forge.agent.mjs.in'),'utf8')
  const text=adapter(storage,source)
  const relative=path.relative(base,storage)
  if (!path.isAbsolute(relative) && relative!=='..' && !relative.startsWith('..'+path.sep)) throw Error('独立数据必须放在程序包之外')
  const file=path.join(storage,'forge.agent.mjs')
  fs.mkdirSync(agentDir(storage),{recursive:true})
  try { fs.writeFileSync(file,text,{flag:'wx'}) } catch (error) {
    if (error.code!=='EEXIST') throw error
    if (!fs.lstatSync(file).isFile() || fs.readFileSync(file,'utf8')!==text) throw Error('已保留现有适配器。请先移走后重新生成 '+file)
  }
  return file
}
if (require.main===module) {
  const file=generate(__dirname,process.env.FORGE_PRIVATE_ROOT)
  console.log("magpie plugin add '"+file.replaceAll("'","''")+"'")
}
module.exports = {adapter,template,generate}
