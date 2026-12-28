import fs from 'node:fs'
import path from 'node:path'
import {applyAuxiliaryEffort,applyEffort,checkLevel,delegatedLevel,gatewayModels,managedDepths,nativeDepths,routeOf,withDepths} from './effort.mjs'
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

export function registerEffort(pi, report) {
  const children = childEfforts(pi,report)
  let catalog, main, leaf, saved, initial = process.env.FORGE_DEFAULT_EFFORT
  // All requests for a worker share one discovery, including simultaneous UI
  // snapshots. A manual refresh replaces it, even if discovery now fails.
  function discover(ctx,refresh=false) {
    if (!catalog || refresh) catalog = (async()=>{
      const cfg = providersOf(ctx.modelRegistry).magpie
      if (!cfg?.baseUrl) return new Map()
      const rows = await gatewayModels(cfg)
      return new Map(rows.map(row=>[row.id,row]))
    })().catch(()=>new Map())
    return catalog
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
    const target = ctx.modelRegistry.getAvailable().find(model=>routeOf(model) === route)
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
  return {state,discover,selection,spawn}
}
