import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { outputs, view } from '../../comfy.mjs'
import { dataDir } from '../../records.mjs'

export const port = process.env.FORGE_COMFY_PORT || '8188'
if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) throw Error('ComfyUI 端口无效')
const hash = text => createHash('sha256').update(text).digest('hex')
export async function request(path, body, timeout = 2000) {
  const response = await fetch('http://127.0.0.1:' + port + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(timeout),
    headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body)
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw Error('ComfyUI HTTP ' + response.status)
  }
  return response
}
const get = async path => (await request(path)).json()
let active, socket
// Forge submits without a client_id, so ComfyUI broadcasts progress to listeners.
// Only keep numeric progress for the prompt verified through /queue.
function watchProgress() {
  if (socket || !globalThis.WebSocket) return
  socket = new WebSocket('ws://127.0.0.1:' + port + '/ws')
  socket.addEventListener('close', () => { socket = null })
  socket.addEventListener('error', () => socket?.close())
  socket.addEventListener('message', event => {
    if (!active || typeof event.data !== 'string') return
    let message
    try { message = JSON.parse(event.data) } catch { return }
    const { type, data } = message || {}
    if (!data || data.prompt_id !== active.prompt_id || !['executing', 'progress'].includes(type)) return
    if (type === 'executing' && data.node == null) { active = null; return }
    if (data.node != null && data.node !== active.current_node) {
      active.current_node = data.node
      active.current_node_title = ''
      active.step = active.max_steps = 0
      active.sampling_started_at = null
    }
    if (type === 'progress' && Number.isFinite(data.value) && data.max > 0) {
      active.sampling_started_at ||= Date.now() / 1000
      active.step = data.value
      active.max_steps = Number(data.max)
    }
  })
}
const previews = new Map()
const saving = new Map()

// Only expose outputs tagged by a known Forge session. Never send a raw graph to the panel.
export async function liveState(sessions, stored) {
  const owners = new Map(sessions.map(s => [hash(s.session_id), s]))
  const owner = prompt => owners.get(prompt?.[3]?.forge_session)
  const [queue, recent] = await Promise.all([
    get('/queue').catch(() => null), get('/history?max_items=30').catch(() => ({}))
  ])
  const running = queue?.queue_running || [], pending = queue?.queue_pending || []
  const comfy = { online: !!queue, running: running.length, pending: pending.length }
  const current = running[0], session = owner(current)
  if (!session) active = null
  else if (active?.prompt_id !== current[1]) {
    active = { prompt_id: current[1], session_id: session.session_id, workspace: session.workspace,
      workflow: current[3]?.forge_workflow || 'raw_workflow', current_node_title: '执行中', started_at: Date.now() / 1000 }
  }
  if (active) {
    watchProgress()
    const node = current[2]?.[active.current_node]
    if (node) active.current_node_title = String(node._meta?.title || node.class_type || active.current_node).slice(0, 120)
  }
  const rows = new Map()
  for (const row of stored) {
    const key = row.prompt_id ? JSON.stringify([row.session_id, row.prompt_id]) : rows.size
    const newer = rows.get(key)
    if (!newer) rows.set(key, row)
    else if (!newer.output_paths?.length && row.output_paths?.length) newer.output_paths = row.output_paths
  }
  const files = new Map()
  for (const [id, job] of Object.entries(recent)) {
    const s = owner(job?.prompt)
    if (!s) continue
    const key = JSON.stringify([s.session_id, id])
    const row = rows.get(key) || { session_id: s.session_id, workspace: s.workspace, workflow: job.prompt[3]?.forge_workflow || 'raw_workflow', prompt_id: id }
    row.status = job.status?.status_str || row.status || 'unknown'
    const messages = Array.isArray(job.status?.messages) ? job.status.messages : []
    const start = messages.find(m => m[0] === 'execution_start')?.[1]?.timestamp
    const end = messages.at(-1)?.[1]?.timestamp
    if (end) row.timestamp = end / 1000
    if (end && start) row.duration_sec = Math.round((end - start) / 100) / 10
    if (row.status === 'error') {
      const failed = messages.find(m => m[0] === 'execution_error')?.[1]
      row.error = String(failed?.exception_message || row.error || 'ComfyUI 执行失败').slice(0, 500)
    }
    rows.set(key, row)
    if (row.output_paths?.some(p => existsSync(p))) continue
    outputs(job).forEach((file, index) => {
      const dir = join(dataDir, 'preview', hash(s.session_id))
      const path = join(dir, hash(JSON.stringify([id, index, file])) + file.ext)
      files.set(path, { dir, path, file, row })
    })
  }
  return { comfy, active, files, history: [...rows.values()].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)) }
}

export function includePreviews(gallery, files, visible) {
  previews.clear()
  for (const [path, entry] of files) {
    const { dir, file, row } = entry
    if (!visible.includes(row)) continue
    previews.set(path, entry)
    if (!gallery.dirs.includes(dir)) gallery.dirs.push(dir)
    gallery.dir ||= dir
    gallery.exists = true
    gallery.dir_counts[dir] = (gallery.dir_counts[dir] || 0) + 1
    gallery.total_count++
    gallery.items.push({ path, source_dir: dir, folder_label: 'ComfyUI', name: file.filename,
      mtime_ms: (row.timestamp || 0) * 1000, is_audio: file.kind === 'audio', is_video: file.kind === 'video',
      audio_ext: file.ext.slice(1).toUpperCase() })
  }
  gallery.items.sort((a, b) => b.mtime_ms - a.mtime_ms)
  gallery.items = gallery.items.slice(0, 240)
}

// Unsaved outputs use a private, on-demand cache so external open and copy also work.
export async function preparePreview(path) {
  const entry = previews.get(path)
  if (!entry) return false
  if (existsSync(path)) return true
  if (!saving.has(path)) saving.set(path, download(entry).finally(() => saving.delete(path)))
  return saving.get(path)
}
async function download({ file, dir, path }) {
  const response = await request(view(file), undefined, 20000)
  const limit = file.kind === 'image' ? 16 * 1024 ** 2 : 256 * 1024 ** 2
  if (+response.headers.get('content-length') > limit) {
    await response.body.cancel()
    throw Error('文件超出预览上限')
  }
  mkdirSync(dir, { recursive: true })
  const tmp = path + '.' + process.pid + '.tmp'
  try {
    let size = 0
    await pipeline(response.body, async function* (source) {
      for await (const chunk of source) {
        size += chunk.length
        if (size > limit) throw Error('文件超出预览上限')
        yield chunk
      }
    }, createWriteStream(tmp, { flags: 'wx' }))
    if (!size) throw Error('预览文件为空')
    renameSync(tmp, path)
    return true
  } finally { rmSync(tmp, { force: true }) }
}
