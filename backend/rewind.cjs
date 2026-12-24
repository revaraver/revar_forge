'use strict'

const path = require('node:path')
const { readSnapshot } = require('./change-store.cjs')
const { hash, keyOf, limit, reverse, snapshot, restoreToken } = require('./change-files.cjs')

// Simulate every inverse before navigating. The daemon accepts one revision
// per path per request. Bind each wave to the exact expected intermediate data.
function plan(reader, context, turns, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 128) throw Error('请选择 1–128 个文件')
  const groups = new Map()
  for (const row of reader.list(context)) {
    if (row.tool === '恢复' || !turns.has(row.turn)) continue
    const key = keyOf(row.path)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  const files = [], waves = []
  let bytes = 0
  for (const rows of groups.values()) {
    const first = rows[0]
    if (!ids.includes(first.id)) continue
    try {
      const initial = snapshot(first.path)
      let current = initial, merged = false
      for (const [i, item] of rows.entries()) {
        const { row, before, after } = reader.revision(context, item.id)
        const desired = reverse(before, after, current)
        if (desired.hash === current.hash) throw Error('已处于目标状态，请取消勾选')
        bytes += current.size + desired.size
        if (bytes > 24 * limit) throw Error('恢复内容超过 24 MiB，请减少选择')
        merged ||= current.hash !== after.hash
        waves[i] ??= []
        waves[i].push({ row, current, desired })
        current = desired
      }
      if (initial.hash === current.hash) throw Error('多次变更互相抵消，请取消勾选')
      files.push({ path: first.path, count: rows.length, merged,
        action: !current.hash ? '移除新文件' : !initial.hash ? '重新创建' : '恢复内容' })
    } catch (error) { throw Error(`${first.path} · ${error.message}`) }
  }
  if (files.length !== ids.length) throw Error('所选记录已变化或不属于当前分支，请重新选择')
  return { files, batches: waves.map(wave => ({ files: wave.map(({row}) => ({ id: row.id })), token: restoreToken(wave) })) }
}

// The desktop reads a consistent snapshot. Only the existing daemon may
// install files, enforcing policy, busy checks and content hashes on each write.
module.exports = async function rewind({ dataDir, call }, { id, sid, timestamp, ids, token, retry, target = { role: 'user', timestamp } }, apply) {
  const workers = await call('workers')
  const worker = workers.find(w => w.id === id && w.sid === sid)
  if (!worker) throw Error('当前会话已断开')
  const cwd = worker.cwd, project = keyOf(path.resolve(cwd))
  if (workers.some(w => w.busy && w.cwd && keyOf(path.resolve(w.cwd)) === project)) throw Error('请等本项目的任务结束后再恢复文件')
  const context = { id, sid, cwd, project }
  const rpc = cmd => call('rpc', { id, cmd })
  const { entryId, turns, leafId } = await rpc({ type: 'forge_rewind_plan', sid, target })
  const { files, batches } = readSnapshot(dataDir, reader => plan(reader, context, new Set(turns), ids))
  const check = await call('previewChanges', { ...context, files: batches[0].files })
  if (check.token !== batches[0].token) throw Error('文件已经变化，请重新预览')
  const digest = hash(JSON.stringify([sid, leafId, entryId, batches]))
  if (!apply) return { token: digest, files }
  if (token !== digest) throw Error('分支或文件已经变化，请重新预览')
  // The broker revalidates the active path under its transition lock. A
  // preview's entry ID alone never authorizes navigating to another branch.
  const navigation = await rpc({ type: 'forge_rewind', sid, action: retry ? 'retry' : 'edit', target, files: { entryId, leafId } })
  if (navigation.cancelled || navigation.retryError) return navigation
  if (navigation.sessionId !== sid) throw Error('会话已变化，未恢复文件')
  let restored = 0
  try {
    for (const batch of batches) {
      const result = await call('restoreChanges', { ...context, ...batch })
      restored += result.restored.length
    }
    return { ...navigation, restored: files.length }
  } catch (error) {
    return { ...navigation, restoreError: `对话已回退，文件恢复中止。已完成 ${restored} 项变更，请在文件变更中核对。${error.message}` }
  }
}
