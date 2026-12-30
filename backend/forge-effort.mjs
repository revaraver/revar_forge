import fs from 'node:fs'
import path from 'node:path'
import {applyAuxiliaryEffort,applyEffort,checkLevel,delegatedLevel,gatewayDepths,gatewayModels,managedDepths,nativeDepths,routeOf,withDepths} from './effort.mjs'
import {childEfforts} from './forge-effort-children.mjs'

export function providersOf(registry) {
  const file = registry.modelsConfigPath?.() || (process.env.PI_CODING_AGENT_DIR && path.join(process.env.PI_CODING_AGENT_DIR,'models.yml'))
  if (!file || !fs.existsSync(file)) return {}
  const raw = fs.readFileSync(file,'utf8')
  return (globalThis.Bun?.YAML?.parse(raw) ?? JSON.parse(raw))?.providers ?? {}
}

// Managed depths are applied on the wire. Give FOMP a native fixed level as
// well so its default task/agent auto selector cannot invoke a judge first.
function nativeLevel(model) {
  const efforts = Array.isArray(model.thinking) ? model.thinking : model.thinking?.efforts
  return nativeDepths.findLast(level=>efforts?.includes(level)) ?? 'off'
}

// Use each worker's own provider settings. Only public /models rows are shared.
function registerGateway(pi, cfg, gateway) {
  const apis = new Map((cfg.models ?? []).map(model=>[model.id,model.api]))
  const models = Array.from(gateway.values(), m=>{
    const api = apis.get(m.id) || cfg.api
    const endpoints = Array.isArray(m.native_endpoints) ? m.native_endpoints : []
    const depths = gatewayDepths(m,api) || []
    const efforts = depths.filter(x=>nativeDepths.includes(x))
    const {context,output} = m
    const images = m.images || (Array.isArray(m.modalities?.input) && m.modalities.input.includes('image'))
    const row = {id:m.id,name:m.name,
      reasoning:depths.length > 0 || !!m.reasoning,input:images ? ['text','image'] : ['text']}
    if (context > 0) row.contextWindow = context
    if (output > 0) row.maxTokens = Math.min(output,row.contextWindow || output)
    // Groups can omit native_endpoints while models.yml specifies a per-model API.
    let mode = 'effort'
    if (endpoints.includes('/v1/responses') || (!endpoints.length && api === 'openai-responses')) row.api = 'openai-responses'
    else if (endpoints.includes('/v1/messages') || (!endpoints.length && api === 'anthropic-messages')) {
      row.api = 'anthropic-messages'
      row.baseUrl = cfg.baseUrl.replace(/\/v1\/?$/, '')
      mode = /claude.*(?:4[.-][6-9]|[5-9][.-]\d)/i.test(m.id) ? 'anthropic-adaptive' : 'budget'
    }
    if (efforts.length) row.thinking = {mode,efforts}
    if (m.pricing) {
      const price = k=>Number(m.pricing[k] || 0) * 1000000
      row.cost = {input:price('prompt'),output:price('completion'),cacheRead:price('input_cache_read'),cacheWrite:price('input_cache_write')}
    }
    return row
  })
  pi.registerProvider('magpie',{...cfg,models})
}

