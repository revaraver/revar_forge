'use strict'
const path=require('node:path')
const root=path.resolve(__dirname,'../..')
try {
  const permission=require(path.join(root,'backend','launch-permission.cjs'))
  const request=permission.consumeRequest()
  const runtime=require(path.join(root,'backend','locations.cjs'))
  if(permission.redirectStartup(runtime,request))require('electron').app.exit(0)
  else{
    process.chdir(runtime.work)
    require(path.join(root,'desktop.cjs'))
  }
} catch(error) {
  console.error(error.message)
  try { require('node:fs').writeFileSync(path.join(root,'startup-error.log'),String(error.message).slice(0,800)) } catch {}
  require('electron').app.exit(1)
}
