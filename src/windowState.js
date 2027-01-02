// Read once per document, before mounting the dock. Other UI hosts can run
// without the desktop recovery service.
export const windowState = {}
export const windowStateReady = window.forge.restoreWindow?.().then(state => {
  Object.assign(windowState, state)
}).catch(() => {})
