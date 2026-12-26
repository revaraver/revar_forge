'use strict'

const fs = require('node:fs')
const path = require('node:path')

const variables = {
  work: 'FORGE_PLUGIN_WORK_DIR', image: 'FORGE_IMAGE_DIR', video: 'FORGE_VIDEO_DIR', audio: 'FORGE_AUDIO_DIR'
}

// Read the effective scope. The plugin's source path is never a work directory setting.
function pluginPaths(config) {
  const paths = {}
  for (const key of Object.keys(variables)) {
    const value = config.pluginDirs?.[key]
    if (typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0')) paths[key] = path.normalize(value)
  }
  return paths
}

// The private profile stays put when the running application is replaced.
function localConfig() {
  const root = process.env.FORGE_PRIVATE_ROOT
  if (!root) return {}
  let raw
  try { raw = fs.readFileSync(path.join(path.dirname(root), 'forge.local.json'), 'utf8') }
  catch (error) {
    if (error.code === 'ENOENT') return {}
    throw Error(`无法读取 forge.local.json（${error.code}）`)
  }
  let config
  try { config = JSON.parse(raw.replace(/^\uFEFF/, '')) }
  catch { throw Error('forge.local.json 的 JSON 格式不正确') }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('forge.local.json 必须是 JSON 对象')
  return config
}

function localPath(name) {
  const value = process.env[name] || localConfig().paths?.[name]
  if (value == null || value === '') return ''
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || /^[a-z]:(?![\\/])/i.test(value)) {
    throw Error(`${name} 路径无效`)
  }
  if (path.isAbsolute(value)) return value
  const base = path.dirname(process.env.FORGE_PRIVATE_ROOT || path.dirname(__dirname))
  return path.resolve(base, value)
}

// Only a selected and authorized package receives service-specific paths.
function pluginEnv(paths, pluginId) {
  const env = {}
  for (const [key, variable] of Object.entries(variables)) {
    if (!paths[key]) continue
    fs.mkdirSync(paths[key], { recursive: true })
    env[variable] = paths[key]
  }
  if (paths.work) env.COMFY_WORKSPACE = paths.work
  if (pluginId === 'google-flow-agent') {
    const entry = localPath('FORGE_FLOW_ENTRY')
    if (entry) env.FORGE_FLOW_ENTRY = entry
    if (process.env.FORGE_FLOW_MEDIA) env.FORGE_FLOW_MEDIA = process.env.FORGE_FLOW_MEDIA
  }
  if (pluginId === 'project-archive') {
    const root = localPath('FORGE_PROJECTS_ROOT')
    if (root) env.FORGE_PROJECTS_ROOT = root
  }
  if (pluginId === 'local-comfyui') {
    const {comfyRoot, comfyPort} = require('./monitor-library.cjs')
    const root = comfyRoot()
    if (root) env.FORGE_COMFY_ROOT = root
    env.FORGE_COMFY_PORT = String(comfyPort())
    if (process.env.FORGE_COMFY_GUARD) env.FORGE_COMFY_GUARD = process.env.FORGE_COMFY_GUARD
  }
  return env
}

function setServerDirectory(server, root, work) {
  if (server.cwd) return
  server.cwd = root
  if (!work || !path.relative(root, work)) return
  if (!path.isAbsolute(server.command) && /[\\/]/.test(server.command)) server.command = path.resolve(root, server.command)
  const runner = path.basename(server.command).replace(/\.exe$/i, '')
  // Module lookup and package-manager scripts depend on the original cwd. For
  // file-based interpreters move just the entry, never output or option values.
  if (/^(?:npm|pnpm|yarn|npx|uv)$/i.test(runner)) return
  if (/^(?:node|nodejs|bun|deno|python(?:\d+(?:\.\d+)?)?|py|ruby|bash|sh|pwsh|powershell)$/i.test(runner)) {
    const [entry, ...rest] = server.args
    if (!entry || entry.startsWith('-')) return
    if (!path.isAbsolute(entry)) {
      const file = path.resolve(root, entry)
      if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return
      server.args = [file, ...rest]
    }
  }
  server.cwd = work
}

module.exports = { variables, pluginPaths, pluginEnv, setServerDirectory, localConfig, localPath }
