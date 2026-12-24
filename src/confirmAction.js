// A user-initiated action has a specific affirmative label. Let the native
// dialog handle Enter, Escape and explicit keyboard navigation.
let showing = false
export async function confirmAction(label, message, detail = '') {
  if (showing) return false
  showing = true
  try {
    return await window.forge.call('confirmAction', { label, message, detail })
  } catch (error) {
    // A window reload can run the new renderer on the previous desktop host.
    if (/未知操作 confirmAction/.test(error.message)) return window.confirm([message, detail].filter(Boolean).join('\n\n'))
    throw error
  } finally { showing = false }
}
