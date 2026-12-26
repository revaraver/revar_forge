'use strict'
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net')
const {once}=require('node:events'),assert=require('node:assert/strict')
const {privateProfile,openDaemon,until}=require('./empty-chat-smoke.cjs')
async function main(){
  const plugin='director-hub-agent',source=path.resolve(__dirname,'../plugins',plugin)
  if(!fs.existsSync(source))return console.log(`Skipped MCP session integration: optional ${plugin} is not installed`)
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-mcp-session-'))
  const data=path.join(base,'data'),cwd=path.join(base,'project'),work=path.join(base,'work')
  const dummy=net.createServer(s=>s.destroy())
  let daemon
  try{
    dummy.listen(0,'127.0.0.1');await once(dummy,'listening')
    const port=String(dummy.address().port)
    privateProfile(base,cwd,data,Number(port))
    Object.assign(process.env,{FLOW_MCP_PORT:port,FORGE_DIRECTOR_PORT:port,FORGE_COMFY_PORT:port})
    daemon=await openDaemon(data,()=>{})
    const {call}=daemon
    const {projectId}=await call('projectEdit',{action:'create',name:'MCP',cwd})
    const {id}=await call('createEmptyConversation',{cwd,projectId})
    const {path:dir}=await call('pluginInstall',{path:source})
    assert.equal(dir,path.join(data,'plugins',plugin))
    const set=ai=>call('scopeUpdate',{id,cwd,scope:'session',patch:{pluginDirs:{work},plugins:{[plugin]:{ai,path:dir}}}})
    const overview=()=>call('mcpOverview',{id,cwd})
    const director=data=>data.sessions.find(s=>s.id===id)?.servers?.find(s=>s.name==='director')
    await set(true)
    await call('connect',{id,sid:id,cwd})
    const first=await overview()
    assert.equal(first.rows.find(r=>r.plugin===plugin).enabled,true)
    console.log('Initial Director registration',director(first)?.tools.length,first.sessions[0]?.servers?.length)
    await until('director tools in worker',async()=>director(await overview())?.tools.length>=4,10000)
    await set(false)
    const before=await overview()
    assert.equal(before.rows.find(r=>r.plugin===plugin).enabled,false)
    assert(director(before)?.tools.length>=4)
    await call('release',{id})
    await call('connect',{id,sid:id,cwd})
    const after=await overview()
    assert(Array.isArray(after.sessions[0].servers));assert(!director(after))
    console.log('Live private OMP tools, settings drift and unload on reconnect verified')
  }finally{
    try{await daemon?.close()}finally{dummy.close();process.chdir(original);await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:150})}
  }
}
main().catch(e=>{console.error(String(e.stack).slice(0,600));process.exitCode=1})
