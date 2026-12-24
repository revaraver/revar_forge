import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { existsSync } from 'node:fs'

// Reloading a panel starts a fresh worker even when the desktop still has the
// previous host loaded. Only recognize the standalone engine's private layout.
if (process.env.FORGE_PANEL === 'local-comfyui/comfy_monitor' && !process.env.FORGE_COMFY_DATA_DIR) {
  const home = process.env.HOME
  const data = home && join(dirname(home), 'data')
  if (home && isAbsolute(home) && basename(home) === 'home' && home === process.env.USERPROFILE &&
      existsSync(join(import.meta.dirname, '..', '.forge-standalone')) && existsSync(join(data, 'scopes.json'))) {
    process.env.FORGE_COMFY_DATA_DIR = join(data, 'plugin-data', 'local-comfyui')
  }
}

// Resolve only the host SDK. Relative imports and plugin assets keep their original paths.
registerHooks({resolve(specifier,context,next){
  if(specifier==='sidecar_sdk')return {url:import.meta.url,shortCircuit:true}
  return next(specifier,context)
}})
const routes=new Map()
export class Response {
  constructor(body,{status=200,contentType='text/plain',headers={}}={}){
    this.body=body;this.status=status;this.headers={...headers,'content-type':contentType}
  }
}
export class SidecarApp {
  page(path,handle){routes.set('GET '+path,{handle,page:true})}
  api(path,handle,method='GET'){routes.set(method.toUpperCase()+' '+path,{handle})}
  async run(){
    process.on('message',async request=>{
      let result
      try{result=await dispatch(request)}
      catch(e){result=new Response(JSON.stringify({error:e.message}),{status:500,contentType:'application/json'})}
      if(process.connected)process.send({id:request.id,...result})
    })
    process.send({ready:true})
  }
}
const sid=process.env.COMFY_SESSION_ID,cwd=process.env.COMFY_WORKSPACE
function scopeGallery(state,data){
  // Antigravity selects the latest unrelated session when this one has no outputs yet.
  if(!state.scope_info||!Array.isArray(state.sessions))return
  if(!state.sessions.some(s=>s.session_id===sid))state.sessions.unshift({session_id:sid,title:'当前对话',workspace:cwd,workspace_label:basename(cwd)})
  if(data.scope!=='session'||state.scope_info.session_id===(data.sessionId||sid))return
  state.scope_info={mode:'session',workspace:cwd,workspace_label:basename(cwd),session_id:sid,session_title:'当前对话',conversation_id:sid}
  state.history=[];state.gallery={dirs:[],dir:'',dir_counts:{},exists:false,total_count:0,items:[]}
  state.scoped_last_error=null;state.policy_info=null
  state.status={...state.status,active_job:null,last_error:null};state.job_ownership={state:'none'}
}
async function dispatch({method,path,data}){
  const route=routes.get(`${method} ${path}`)
  if(!route)return new Response('未注册的面板路径',{status:404})
  const monitor=process.env.FORGE_PANEL==='local-comfyui/comfy_monitor'&&path==='/api/state'
  if(monitor){data.conversationId=sid;data.workspace=cwd;if(data.scope==='session'&&!data.sessionId)data.sessionId=sid}
  const result=await route.handle(data)
  if(result instanceof Response)return result
  if(result instanceof globalThis.Response)return new Response(Buffer.from(await result.arrayBuffer()),{status:result.status,contentType:result.headers.get('content-type'),headers:Object.fromEntries(result.headers)})
  if(route.page&&typeof result==='string')return new Response(result,{contentType:'text/html'})
  if(monitor&&result)scopeGallery(result,data)
  return new Response(JSON.stringify(result),{contentType:'application/json'})
}
process.once('disconnect',()=>process.exit(0))
process.argv.splice(1,1)
// A dynamic import cannot be awaited here: the plugin in turn imports the SDK exports above.
import(pathToFileURL(process.argv[1]).href).catch(e=>{
  process.send({error:e.message},()=>process.exit(1))
})
