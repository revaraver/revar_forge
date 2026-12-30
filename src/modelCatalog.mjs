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

const configWarning='OMP 读取模型配置出错，请检查配置后刷新'
let memoryCatalog=null,latestRefresh=null
const catalogListeners=new Set()
export const getCachedCatalog=()=>memoryCatalog
export const subscribeCatalog=fn=>{catalogListeners.add(fn);return ()=>catalogListeners.delete(fn)}
export const setCachedCatalog=(rows,refresh)=>{
  if(Array.isArray(rows)&&(rows.length||refresh)){
    memoryCatalog=rows
    if(refresh)latestRefresh=refresh
    for(const fn of catalogListeners)fn(refresh)
  }
  return memoryCatalog
}

// A broadcast can precede its own RPC reply. Only an explicit refresh moves
// this boundary, so a passive read cannot invalidate an in-flight refresh.
export function applyCatalogRefresh({models,failed,configError}){
  const rows=combine(models)
  const notice=failed>0?`模型目录已更新，${failed} 个会话进程未同步`:
    configError?configWarning:`已刷新 ${rows.length} 个模型`
  const refresh={rows,notice}
  setCachedCatalog(rows,refresh)
  return refresh
}

export function warmCatalog(call,id,cwd,active){
  return loadCatalog(call,id,id?{action:'snapshot'}:{action:'snapshot',cwd},null,active)
}

export async function loadCatalog(call,id,request,show,active){
  const start=latestRefresh
  const offline='cwd' in request
  const refresh=request.action==='refresh'
  const catalog=options=>call('modelCatalog',{id,...options})
  const rpc=cmd=>call('rpc',{id,cmd})
  let result,notice=''
  try{
    if(offline){
      result={models:await call('restoreCatalog',{cwd:request.cwd,refresh})}
    }else{
      if(request.action==='open'){
        const snapshot=await catalog({action:'snapshot'})
        if(!active()||start!==latestRefresh)return
        show(combine(snapshot.models),'OMP 正在检查模型目录…')
      }
      result=await catalog(request)
    }
  }catch(error){
    if(!active()||start!==latestRefresh)return
    if(offline)throw error
    // A desktop reload can leave an older daemon or extension in memory.
    result=await rpc({type:'get_available_models'}).catch(error=>{
      if(active()&&start===latestRefresh)throw error
    })
    notice=/未知操作 modelCatalog|不支持的 revar_forge 操作/.test(error.message)
      ? '当前显示 OMP 会话目录。后台空闲后完整重启即可启用自动刷新。'
      : 'OMP 刷新失败，当前显示会话内的模型目录'
  }
  if(!active()||start!==latestRefresh||(!show&&memoryCatalog))return
  let directory
  if(refresh&&!notice){
    // Older backends return the directory without sending a broadcast.
    directory=applyCatalogRefresh(result)
  }else{
    const rows=combine(result.models)
    setCachedCatalog(rows)
    directory={rows,notice:result.configError?configWarning:notice}
  }
  if(!show)return
  show(directory.rows,directory.notice)
  if(offline)return
  const beforeRanking=latestRefresh
  const picker=await rpc({type:'get_model_picker',limit:10000}).catch(()=>null)
  if(active()&&picker){
    // Ranking and the active route belong only to this picker. A newer
    // directory may have arrived while its session was computing the order.
    const current=latestRefresh===beforeRanking?directory:latestRefresh
    show(combine(current.rows,picker),current.notice,picker.rows?.find(row=>row.current),picker)
  }
}
