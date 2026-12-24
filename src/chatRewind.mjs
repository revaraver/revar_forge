function blocked(store) {
  return store.outgoing || store.awaiting || store.busy || store.compacting || store.background ||
    store.retrying || store.recovery?.busy || store.pending.length || store.draining || store.failed
}

// A deferred turn contains just a preview. Pages fill stable array slots, so
// resolve only the selected slot and never use the preview as a prompt.
async function loadTurn(store, preview) {
  const index = store.messages.indexOf(preview)
  if (index >= 0) await store.history.ensure(index)
  const message = store.messages[index]
  if (!message || message.deferred || message.role !== preview.role || message.timestamp !== preview.timestamp) {
    throw Error('历史消息已变化，请重新选择要回退的提问')
  }
  return message
}

export async function rewindChat({ api, entry, current, messageText, drafts, ui, title }, message, action = 'fork', review) {
  const { id, sid, cwd, store, views } = entry
  const fork = action === 'fork', retry = action === 'retry'
  const repaint = () => { for (const view of views) view.repaint() }
  if (store.moving || blocked(store)) return ui.toast('请等当前任务结束后再切换分支')
  store.moving = fork ? '正在创建分支' : action === 'retry' ? '正在重新生成' : '正在回退对话'
  repaint()
  let navigated = false
  try {
    if (message.deferred) message = await loadTurn(store, message)
    if (!current() || blocked(store)) throw Error('会话状态已变化，请重新选择')
    const { role, timestamp } = message
    const text = messageText(message)
    const images = Array.isArray(message.content) ? message.content.filter(b => b.type === 'image') : []
    const attachments = images.length ? { images } : {}
    const restore = !fork && review
    const result = restore
      ? await api.call('applyRewind', { id, sid, timestamp, ids: review.ids, token: review.token, retry })
      : await api.call('rpc', { id, cmd: { type: 'forge_rewind', sid, action, target: { role, timestamp, text }, ...(retry && attachments) } })
    if (result.cancelled) return ui.toast(fork ? '已取消创建分支' : '已取消回退')
    const { sessionId = restore ? sid : undefined, sessionName } = result
    if (typeof sessionId !== 'string' || !sessionId || (fork ? sessionId === sid : sessionId !== sid)) throw Error('返回的会话标识不匹配，请刷新后核对分支')
    const draft = { text: result.editorText || text, images }
    if (fork) {
      if (role === 'user') drafts.set(sessionId, draft)
      const name = `${sessionName || title || '会话'} · 分支`
      await ui.onFork({ sid: sessionId, cwd, title: name })
      // Adoption moves the worker to its new ID. The original pane may still
      // be open in a split and must reconnect to the original journal.
      if (views.size) api.emit({ type: 'reload', id })
      await api.call('rpc', { id: sessionId, cmd: { type: 'set_session_name', name } })
      return
    }
    navigated = true
    if (result.restored) ui.toast(`已恢复 ${result.restored} 个文件，恢复前的版本保留在文件变更中`)
    if (retry && !result.restoreError) {
      try {
        if (result.retryError) throw Error(result.retryError)
        if (result.resubmitted) return
        // Only a successful file restore requires a separate submission.
        // Never replay a plain retry whose admission was not acknowledged.
        if (!restore) throw Error('未收到重新发送的确认，请先核对历史')
        if (!result.expected || !current() || store.failed || store.draining || store.pending.length) throw Error('会话状态已变化，未重新发送')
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
    ui.toast(retry && !navigated && /无效的回退目标/.test(error.message)
      ? '当前后台尚未支持重新生成，请在任务空闲后完整重启 Forge。原对话未回退。'
      : error.message)
  }
  finally {
    store.moving = ''
    repaint()
    if (navigated && current()) api.emit({ type: 'reload', id, rewind: true })
  }
}
