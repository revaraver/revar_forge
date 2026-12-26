'use strict'

const path = require('node:path')
const { version, forgeChannel, forgeBase } = require('../package.json')
const { variables } = require('./plugin-paths.cjs')

// Only these public paths belong in model context. The worker also holds private
// service configuration, IPC addresses and credentials.
function agentDirectories(agent, dataDir) {
  return {
    FORGE_APP_DIR: path.resolve(__dirname, '..'),
    FORGE_DATA: dataDir,
    FORGE_PLUGINS_DIR: path.join(dataDir, 'plugins'),
    FORGE_SKILLS_DIR: path.join(agent, 'skills'),
    FORGE_RESOURCES_DIR: path.join(agent, 'resources')
  }
}

function environmentGuide(env) {
  if (!env.FORGE_DATA) return ''
  const mode = forgeChannel === 'release' ? (forgeBase ? 'Nightly' : 'release') : env.FORGE_PRIVATE_ROOT ? 'standalone' : 'development'
  const agent = env.FORGE_SKILLS_DIR ? path.dirname(env.FORGE_SKILLS_DIR) : env.PI_CODING_AGENT_DIR
  if (!agent) return ''
  const dirs = agentDirectories(agent, env.FORGE_DATA)
  for (const key of Object.values(variables)) if (env[key]) dirs[key] = env[key]
  const lines = Object.entries(dirs).map(([key, value]) => `${key}=${value.replace(/[<>\r\n]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}`)
  return [
    '<forge-environment>',
    `revar_forge v${version} (${mode})`,
    ...lines,
    '用户指定的路径优先，项目文件随项目。长期模型和权重优先复用 FORGE_RESOURCES_DIR 下的技能资源，勿随临时文件清理。',
    '中间文件用工作目录，图片、视频、音频成品用对应输出目录。脚本按需显式传入输出路径，未配置时沿用工具默认。插件能力以当前可见的技能和工具为准。',
    '</forge-environment>'
  ].join('\n')
}

module.exports = { agentDirectories, environmentGuide }
