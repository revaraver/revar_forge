import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type Milestone = {
  id: string
  requirement: string
  evidence: string
}

type MilestoneRecord = {
  version: 1
  sid: string
  entryId: string
  rows: Milestone[]
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/
const KEY_RE = /^[0-9a-f]{64}$/
const MILESTONE_ID_RE = /^P[0-9]{3,}$/
const ROW_KEYS = ['evidence', 'id', 'requirement'] as const

function assertRoot(root: unknown): asserts root is string {
  if (typeof root !== 'string' || root.length === 0 || root.includes('\0')) throw new Error('归档根目录必须是非空路径')
}

function assertSafeId(name: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(`${name} 不是安全的 OMP 标识`)
}

function assertKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new Error('key 必须是 64 位小写 sha256 hex')
}

function normalizeRows(rows: unknown): Milestone[] {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('rows 必须是非空数组')
  const seen = new Set<string>()
  const normalized: Milestone[] = []
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('里程碑条目必须是对象')
    const keys = Object.keys(raw)
    if (keys.length !== ROW_KEYS.length || !ROW_KEYS.every((k) => Object.prototype.hasOwnProperty.call(raw, k))) {
      throw new Error('里程碑条目字段必须且只能是 id、requirement、evidence')
    }
    const row = raw as Record<string, unknown>
    const { id, requirement, evidence } = row
    if (typeof id !== 'string' || !MILESTONE_ID_RE.test(id)) throw new Error('里程碑 id 必须为 P 加至少三位数字')
    if (seen.has(id)) throw new Error(`里程碑 id 重复: ${id}`)
    if (typeof requirement !== 'string' || requirement.length === 0) throw new Error('requirement 必须是非空字符串')
    if (typeof evidence !== 'string' || evidence.length === 0) throw new Error('evidence 必须是非空字符串')
    seen.add(id)
    normalized.push({ id, requirement, evidence })
  }
  return normalized
}

function digest(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function milestonePath(root: string, sid: string, key: string): string {
  return join(root, sid, `${key}.json`)
}

function verifyExisting(target: string, expected: Uint8Array): boolean {
  let current: Buffer
  try {
    current = readFileSync(target)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
  if (!Buffer.from(expected).equals(current)) {
    throw new Error('目标文件已存在且内容与本次写入不同，拒绝覆盖')
  }
  return true
}

function encode(sid: string, entryId: string, rows: Milestone[]) {
  assertSafeId('sid', sid)
  assertSafeId('entryId', entryId)
  const normalizedRows = normalizeRows(rows)
  const record: MilestoneRecord = { version: 1, sid, entryId, rows: normalizedRows }
  const content = `${JSON.stringify(record, null, 2)}\n`
  const bytes = Buffer.from(content, 'utf8')
  return { key:digest(bytes), bytes }
}

export function milestoneKey(sid: string, entryId: string, rows: Milestone[]) {
  return encode(sid,entryId,rows).key
}

export function saveMilestones(root: string, sid: string, entryId: string, rows: Milestone[]): string {
  assertRoot(root)
  const { key, bytes } = encode(sid, entryId, rows)
  const dir = join(root, sid)
  const target = milestonePath(root, sid, key)

  mkdirSync(dir, { recursive: true })
  if (verifyExisting(target, bytes)) return key

  const temp = join(dir, `.tmp-${process.pid}-${randomBytes(8).toString('hex')}.json`)
  try {
    let fd: number | undefined
    try {
      fd = openSync(temp, 'wx', 0o600)
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    const tempBytes = readFileSync(temp)
    if (!tempBytes.equals(bytes) || digest(tempBytes) !== key) throw new Error('临时文件写入校验失败')

    try {
      linkSync(temp, target)
    } catch (err) {
      if (!verifyExisting(target, bytes)) throw err
    }
    const published = readFileSync(target)
    if (!published.equals(bytes) || digest(published) !== key) throw new Error('发布后文件校验失败')
    return key
  } finally {
    try {
      unlinkSync(temp)
    } catch {
      // 临时文件可能已经不存在，忽略清理失败。
    }
  }
}

export function readMilestones(root: string, sid: string, key: string): Milestone[] {
  assertRoot(root)
  assertSafeId('sid', sid)
  assertKey(key)
  const target = milestonePath(root, sid, key)
  const bytes = readFileSync(target)
  if (digest(bytes) !== key) throw new Error('里程碑文件内容与 key 不匹配')

  let parsed: unknown
  try {
    parsed = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new Error('里程碑文件不是合法 JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('里程碑文件结构无效')
  const record = parsed as Record<string, unknown>
  const keys = Object.keys(record)
  const expectedKeys = ['version', 'sid', 'entryId', 'rows']
  if (keys.length !== expectedKeys.length || !expectedKeys.every((k) => Object.prototype.hasOwnProperty.call(record, k))) {
    throw new Error('里程碑文件字段必须为 version、sid、entryId、rows')
  }
  if (record.version !== 1) throw new Error('不支持的里程碑文件版本')
  if (record.sid !== sid) throw new Error('里程碑文件的 sid 与会话不匹配')
  assertSafeId('entryId', record.entryId)
  return normalizeRows(record.rows)
}
