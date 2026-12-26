'use strict'
const fs=require('node:fs'),path=require('node:path'),http=require('node:http')
const {spawn}=require('node:child_process')
const {randomUUID}=require('node:crypto')
const {setTimeout:delay}=require('node:timers/promises')
const {pluginScope}=require('./plugin-catalog.cjs')
const {directFile,managedPlugin}=require('./plugins.cjs')
const {pluginEnv}=require('./plugin-paths.cjs')

// A registered web UI is separate from the MCP transport. Never treat an
// imported manifest, an MCP URL or a renderer-supplied path as a launch command.
const web=new Map([
  ['google-flow-agent',{server:'flow',port:8787,variable:'FLOW_MCP_PORT',health:'/api/health',match:v=>v?.name==='flow-mcp'}],
  ['director-hub-agent',{server:'director',port:17920,variable:'FORGE_DIRECTOR_PORT',health:'/api/health',match:v=>v?.ok===true&&v.name==='director-hub-agent'}],
  ['local-comfyui',{server:'comfy',port:8188,variable:'FORGE_COMFY_PORT',health:'/system_stats',external:true,match:v=>!!v?.system&&Array.isArray(v.devices)}]
])
function health(spec){
  return new Promise(resolve=>{
    const request=http.get(spec.url+spec.health,{agent:false},response=>{
      let size=0,body=''
      response.setEncoding('utf8')
      response.on('data',chunk=>{if((size+=chunk.length)>65536)response.destroy();else body+=chunk})
      response.on('error',()=>resolve('unknown'))
      response.on('end',()=>{
        try{resolve(response.statusCode===200&&spec.match(JSON.parse(body))?'ready':'unknown')}
        catch{resolve('unknown')}
      })
      response.on('close',()=>resolve('unknown'))
    })
    const timer=setTimeout(()=>request.destroy(Error('timeout')),1000)
    request.on('close',()=>clearTimeout(timer))
    request.on('error',e=>resolve(e.code==='ECONNREFUSED'?'offline':'unknown'))
  })
}
function website(plugin,paths){
  const meta=web.get(plugin.id)
  if(!meta||!plugin.pinned||!plugin.ai||!managedPlugin(plugin))return
  if(!plugin.mcp.some(item=>item.name===meta.server&&item.active&&!item.external&&item.type==='stdio'&&directFile(item.path)))return
  const port=Number((meta.variable&&process.env[meta.variable])||meta.port)
  if(!Number.isInteger(port)||port<1||port>65535)return
  const spec={...meta,port,url:`http://127.0.0.1:${port}`,paths}
  if(meta.external)return spec
  const dir=plugin.path,entry=path.join(dir,'studio.mjs')
  try{
    const {name,webService}=JSON.parse(fs.readFileSync(path.join(dir,'plugin.json'),'utf8').replace(/^\uFEFF/,''))
    if(name===plugin.id&&webService?.entry==='studio.mjs'&&webService.port===meta.port&&webService.health===meta.health&&directFile(entry))spec.entry=entry
  }catch{ /* Old or incomplete packages can still report their MCP settings. */ }
  return spec
}
function createManager({dataDir,isShuttingDown=()=>false},omp,{probe=health,launch=spawn}={}){
  const owned=new Map(),locks=new Set(),logs=new Map()
  function log(id,message){
    const rows=logs.get(id)||[]
    logs.set(id,[{at:Date.now(),message},...rows].slice(0,20))
  }
  function context({id,cwd}){
    const scope=pluginScope({dataDir,id:omp.fuseParent(id)||id,cwd})
    const {plugins,native,optional}=scope.catalog()
    const sites=new Map(),rows=[]
    function add(item,plugin){
      const reason=item.reason||item.conflict||(item.disabled?'源配置已停用':'')
      rows.push({name:item.name,type:item.type,enabled:!!item.active,plugin:plugin?.id,title:plugin?.title||item.name,reason})
    }
    for(const plugin of plugins){
      const site=website(plugin,scope.paths)
      if(site)sites.set(plugin.id,site)
      for(const item of plugin.mcp)add(item,plugin)
    }
    // Revocation and removal must leave the original process stoppable, never restartable.
    for(const [id,{spec}] of owned)if(!sites.has(id)){
      sites.set(id,{...spec,entry:undefined})
      if(!rows.some(row=>row.plugin===id))add({name:spec.server,type:'stdio'},{id,title:id})
    }
    for(const item of native.mcp)if(!item.owner)add(item)
    for(const item of optional.mcp)if(!item.external)add(item)
    return {sites,rows,work:scope.paths.work}
  }
  function changed(a,b){
    return !b||a.entry!==b.entry||a.port!==b.port||JSON.stringify(a.paths)!==JSON.stringify(b.paths)
  }
  async function describe(id,spec){
    const state=await probe(spec),record=owned.get(id)
    const mismatch=!!record&&changed(record.spec,spec)
    return {url:spec.url,state,owner:record?.token,work:record?.spec.paths.work,mismatch,external:spec.external,
      canStart:!!spec.entry&&!!spec.paths.work&&!record&&state==='offline',
      missing:!spec.external&&!spec.entry,logs:logs.get(id)||[],starting:locks.has(id)}
  }
  async function mcpOverview(target={}){
    const {sites,rows,work}=context(target)
    const [sessions,views]=await Promise.all([omp.mcpSessions(),Promise.all([...sites].map(async([id,spec])=>[id,await describe(id,spec)]))])
    return {rows,sessions,work,sites:Object.fromEntries(views)}
  }
  async function stop(id,record){
    if(owned.get(id)!==record)throw Error('服务实例已变化，请刷新')
    log(id,'正在停止网页服务')
    if(!record.child.stdin.writableEnded)record.child.stdin.end('shutdown\n')
    else if(record.child.connected)record.child.send('shutdown',()=>{})
    if(!await Promise.race([record.closed,delay(4500,false,{ref:false})]))throw Error('未确认服务已退出，请检查任务状态后再试')
  }
  async function start(id,spec,target){
    if(!spec.entry||!spec.paths.work)throw Error('请检查网页入口并设置插件工作目录')
    if(owned.has(id)||await probe(spec)!=='offline')throw Error('端口正在使用或状态不明，未启动第二个实例')
    if(isShuttingDown())throw Error('后台正在退出')
    if(changed(spec,context(target).sites.get(id)))throw Error('服务授权、工作目录或入口已变化，请刷新')
    const env={...pluginEnv(spec.paths,id),FORGE_SERVICE_PORT:String(spec.port)}
    for(const [key,value] of Object.entries(process.env)){
      if(/^(PATH|SystemRoot|ComSpec|TEMP|TMP|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|ProgramFiles|ProgramFiles\(x86\)|ProgramData|LANG)$/i.test(key))env[key]=value
    }
    if(spec.variable)env[spec.variable]=String(spec.port)
    const child=launch(process.execPath,[spec.entry],{cwd:spec.paths.work,env,windowsHide:true,stdio:['pipe','ignore','pipe','ipc']})
    child.stderr.on('data',chunk=>{
      if(chunk.includes('FORGE_FLOW_ENTRY'))log(id,'未找到 flow-mcp，请核对独立安装位置或 FORGE_FLOW_ENTRY')
      else if(chunk.includes('EADDRINUSE'))log(id,'网页端口已被占用')
      else if(chunk.includes('EACCES')||chunk.includes('EPERM'))log(id,'服务无权访问端口或工作目录')
    })
    const record={child,spec,token:randomUUID()}
    owned.set(id,record)
    log(id,`正在启动网页服务 · ${spec.port}`)
    child.stdin.on('error',()=>{})
    child.on('error',()=>log(id,'服务进程启动或通信失败'))
    record.closed=new Promise(resolve=>child.once('close',code=>{
      if(owned.get(id)===record)owned.delete(id)
      log(id,`网页进程已退出 · ${code??'已停止'}`)
      resolve(true)
    }))
    const end=Date.now()+9000
    while(owned.get(id)===record&&Date.now()<end){
      if(await probe(spec)==='ready'&&owned.get(id)===record){log(id,'网页服务已就绪');return}
      await delay(150)
    }
    throw Error('网页服务未就绪，请检查插件依赖、工作目录及端口')
  }
  async function mcpService(target){
    const {plugin:id,action,owner}=target
    if(!web.has(id)||!['start','restart','stop'].includes(action)||locks.has(id)||isShuttingDown())throw Error('当前操作不可用')
    locks.add(id)
    try{
      const spec=context(target).sites.get(id)
      if(!spec||spec.external)throw Error('此服务不由 Forge 启动')
      if(action!=='start'){
        const record=owned.get(id)
        if(!record||record.token!==owner)throw Error('只能停止本后台启动的同一实例')
        if(action==='restart'&&changed(record.spec,spec))throw Error('工作目录或入口已变化，请检查后单独停止、启动')
        await stop(id,record)
      }
      if(action!=='stop')await start(id,spec,target)
    }finally{locks.delete(id)}
  }
  return {api:{mcpOverview,mcpService},live:()=>!!(locks.size||owned.size),async close(){
    if(locks.size)throw Error('网页服务正在切换，请稍后重试')
    await Promise.all([...owned].map(([id,record])=>stop(id,record)))
  }}
}
module.exports={createManager,health}
