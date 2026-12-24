'use strict'
const path = require('node:path')
const root = path.resolve(__dirname,'../..')
const {app} = require('electron')
try {
  const runtime=require(path.join(root,'backend','locations.cjs'))
  process.chdir(runtime.work)
  require(path.join(root,'desktop.cjs'))
} catch (error) {
  console.error(error.message)
  const fs=require('node:fs')
  try { fs.writeFileSync(path.join(root,'startup-error.log'),String(error.message).slice(0,800)) } catch {}
  app.exit(1)
}
