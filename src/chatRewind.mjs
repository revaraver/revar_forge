export function rewindBlocked(store) {
  return !!(store.outgoing || store.awaiting || store.busy || store.compacting || store.background ||
    store.retrying || store.recovery?.busy || store.pending.length || store.draining || store.failed ||
    store.queue?.steering?.length || store.queue?.followUp?.length)
}

// Match the journal's public blocks, before display-only text recovery or
// image path substitutions. A hidden block must never become a branch draft.
function visible(value) {
  return !value.hidden && !value.redacted && !value.private && !value.isPrivate && !value.synthetic &&
    value.display !== false && (value.visibility === undefined || value.visibility === 'public') &&
    (value.attribution === undefined || value.attribution === 'user')
}

export function canForkMessage(store, index) {
  const message = store.messages[index]
  if (!Number.isFinite(message?.timestamp)) return false
  if (message.deferred) return message.role === 'user' && !!message.turn
  if (!visible(message) || message.model === '<synthetic>') return false
  if (store.streaming?.size) for (const slot of store.streaming.values()) if (slot === index) return false
  if (message.role === 'assistant') {
    if (message.errorMessage || message.phase === 'commentary' ||
        (message.stopReason !== 'stop' && message.stopReason !== 'end_turn')) return false
    // An earlier answer can be followed by more assistant work in the same turn.
    for (let i = index + 1; i < store.messages.length; i++) {
      const next = store.messages[i]
      if (next?.deferred && next.turn) break
      if (!next || !visible(next) || next.model === '<synthetic>') continue
      if (next.role === 'user') break
      if (next.role === 'assistant') return false
    }
  } else if (message.role !== 'user') return false
  if (typeof message.content === 'string') return !!message.content.trim()
  if (!Array.isArray(message.content)) return false
  let body = false, commentary = false
  for (const block of message.content) {
    if (block.type === 'toolCall') return false
    if (!visible(block)) continue
    if (block.type === 'image') body = true
    if (block.type === 'text' && block.text?.trim()) {
      body = true
      commentary = block.phase === 'commentary' || /"phase"\s*:\s*"commentary"/.test(block.textSignature)
    }
  }
  return body && !commentary
}

// A deferred turn contains just a preview. Pages fill stable array slots, so
// resolve only the selected slot and never use the preview as a prompt.
async function loadTurn(store, index, preview) {
  if (store.messages[index]?.deferred) await store.history.ensure(index)
  const message = store.messages[index]
  if (!message || message.deferred || message.role !== preview.role || message.timestamp !== preview.timestamp) {
    throw Error('历史消息已变化，请重新选择')
  }
  return message
}