export function registerEffort(pi, report) {
  const children = childEfforts(pi,report)
  let catalog, main, leaf, saved, initial = process.env.FORGE_DEFAULT_EFFORT
  async function fetchGateway(ctx) {
    const cfg = providersOf(ctx.modelRegistry).magpie
    if (!cfg?.baseUrl) return new Map()
    const rows = await gatewayModels(cfg)
    return new Map(rows.map(row=>[row.id,row]))
  }
  function discover(ctx) {
    return catalog ??= fetchGateway(ctx).catch(()=>new Map())
  }
  let updating, registeredMagpie = false
  function applyGateway(registry,gateway) {
    const cfg = providersOf(registry).magpie
    if (cfg && gateway.size) {
      // registerProvider replaces the provider's runtime overlays in one change,
      // including on child registry mirrors.
      registerGateway(pi,cfg,gateway)
      registeredMagpie = true
    } else if (registeredMagpie) dropGateway()
    catalog = Promise.resolve(gateway)
  }
  function exclusive(run) {
    const next = updating ? updating.then(run,run) : run()
    updating = next
    const clear = ()=>{ if (updating === next) updating = undefined }
    next.then(clear,clear)
    return next
  }
  function dropGateway() {
    if (registeredMagpie) pi.unregisterProvider('magpie')
    registeredMagpie = false
    catalog = undefined
  }
  async function reloadFile(registry) {
    // A runtime projection takes precedence over a reloaded models.yml.
    if (await registry.refreshIfStale()) dropGateway()
  }
  function refreshCatalog(ctx,{action,provider,rows}) {
    if (action === 'snapshot') return updating ? updating.then(()=>discover(ctx)) : discover(ctx)
    return exclusive(async()=>{
      const registry = ctx.modelRegistry
      const peer = action === 'sync'
      if (!peer) await reloadFile(registry)
      const explicit = action === 'refresh'
      const syncMagpie = (peer || explicit) && (!provider || provider === 'magpie')
      let gateway
      if (syncMagpie) {
        gateway = peer ? new Map(rows.map(m=>[m.id,m])) : await fetchGateway(ctx)
        applyGateway(registry,gateway)
      } else if (!peer) gateway = await discover(ctx)
      if (peer) {
        // Only the initiating worker performs online discovery. Other registries
        // read the shared FOMP cache and the same Magpie result, without reselecting a model.
        await registry.refresh('offline')
      } else if (explicit && !provider) {
        await registry.refresh('online',{refreshCommandCredentials:true})
      } else if (action === 'provider' || explicit) {
        if (!registry.getAvailable().some(m=>m.provider===provider)) throw Error('当前会话没有该提供商')
        await registry.refreshProvider(provider,'online',explicit ? {refreshCommandCredentials:true} : undefined)
      } else if (action !== 'open') throw Error('未知的模型目录操作')
      return gateway
    })
  }
  async function resolveModel(ctx,route) {
    const registry = ctx.modelRegistry
    const find = ()=>registry.getAvailable().find(m=>routeOf(m)===route)
    if (updating) await updating.catch(()=>{}) // A failed discovery leaves the previous registry usable.
    const target = find()
    if (target) return target
    return exclusive(async()=>{
      await reloadFile(registry)
      const restored = find()
      if (restored || !route.startsWith('magpie/')) return restored
      // A route can return to the live gateway before its config is synced.
      const gateway = await fetchGateway(ctx).catch(()=>null)
      if (!gateway?.has(route.slice('magpie/'.length))) return
      applyGateway(registry,gateway)
      return find()
    })
  }
  async function describe(ctx,model) {
    return model?.provider === 'magpie' ? withDepths(model,(await discover(ctx)).get(model.id)) : model
  }
  // Walk only the suffix appended since the previous lookup. On rewind the
  // old leaf is no longer an ancestor and the active branch wins instead.
  function selection(ctx) {
    const manager = ctx.sessionManager
    const tip = manager.getLeafId()
    let cursor = tip
    while (cursor && cursor !== leaf) {
      const entry = manager.getEntry(cursor)
      if (entry?.type === 'custom' && entry.customType === 'forge-effort') {
        saved = entry.data?.level
        break
      }
      cursor = entry?.parentId
    }
    if (!cursor && cursor !== leaf) saved = undefined
    leaf = tip
    return saved
  }
  function save(ctx,level) {
    pi.appendEntry('forge-effort',{level,route:routeOf(ctx.model)})
    leaf = ctx.sessionManager.getLeafId()
    saved = level
  }
  pi.on('session_start',(_event,ctx)=>{
    if (ctx.agent.kind !== 'main') return
    main = ctx
    leaf = saved = undefined
    if (initial) {
      if (ctx.model?.provider === 'magpie' || managedDepths.includes(initial)) save(ctx,initial)
      initial = undefined
    }
  })
  async function state(ctx,level) {
    const model = await describe(ctx,ctx.model)
    if (level !== undefined) {
      checkLevel(model,level)
      const managed = model?.provider === 'magpie' && managedDepths.includes(level)
      if (managed && process.env.FORGE_FUSE_CAPTAIN === '1') pi.setThinkingLevel(nativeLevel(ctx.model),false)
      if (!managed) {
        const old = pi.getThinkingLevel()
        pi.setThinkingLevel(level,false)
        const actual = pi.getThinkingLevel()
        if (level !== 'auto' && actual !== level && !(level === 'off' && !actual)) {
          pi.setThinkingLevel(old,false)
          throw Error(`OMP 将 ${level} 调整为 ${actual || '未设置'}，未应用，请重新选择`)
        }
      }
      // An explicit reset must also be recorded if native state was unchanged.
      if (model?.provider === 'magpie' || selection(ctx)) save(ctx,level)
    }
    const selected = selection(ctx)
    const patch = {forgeEffort:true}
    if (model?.provider === 'magpie') {
      patch.thinkingLevels = model.reasoning ? ['auto','off',...(model.thinking?.efforts || [])] : []
      patch.thinking = model.thinking
    }
    if (selected) {
      patch.configuredThinkingLevel = selected
      try {
        checkLevel(model,selected)
        if (selected !== 'auto') patch.thinkingLevel = selected
      } catch (error) {
        patch.effortError = error.message
        patch.thinkingLevel = null
      }
    }
    return patch
  }
  async function spawn(ctx,event,route,level,{ordinary=false}={}) {
    const target = await resolveModel(ctx,route)
    if (!target) throw Error(`子代理模型 ${route} 不可用，请重新选择`)
    if (!level || level === 'auto') {
      children.stage(event,null)
      return route
    }
    const model = await describe(ctx,target)
    if (level === 'delegate') level = delegatedLevel(model)
    checkLevel(model,level)
    const managed = target.provider === 'magpie' && managedDepths.includes(level)
    // Native task resolution can still clamp an explicit level (including off).
    // Pass the original choice to the child for wire validation and progress.
    children.stage(event,ordinary || target.provider === 'magpie' ? {route,level,ordinary} : null)
    if (managed && ordinary) return route
    return `${route}:${managed ? nativeLevel(target) : level}`
  }
  pi.on('before_provider_request',async({payload},ctx)=>{
    const child = ctx.agent.kind === 'sub'
    const choice = child ? await children.resolve(ctx) : null
    const level = child ? choice?.level : selection(ctx)
    if (!level || level === 'auto') return
    // A different coordinator model (advisor, fixed summary) owns its settings.
    if (!child && routeOf(ctx.model) !== routeOf(main?.model)) return
    if (choice && choice.route !== routeOf(ctx.model)) throw Error(`子代理实际模型与指定模型 ${choice.route} 不一致，已阻止发送`)
    if (!child) checkLevel(await describe(ctx,ctx.model),level)
    // Magpie Responses can contain earlier configuration updates on a wake.
    if (choice?.ordinary && (level === 'off' || ctx.model.provider !== 'magpie' || ctx.model.api !== 'openai-responses')) {
      return applyAuxiliaryEffort(payload,ctx.model,level)
    }
    return applyEffort(payload,ctx.model,level)
  })
  return {state,discover,selection,spawn,refreshCatalog,resolveModel}
}
