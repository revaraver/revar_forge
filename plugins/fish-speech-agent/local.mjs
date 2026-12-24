import { mkdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

export function localApi(port, service) {
  if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) throw Error(service + ' 端口无效')
  return async (path, body) => {
    const response = await fetch('http://127.0.0.1:' + port + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(body ? 180000 : 30000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, audio/wav, */*' },
      body: body ? JSON.stringify(body) : undefined
    }).catch(() => { throw Error(service + ' 本机请求失败，请检查服务和端口 ' + port) })
    if (!response.ok) {
      await response.body?.cancel()
      throw Error(service + ' HTTP ' + response.status)
    }
    return response
  }
}

export async function mediaDir(kind) {
  const work = process.env.FORGE_PLUGIN_WORK_DIR
  const key = 'FORGE_' + kind.toUpperCase() + '_DIR'
  const dir = process.env[key] || (work && join(work, kind))
  if (!dir || !isAbsolute(dir)) throw Error('请配置绝对路径 ' + key + ' 或 FORGE_PLUGIN_WORK_DIR')
  await mkdir(dir, { recursive: true })
  return dir
}
