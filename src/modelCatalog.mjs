export const keyOf = m => `${m.provider}/${m.id}`
export const normalize = s => s.toLowerCase().replace(/[\s./:_·-]+/g,'')

// The worker registry owns the model set and all model parameters. The picker
// RPC adds ranking and role labels only, including for older running workers.
export function combine(models,picker) {
  const available=new Map(models.map(m=>[keyOf(m),m]))
  const rows=[]
  function add(key,item,recent=false){
    const model=available.get(key)
    if(!model)return
    available.delete(key)
    const roles=item?.roles?.map(r=>r.label||r.role).join(' ')||''
    const search=normalize(`${key} ${model.name||''} ${roles} ${model.id.startsWith('group/')?'路由组':''}`)
    rows.push({...model,key,recent,roles,search,overContext:item?.overContext})
  }
  picker?.rows?.forEach((item,i)=>add(keyOf(item),item,i<picker.recent))
  for(const key of available.keys())add(key)
  return rows
}

export function thinkingEfforts(thinking) {
  const list = Array.isArray(thinking) ? thinking : Array.isArray(thinking?.efforts) ? thinking.efforts : []
  return list.filter(x => typeof x === 'string' && x)
}

// CLI catalogs expose an array, the live registry exposes ThinkingConfig.
// Auto and off are OMP selectors, not additional provider effort levels.
export function effortSelectors(model) {
  if (!model || model.reasoning === false) return []
  const levels = thinkingEfforts(model.thinking)
  if (!model.reasoning && !levels.length) return []
  return [...new Set(['auto', 'off', ...levels])]
}

export function effortHint(model,level) {
  if (model?.provider !== 'magpie') return ''
  if (level === 'ultra') return 'Forge 提交 ultra。Magpie 对 Astra 上游使用 max，此选项不会自动开启多代理。'
  if (level === 'persistent') return 'Forge 提交 persistent。Magpie 对 Astra 上游使用 disabled，此选项不提供 Codex 长时任务调度。'
  return ''
}

let memoryCatalog=null
const catalogListeners=new Set()
export const getCachedCatalog=()=>memoryCatalog
export const subscribeCatalog=fn=>{catalogListeners.add(fn);return ()=>catalogListeners.delete(fn)}
export const setCachedCatalog=rows=>{
  if(Array.isArray(rows)&&rows.length){
    memoryCatalog=rows
    for(const fn of catalogListeners)fn()
  }
  return memoryCatalog
}

export async function loadCatalog(call,id,request,show,active){
  const catalog=options=>call('modelCatalog',{id,...options})
  const rpc=cmd=>call('rpc',{id,cmd})
  let result,notice=''
  try{
    if(request.action==='open'){
      const snapshot=await catalog({action:'snapshot'})
      if(!active())return
      show(combine(snapshot.models),'OMP 正在检查模型目录…')
    }
    result=await catalog(request)
    if(result.configError)notice='OMP 读取模型配置出错，请检查配置后刷新'
    else if(request.action==='refresh')notice=`已刷新 ${result.models.length} 个模型`
  }catch(error){
    if(!active())return
    // A desktop reload can leave an older daemon or extension in memory.
    result=await rpc({type:'get_available_models'})
    notice=/未知操作 modelCatalog|不支持的 revar_forge 操作/.test(error.message)
      ? '当前显示 OMP 会话目录。后台空闲后完整重启即可启用自动刷新。'
      : 'OMP 刷新失败，当前显示会话内的模型目录'
  }
  if(!active())return
  const combined=combine(result.models)
  setCachedCatalog(combined)
  show(combined,notice)
  const picker=await rpc({type:'get_model_picker',limit:10000}).catch(()=>null)
  if(active()&&picker){
    const ranked=combine(result.models,picker)
    setCachedCatalog(ranked)
    // The active route belongs to this session, never to the shared cache.
    show(ranked,notice,picker.rows?.find(row=>row.current))
  }
}
