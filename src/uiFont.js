const available = new Set((import.meta.env.VITE_LOCAL_FONTS || '').split(','))
export const localFonts = [
  ['vonwaon', '凤凰点阵体 12px'],
  ['misans', 'MiSans'],
  ['puhuiti', '阿里巴巴普惠体'],
  ['harmony', 'HarmonyOS Sans'],
  ['oppo', 'OPPO Sans'],
].filter(([id]) => available.has(id))

const key = 'forge.uiFont'
const listeners = new Set()
let current

export const readUiFont = () => current
export function subscribeUiFont(update) {
  listeners.add(update)
  return () => listeners.delete(update)
}

function apply({mode = 'default', custom = ''} = {}) {
  const local = localFonts.some(([id]) => id === mode)
  if (!local && !['default','google','segoe','system','smiley','custom'].includes(mode)) mode = 'default'
  current = {mode, custom}
  const root = document.documentElement
  root.dataset.font = mode
  if (local) {
    const chinese = mode === 'harmony' && available.has('harmony-sc') ? '"Forge-harmony-sc", ' : ''
    root.style.setProperty('--font', `"Forge-${mode}", ${chinese}var(--default-font)`)
  } else root.style.removeProperty('--font')
  // Accept a single installed family name, never a CSS expression or font list.
  const name = custom.trim()
  if (mode === 'custom' && name) root.style.setProperty('--custom-font', `"${CSS.escape(name)}", var(--default-font)`)
  else root.style.removeProperty('--custom-font')
  for (const update of listeners) update()
}

export function saveUiFont(patch) {
  const next = {...current, ...patch}
  localStorage.setItem(key, JSON.stringify(next))
  apply(next)
}

export function initUiFont() {
  for (const id of available) {
    if (!id) continue
    const url = new URL(`./fonts.local/${id}.ttf`, document.baseURI)
    document.fonts.add(new FontFace(`Forge-${id}`, `url("${url.href}")`))
  }
  function restore() {
    let prefs
    try { prefs = JSON.parse(localStorage.getItem(key)) }
    catch { /* Keep the window usable if the preference is unreadable. */ }
    apply({mode: prefs?.mode, custom: typeof prefs?.custom === 'string' ? prefs.custom : ''})
  }
  restore()
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) restore()
  })
}
