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
  const escape = value => value.replace(/[<>\r\n]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  if (env.FORGE_MODEL_DIR) dirs.FORGE_MODEL_DIR = env.FORGE_MODEL_DIR
  const lines = Object.entries(dirs).map(([key, value]) => `${key}=${escape(value)}`)
  if (dirs.FORGE_MODEL_DIR) {
    if (env.FORGE_MODEL_DIRS) lines.push(`FORGE_MODEL_DIRS=${escape(env.FORGE_MODEL_DIRS)}`)
    lines.push('模型和权重先查已配置目录与技能资源，复用匹配的已有文件。新增权重（含试用模型、LoRA、编码器和 VAE）默认放在 FORGE_MODEL_DIR 下，按用途分目录。用户指定的目录优先，其他目录仅供查找。',
      '下载前核对容量、权限和目录联接的真实落盘位置，显式传入下载目录。用 revar 下载时指定 --dir，核对 outputPath 和实际文件。不要因工作目录、成品目录或工具默认值改盘。目标不可用时说明原因，让用户选择其他目录。')
  } else lines.push('未配置模型目录。优先复用已有权重及技能资源，新下载前确认目标模型库，勿将媒体或工作目录当作模型库。')
  return [
    '<forge-environment>',
    `revar_forge v${version} (${mode})`,
    ...lines,
    '用户指定的路径优先，项目文件随项目。FORGE_RESOURCES_DIR 存放可复用的技能资源。模型和权重勿随临时文件清理。',
    '中间文件用工作目录，图片、视频、音频成品用对应输出目录。脚本按需显式传入输出路径，未配置时沿用工具默认。插件能力以当前可见的技能和工具为准。',
    '</forge-environment>'
  ].join('\n')
}

module.exports = { agentDirectories, environmentGuide }
