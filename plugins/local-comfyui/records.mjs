import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { scope } from './comfy.mjs'

export const dataDir = process.env.FORGE_COMFY_DATA_DIR
export const sessionId = process.env.COMFY_SESSION_ID || process.env.FORGE_SESSION_ID
export const workspace = process.env.COMFY_WORKSPACE || ''

// Never turn a completed submission into a retryable error if its local index fails.
export function record(prompt_id, status, files = [], workflow = 'raw_workflow') {
  if (!dataDir) return
  try {
    const dir = join(dataDir, 'sessions')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, scope + '.json')
    const previous = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
    const timestamp = Date.now() / 1000
    const output_paths = files.map(f => f.path).filter(Boolean)
    // Generic gallery scanners must never enumerate the shared image folders.
    const dirs = new Set(previous.gallery_dirs || [])
    const days = new Set(previous.image_days || [])
    for (const file of files) (file.kind === 'image' ? days : dirs).add(dirname(file.path))
    const session = { ...previous, session_id: sessionId, workspace, gallery_dirs: [...dirs], image_days: [...days],
      created_at: previous.created_at || timestamp, updated_at: timestamp }
    const tmp = path + '.' + randomUUID()
    writeFileSync(tmp, JSON.stringify(session))
    renameSync(tmp, path)
    const row = { timestamp, session_id: sessionId, workspace, prompt_id, workflow, status, output_paths }
    appendFileSync(join(dataDir, 'history.jsonl'), JSON.stringify(row) + '\n')
  } catch (error) {
    console.error('ComfyUI 监控索引写入失败', error.message)
  }
}
