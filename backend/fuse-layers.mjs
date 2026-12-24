// Treat a route and its tier as one choice. An explicit null model means
// "OMP default", while an absent model inherits the parent route.
const members = ['captain','worker']
const fields = ['enabled','strategy','roles','pool','budget','maxCaptains','maxPerCaptain','maxWorkers',
  ...members.flatMap(key => ['model','level','autonomy'].map(field => `${key}.${field}`))]

export function fuseFields(layer) {
  return fields.filter(path => {
    const [key,field] = path.split('.')
    return field ? Object.hasOwn(layer?.[key] || {},field) : Object.hasOwn(layer || {},key)
  })
}

export function fuseLayer(config, selected) {
  const layer = {}
  for (const path of selected) {
    if (!fields.includes(path)) throw Error('未知的 Fuse 继承选项')
    const [key,field] = path.split('.')
    if (!field) layer[key] = config[key]
    else {
      const member = layer[key] ??= {}
      member[field] = config[key][field]
      if (field === 'model' && config[key].tier) member.tier = config[key].tier
    }
  }
  return layer
}

export function mergeFuse(parent, layer) {
  if (!layer) return parent
  const config = {...parent,...layer}
  for (const key of members) {
    const member = layer[key]
    if (!member) continue
    config[key] = {...parent[key],...member}
    if (Object.hasOwn(member,'model') && !member.tier) delete config[key].tier
  }
  return config
}

export function changedFuseFields(before, after) {
  return fields.filter(path => JSON.stringify(fuseLayer(before,[path])) !== JSON.stringify(fuseLayer(after,[path])))
}