export async function rewindChat({ api, entry, activate, current, messageText, drafts, ui, title }, message, action = 'fork', review) {
  const { id, sid } = entry
  const fork = action === 'fork', retry = action === 'retry', after = action === 'after'
  const locked = store => store.moving || store.forking || (fork ? store.failed || store.draining : rewindBlocked(store))
  if (locked(entry.store)) return ui.toast('请等当前操作结束后再试')
  const index = entry.store.messages.lastIndexOf(message)
  if (!message || index < 0 || !Number.isFinite(message.timestamp) ||
      (!fork && message.role !== (after ? 'assistant' : 'user')) || (after && (review || !canForkMessage(entry.store, index)))) {
    return ui.toast('历史消息已变化，请重新选择')
  }

  // Acquire before activation or paging. Split panes can still display the
  // offline snapshot while the live store is already receiving events.
  let active = entry, navigated = false
  const key = fork ? 'forking' : 'moving'
  function progress(label) {
    function update(target) {
      if (target.store[key] === label) return
      target.store[key] = label
      for (const view of target.views) view.repaint()
    }
    update(entry)
    if (active !== entry) update(active)
  }
  try {
    if (!fork && entry.offline) {
      progress('正在连接 OMP')
      const live = await activate()
      if (live.id !== id || live.sid !== sid || locked(live.store)) throw Error('会话状态已变化，请重新选择')
      active = live
    }
    const { store } = active
    if (message.deferred) {
      progress('正在读取原消息')
      message = await loadTurn(store, index, message)
    }
    if (!current(active) || (!fork && rewindBlocked(store))) throw Error('会话状态已变化，请重新选择')
    const { role, timestamp } = message
    if (fork && (!canForkMessage(store, index) || store.messages[index] !== message)) {
      throw Error('当前消息尚未保存或无法创建分支，请重新选择')
    }
    const blocks = Array.isArray(message.content) ? message.content : null
    const text = (fork || after) && blocks ? blocks.filter(b => b.type === 'text' && visible(b)).map(b => b.text).join('\n') : messageText(message)
    const images = role === 'user' && blocks ? blocks.filter(b => b.type === 'image' && (!fork || visible(b))) : []
    const target = { role, timestamp, text }
    if (fork) {
      progress('正在创建独立分支')
      const row = await api.call('forkConversation', { id, sid, target, title: `${title || '会话'} · 分支` })
      if (!row?.sid || !row.id || row.id === id || row.id === sid || row.sid === sid || row.sid === id || !row.file) throw Error('无法确认新分支，请刷新会话列表')
      if (role === 'user') drafts.set(row.sid, { text, images })
      await ui.onFork(row)
      return
    }
    const attachments = images.length ? { images } : {}
    progress(review ? '正在回退对话并恢复文件' : retry ? '正在回退并重新发送提问' : '正在回退对话')
    const result = review
      ? await api.call('applyRewind', { id, sid, timestamp, ids: review.ids, token: review.token, retry })
      : await api.call('rpc', { id, cmd: { type: 'forge_rewind', sid, action, target, ...(retry && attachments) } })
    if (result.cancelled) return ui.toast('已取消回退')
    const { sessionId = review ? sid : undefined } = result
    if (sessionId !== sid) throw Error('返回的会话标识不匹配，请刷新后核对分支')
    navigated = true
    if (after) return
    const draft = { text: result.editorText || text, images }
    if (result.restored) ui.toast(`已恢复 ${result.restored} 个文件，恢复前的版本保留在文件变更中`)
    if (retry && !result.restoreError) {
      try {
        if (result.retryError) throw Error(result.retryError)
        if (result.resubmitted) return
        // Only a successful file restore requires a separate submission.
        // Never replay a plain retry whose admission was not acknowledged.
        if (!review) throw Error('未收到重新发送的确认，请先核对历史')
        if (!result.expected || !current(active) || store.failed || store.draining || store.pending.length) throw Error('会话状态已变化，未重新发送')
        progress('正在重新发送提问')
        const response = await api.call('rpc', { id, expected: result.expected, cmd: { type: 'prompt', message: draft.text, ...attachments } })
        if (response?.agentInvoked === false) throw Error('原消息已作为本地命令处理，未调用模型')
        return
      } catch (error) {
        drafts.set(sid, draft)
        throw Error(`重新生成失败，原提问已保留在草稿中。${error.message}`)
      }
    }
    drafts.set(sid, draft)
    if (result.restoreError) {
      ui.openTab({ kind: 'changes', title: '文件变更' })
      ui.toast(result.restoreError)
    }
  } catch (error) {
    if (fork && /未知操作.*forkConversation/.test(error.message)) return ui.toast('当前后台尚未支持独立分支，请在任务空闲后完整重启 Forge。')
    ui.toast(retry && !navigated && /无效的回退目标/.test(error.message)
      ? '当前后台尚未支持重新生成，请在任务空闲后完整重启 Forge。原对话未回退。'
      : error.message)
  }
  finally {
    // The old store remains visible until ChatHost has its replacement. Never
    // reopen its actions between broadcasting reload and receiving that event.
    if (navigated && current(active)) {
      progress('正在更新对话')
      api.emit({ type: 'reload', id, rewind: true })
    } else progress('')
  }
}
