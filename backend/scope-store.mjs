import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// The daemon publishes scopes.json by atomic rename. Extensions only read it.
export function readScopes(dataDir) {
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

// Read on demand so a warm worker sees changes at the next soft compaction.
export function originalTurnsDefault() {
  const dataDir = process.env.FORGE_DATA
  return !!dataDir && readScopes(dataDir).global.originalTurns === true
}
