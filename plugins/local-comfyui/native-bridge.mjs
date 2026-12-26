// Installed automatically in public artifacts; no local native code is bundled.
export const hasLocalNative = false
export function loadLocalNative() {
  return Promise.reject(Error('本机原生后端需要在开发版或 Forge 中启用 Local ComfyUI'))
}
