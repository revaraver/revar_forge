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

// Listing and inspecting a plugin must never create directories.
function pluginEnv(paths) {
  const env = {}
  for (const [key, variable] of Object.entries(variables)) {
    if (!paths[key]) continue
    fs.mkdirSync(paths[key], { recursive: true })
    env[variable] = paths[key]
  }
  if (paths.work) env.COMFY_WORKSPACE = paths.work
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

module.exports = { pluginPaths, pluginEnv, setServerDirectory }
