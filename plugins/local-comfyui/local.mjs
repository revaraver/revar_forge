import { readFileSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { isAbsolute, join, win32 } from 'node:path'

// Development builds copy this ignored file. Release packages omit it.
export function readSettings() {
  let raw
  try { raw = readFileSync(new URL('./sidecars/comfy.local', import.meta.url), 'utf8') }
  catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
  const settings = JSON.parse(raw)
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw Error('comfy.local 必须是 JSON 对象')
  return settings
}

const { guardDir, backgroundProcess, launchScript } = readSettings()
export { guardDir }
export const guardApi = localApi('17890', 'GPU 守卫')

export function guardEnabled(port) {
  if (+port !== 8188 || process.env.FORGE_COMFY_GUARD === '0') return false
  if (process.env.FORGE_COMFY_GUARD === '1') return true
  if (process.platform !== 'win32' || guardDir === undefined) return false
  if (typeof guardDir !== 'string' || !/^[a-z]:[\\/]/i.test(guardDir)) throw Error('comfy.local 的 guardDir 必须是本机目录的绝对路径')
  return !!statSync(guardDir, { throwIfNoEntry: false })?.isDirectory()
}

export async function backgroundRunning(port, runSmi) {
  if (!backgroundProcess || !guardEnabled(port)) return null
  const { stdout } = await runSmi(['--query-compute-apps=process_name', '--format=csv,noheader'])
  const name = backgroundProcess.toLowerCase()
  return stdout.split(/\r?\n/).some(line => win32.basename(line.trim()).toLowerCase() === name)
}

export function comfyScript(root) {
  if (!root) return
  // The filename is passed to cmd.exe. Only allow a batch file directly under the installation root.
  if (launchScript !== undefined) {
    if (typeof launchScript !== 'string' || !/^[\w.-]+\.(bat|cmd)$/i.test(launchScript)) throw Error('comfy.local 的 launchScript 必须是安装目录内的批处理文件名')
    if (statSync(join(root, launchScript), { throwIfNoEntry: false })?.isFile()) return launchScript
  }
  const standard = 'run_nvidia_gpu.bat'
  if (statSync(join(root, standard), { throwIfNoEntry: false })?.isFile()) return standard
}

export async function submitPrompt(port, body) {
  const guarded = guardEnabled(port)
  const post = guarded ? guardApi : localApi(port, 'ComfyUI')
  const result = await post(guarded ? '/comfy/submit' : '/prompt', { body })
  if (result?.error) throw Error(explain(result))
  return result
}

export function localApi(port, service) {
  if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) throw Error(service + ' 端口无效')
  return async (path, { body, timeout = body ? 180000 : 30000, consume = response => response.json() } = {}) => {
    const method = body ? 'POST' : 'GET'
    const label = `${service} ${method} :${port}${path.split('?')[0]}`
    const start = performance.now()
    const elapsed = () => Math.round(performance.now() - start)
    const signal = AbortSignal.timeout(timeout)
    let response
    try {
      response = await fetch('http://127.0.0.1:' + port + path, {
        method, redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, audio/wav, */*' },
        body: body ? JSON.stringify(body) : undefined
      })
      if (!response.ok) {
        let detail = ''
        if (body) {
          const data = await response.json().catch(() => null)
          if (data?.error || data?.node_errors) detail = ' ' + explain(data)
        } else await response.body?.cancel()
        throw Object.assign(Error(`${label} HTTP ${response.status}${detail}`), { status: response.status })
      }
      return await consume(response)
    } catch (error) {
      const hint = body ? '，请先核对队列，勿重复提交' : ''
      if (signal.aborted || error.name === 'TimeoutError' || error.name === 'AbortError') {
        throw Error(`${label} 超时（耗时 ${elapsed()} ms，限时 ${timeout} ms）${hint}`, { cause: error })
      }
      if (!response) throw Error(`${label} 本机请求失败（${error.cause?.code || error.message}），请检查服务和端口${hint}`, { cause: error })
      throw error
    } finally {
      const ms = elapsed()
      if (ms >= 1000) console.error(`${label} ${ms} ms`)
    }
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

function explain(data) {
  const detail = [typeof data.error === 'string' ? data.error : data.error?.message]
  for (const [id,node] of Object.entries(data.node_errors || {}).slice(0,6)) {
    for (const e of (node.errors||[]).slice(0,3)) detail.push([id,node.class_type,e.message,e.details].filter(Boolean).join(' '))
  }
  return detail.filter(Boolean).join('；').slice(0,1500) || '工作流提交失败'
}
