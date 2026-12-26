'use strict'

// Only these fields can cross the history worker and renderer boundaries.
function preview(text) {
  return typeof text === 'string' ? text.slice(0, 240).replace(/[\uD800-\uDBFF]$/, '') : ''
}

function messagePreview(message) {
  if (!message) return ''
  if (typeof message.content === 'string') return preview(message.content)
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part?.type === 'text' && part.text) return preview(part.text)
      if (part?.type === 'toolCall') return preview(part.name)
      if (part?.type === 'image') return '［图片］'
    }
  }
  return preview(message.errorMessage || message.summary || message.command || message.toolName)
}

function treeRecord(entry) {
  const record = { type: entry.type, role: entry.message?.role, title: messagePreview(entry.message) || preview(entry.summary) }
  if (entry.type === 'label') {
    record.targetId = entry.targetId
    record.label = preview(entry.label)
  }
  return record
}

function sessionTree(nodes, { entries, leafId }) {
  // A live turn can append entries between opening the journal and reading its cursor.
  for (const entry of entries) nodes.set(entry.id, { parent: entry.parentId, record: treeRecord(entry) })
  const roots = []
  for (const [id, node] of nodes) {
    const parent = nodes.get(node.parent)
    if (parent) (parent.children ??= []).push(id)
    else roots.push(id)
    const { targetId, label } = node.record
    if (targetId && nodes.has(targetId)) nodes.get(targetId).label = label
  }
  for (let id = leafId; id != null;) {
    const node = nodes.get(id)
    if (!node || node.ancestor) throw Error('无法确认当前分支，请刷新会话')
    node.ancestor = true
    id = node.parent
  }
  const rows = [], stack = []
  function push(ids, depth) {
    for (let i = ids.length - 1; i >= 0; i--) stack.push({ id: ids[i], depth, branch: ids.length > 1 })
  }
  push(roots, 0)
  while (stack.length) {
    const { id, depth, branch } = stack.pop()
    const { record: { type, role, title }, label, children, ancestor = false } = nodes.get(id)
    const important = !!label || branch || children?.length !== 1 || id === leafId || role === 'user' ||
      role === 'assistant' || type === 'compaction' || type === 'branch_summary'
    rows.push({ id, type, role, title: label || title, depth, branch, important, ancestor })
    if (children) push(children, depth + (children.length > 1 ? 1 : 0))
  }
  if (rows.length !== nodes.size) throw Error('会话分支存在循环引用')
  return { rows, leafId }
}

module.exports = { treeRecord, sessionTree }
