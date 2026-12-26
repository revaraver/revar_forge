'use strict'
const path=require('node:path')
const root=path.resolve(__dirname,'../..')
// Windows checks the EXE manifest before Electron starts. Keep the original
// process so the updater can confirm readiness against the PID it launched.
try {
  const runtime=require(path.join(root,'backend','locations.cjs'))
  process.chdir(runtime.work)
  require(path.join(root,'desktop.cjs'))
} catch(error) {
  console.error(error.message)
  try { require('node:fs').writeFileSync(path.join(root,'startup-error.log'),String(error.message).slice(0,800)) } catch {}
  require('electron').app.exit(1)
}
