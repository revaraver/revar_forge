import { readFileSync } from 'node:fs'
import { isAbsolute, join, resolve, sep, win32 } from 'node:path'

export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// The daemon publishes scopes.json by atomic rename. Extensions only read it.
function readStore(dataDir) {
  let text
  try { text = readFileSync(join(dataDir, 'scopes.json'), 'utf8') }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { global: {}, projects: {}, sessions: {}, templates: [] }
  }
  const data = JSON.parse(text)
  if (!record(data?.global) || !record(data.projects) || !record(data.sessions) || !Array.isArray(data.templates)) {
    throw Error('scopes.json 结构异常，未改写设置')
  }
  return data
}

export function* scopeConfigs(store) {
  yield store.global
  for (const key in store.projects) yield store.projects[key]
  for (const key in store.sessions) yield store.sessions[key]
  for (const template of store.templates) yield template?.config
}

// Only a direct installation pin can move with the profile. Never infer its
// owner from a suffix, resolve arbitrary relative input or follow a junction.
function visitPins(store, dataDir, saving, visit) {
  const root = resolve(dataDir, 'plugins')
  for (const config of scopeConfigs(store)) {
    const plugins = config?.plugins
    if (!record(plugins)) continue
    for (const id of Object.keys(plugins)) {
      const state = plugins[id], dir = state?.path
      if (dir === undefined) continue
      if (!saving && typeof dir === 'string' && (isAbsolute(dir) || win32.isAbsolute(dir))) continue
      if (!id || /^\.|[. ]$|[\x00-\x1f/\\:]/.test(id) || ['__proto__', 'prototype', 'constructor'].includes(id)) {
        if (saving) continue
        throw Error(`scopes.json 中的插件标识无效：${id}`)
      }
      const absolute = join(root, id), relative = `plugins/${id}`
      if (saving) {
        // Compare the literal path before any normalization of dot segments.
        if (dir !== absolute && !(sep === '\\' && dir.replaceAll('/', sep) === absolute)) continue
        visit(state, relative)
      } else {
        if (dir !== relative) throw Error(`scopes.json 中的插件路径无效：${id}`)
        visit(state, absolute)
      }
    }
  }
}

export function readScopes(dataDir) {
  const store = readStore(dataDir)
  visitPins(store, dataDir, false, (state, absolute) => { state.path = absolute })
  return store
}

export function serializeScopes(store, dataDir) {
  // Snapshots and templates returned by the API share these exact objects.
  const pins = new Map()
  visitPins(store, dataDir, true, (state, relative) => pins.set(state, relative))
  return JSON.stringify(store, pins.size ? function (key, value) {
    return key === 'path' ? pins.get(this) ?? value : value
  } : undefined)
}

// Read on demand so a warm worker sees changes at the next soft compaction.
export function originalTurnsDefault() {
  const dataDir = process.env.FORGE_DATA
  return !!dataDir && readStore(dataDir).global.originalTurns === true
}
