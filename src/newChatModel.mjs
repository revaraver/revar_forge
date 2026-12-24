// The daemon resolves the same scope on launch. A stored or live session model
// takes precedence over defaults, including when opening older history offline.
export function composerModel(entry, config) {
  return entry.store.state.model ?? (entry.offline && !entry.store.messages.length ? config?.model : undefined)
}

export function composerEffort(entry, config) {
  const {state, messages} = entry.store
  return state.configuredThinkingLevel || state.thinkingLevel ||
    (entry.offline && !messages.length ? config?.thinkingLevel : undefined)
}

export async function pickChatModel(rpc, model) {
  const result = await rpc('set_model', { provider: model.provider, modelId: model.id })
  if (result?.provider && (result.provider !== model.provider || result.id !== model.id)) {
    throw Error('返回的模型与所选模型不一致，请重新选择')
  }
}
