import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { mkdir, stat } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

// The packaged runtime sits one directory deeper than the source checkout.
export function defaultEntry(root = fileURLToPath(new URL('../../', import.meta.url))) {
  const forge = basename(root).startsWith('.forge-runtime-') ? dirname(root) : root
  return resolve(forge, '../flow-mcp/dist/index.js')
}

export async function configure() {
  const env = process.env
  const entry = env.FORGE_FLOW_ENTRY || defaultEntry()
  if (!isAbsolute(entry) || !/\.[cm]?js$/i.test(entry) || !(await stat(entry).catch(() => null))?.isFile()) {
    throw Error('未找到 flow-mcp，请将 FORGE_FLOW_ENTRY 设为已安装的 dist/index.js 绝对路径')
  }
  const work = env.FORGE_PLUGIN_WORK_DIR
  if (!work || !isAbsolute(work)) throw Error('请配置 FORGE_PLUGIN_WORK_DIR 绝对路径')
  const port = env.FORGE_SERVICE_PORT ?? env.FLOW_MCP_PORT ?? '8787'
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw Error('Flow 端口无效')
  // flow-mcp supports one output root per server, including mixed jobs.
  const kind = env.FORGE_FLOW_MEDIA || 'video'
  if (!['image', 'video', 'audio'].includes(kind)) throw Error('FORGE_FLOW_MEDIA 应为 image、video 或 audio')
  const output = env['FORGE_' + kind.toUpperCase() + '_DIR'] || join(work, kind)
  if (!isAbsolute(output)) throw Error('Flow 输出目录必须是绝对路径')
  env.FLOW_MCP_PORT = port
  env.FLOW_MCP_HOME = join(work, 'flow-mcp')
  env.FLOW_MCP_OUTPUT = output
  delete env.FLOW_MCP_OUTPUT_B64
  delete env.OBSIDIAN_API_KEY
  delete env.COLAB_ACCESS_TOKEN
  await mkdir(env.FLOW_MCP_HOME, { recursive: true })
  await mkdir(output, { recursive: true })
  process.chdir(work)
  return pathToFileURL(entry)
}
